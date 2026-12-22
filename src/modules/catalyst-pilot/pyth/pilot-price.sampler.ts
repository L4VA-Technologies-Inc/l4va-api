import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { pythFeedKey } from '../governance/pilot-snapshot.service';
import { PilotConfigService } from '../pilot-config.service';
import { pilotEnabled } from '../pilot-enabled';
import { PYTH_FEED, STRATEGY_SIGNAL_FEEDS } from '../pilot.constants';
import { AiVaultSyncService } from '../registry/ai-vault-sync.service';
import { PilotVaultRegistryService } from '../registry/pilot-vault-registry.service';

import { PythPriceService } from './pyth-price.service';

import { MarketDataService } from '@/modules/ai-governance/market-data.service';

/**
 * Stores the feeds of every live vault (and ADA/USD) from Pyth Pro every 5 minutes. Rule windows
 * ("gold -5% in 7 days") read this history; Pyth Pro has no history API.
 */
@Injectable()
export class PilotPriceSampler {
  private readonly logger = new Logger(PilotPriceSampler.name);
  private failures = 0;
  private macroFailures = 0;

  /** ADA/USD of the last vault-feed sample (always sampled). */
  private adaUsd = 0;

  private async store(feedIds: number[]): Promise<number> {
    const latest = await this.pyth.getLatest(feedIds);
    const at = new Date(Number(latest.timestampUs / 1000n));
    let n = 0;
    for (const f of latest.feeds) {
      if (f.price === undefined || f.exponent === undefined) continue;
      const scale = 10 ** f.exponent;
      if (f.priceFeedId === PYTH_FEED.ADA_USD) this.adaUsd = Number(f.price) * scale;
      const conf = f.confidence === undefined ? undefined : Math.abs(Number(f.confidence)) * scale;
      await this.market.record(pythFeedKey(f.priceFeedId), Number(f.price) * scale, at, conf, f.marketSession);
      n++;
    }
    return n;
  }

  constructor(
    private readonly cfg: PilotConfigService,
    private readonly pyth: PythPriceService,
    private readonly market: MarketDataService,
    private readonly registry: PilotVaultRegistryService,
    private readonly aiVaults: AiVaultSyncService
  ) {}

  @Cron('30 */5 * * * *', { name: 'catalyst-pilot-price-sampler' })
  async sample(): Promise<number> {
    if (!pilotEnabled() || !this.cfg.pythToken || process.env.CATALYST_PRICE_SAMPLER === 'off') return 0;
    try {
      // Every feed a live vault is priced by (rule windows read this history), plus ADA/USD.
      const feeds = new Set<number>([PYTH_FEED.ADA_USD]);
      const signals = new Set<number>();
      for (const v of await this.registry.live()) {
        for (const a of v.assets) feeds.add(a.feedId);
        for (const f of STRATEGY_SIGNAL_FEEDS[v.strategy] ?? []) signals.add(f);
      }
      let n = await this.store([...feeds].sort((a, b) => a - b));
      this.failures = 0;
      // NAV and VT price of every live AI vault into its vaults row (lists, sorting, stats).
      for (const v of await this.registry.live()) {
        await this.aiVaults.syncMarket(v, this.adaUsd).catch(err => {
          this.logger.warn(`AI vault ${v.slug} market sync failed: ${err instanceof Error ? err.message : err}`);
        });
      }
      // Strategy signals in their own request: a feed the key is not entitled to (or that is
      // closed) must not stop the vault prices. Missing signal history = regime rules do nothing.
      for (const f of feeds) signals.delete(f);
      if (signals.size) {
        n += await this.store([...signals].sort((a, b) => a - b)).catch(err => {
          if (this.macroFailures++ % 12 === 0) {
            this.logger.warn(`macro sample failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          return 0;
        });
      }
      return n;
    } catch (err) {
      // Weekends and short Pyth outages are expected; say so once an hour, not every run.
      if (this.failures++ % 12 === 0) {
        this.logger.warn(`price sample failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return 0;
    }
  }
}
