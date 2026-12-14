import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { pythFeedKey } from '../governance/pilot-snapshot.service';
import { PilotConfigService } from '../pilot-config.service';
import { PYTH_FEED } from '../pilot.constants';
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

  constructor(
    private readonly cfg: PilotConfigService,
    private readonly pyth: PythPriceService,
    private readonly market: MarketDataService,
    private readonly registry: PilotVaultRegistryService
  ) {}

  @Cron('30 */5 * * * *', { name: 'catalyst-pilot-price-sampler' })
  async sample(): Promise<number> {
    if (!this.cfg.pythToken || process.env.CATALYST_PRICE_SAMPLER === 'off') return 0;
    try {
      // Every feed a live vault is priced by (rule windows read this history), plus ADA/USD.
      const feeds = new Set<number>([PYTH_FEED.ADA_USD]);
      for (const v of await this.registry.live()) feeds.add(v.asset.feedId);
      const latest = await this.pyth.getLatest([...feeds].sort((a, b) => a - b));
      const at = new Date(Number(latest.timestampUs / 1000n));
      let n = 0;
      for (const f of latest.feeds) {
        if (f.price === undefined || f.exponent === undefined) continue;
        const scale = 10 ** f.exponent;
        const conf = f.confidence === undefined ? undefined : Math.abs(Number(f.confidence)) * scale;
        await this.market.record(pythFeedKey(f.priceFeedId), Number(f.price) * scale, at, conf, f.marketSession);
        n++;
      }
      this.failures = 0;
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
