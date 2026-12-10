import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { PilotConfigService } from '../pilot-config.service';

import { AdoptionService } from './adoption.service';

import { AlertsService } from '@/modules/alerts/alerts.service';

/** Daily Catalyst adoption summary to Slack (CATALYST_DAILY_REPORT=true). */
@Injectable()
export class AdoptionReportCron {
  private readonly logger = new Logger(AdoptionReportCron.name);

  constructor(
    private readonly adoption: AdoptionService,
    private readonly cfg: PilotConfigService,
    private readonly alerts: AlertsService
  ) {}

  @Cron('0 0 9 * * *', { name: 'catalyst-pilot-daily-report', timeZone: 'UTC' })
  async run(): Promise<void> {
    if (process.env.CATALYST_DAILY_REPORT !== 'true' || this.cfg.footprintAddresses.length === 0) return;
    try {
      const r = await this.adoption.report();
      const line = (i: typeof r.oracle, target: number): string =>
        `${i.countedFeesAda.toFixed(2)} / ${target} ADA counted (${i.txCount} tx, ${i.distinctWallets} wallets, ` +
        `largest wallet ${(i.largestWalletShare * 100).toFixed(1)}%, floor misses ${i.floorMisses})`;
      const current = r.stablecoin.epochs.at(-1);
      await this.alerts.sendAlert('catalyst_pilot_daily', {
        network: r.network,
        pyth: line(r.oracle, 500),
        usdcx: line(r.stablecoin, 1000),
        current_epoch: current
          ? `${current.epochNo}: USDCx ${current.countedFeesAda} ADA (floor ${current.floorAda ?? 'n/a'})`
          : 'n/a',
        payout_fraction: r.combinedFraction,
      });
    } catch (err) {
      this.logger.error(`Daily adoption report failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
