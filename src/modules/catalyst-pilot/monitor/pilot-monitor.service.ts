import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';

import { AiProposalStore } from '../governance/ai-proposal.store';
import { pythFeedKey } from '../governance/pilot-snapshot.service';
import { cardanoApiGet } from '../pilot-chain';
import { PilotConfigService } from '../pilot-config.service';
import { pilotEnabled } from '../pilot-enabled';
import { PYTH_FEED, STRATEGY_SIGNAL_FEEDS, USDCX_DECIMALS } from '../pilot.constants';
import { PilotVaultRegistryService } from '../registry/pilot-vault-registry.service';
import type { PilotVaultRef } from '../registry/pilot-vault.ref';
import { PilotVaultService } from '../vault/pilot-vault.service';

import { PilotErrorTracker } from './pilot-error-tracker';
import { HealthIssue, VaultHealthInput, healthIssues } from './pilot-health';

import { MarketDataService } from '@/modules/ai-governance/market-data.service';
import { AlertsService } from '@/modules/alerts/alerts.service';

export interface VaultHealth {
  slug: string;
  name: string;
  checkedAt: string;
  ok: boolean;
  issues: HealthIssue[];
}

const MACRO_LABELS: Record<number, string> = {
  [PYTH_FEED.USD_INDEX]: 'DXY',
  [PYTH_FEED.US_10Y_YIELD]: 'US10Y',
  [PYTH_FEED.VXX]: 'VXX',
  [PYTH_FEED.BTC_USD]: 'BTC',
  [PYTH_FEED.SP500_IVV]: 'S&P500',
  [PYTH_FEED.XAU_USD]: 'XAU',
};

/**
 * Every 5 minutes: checks each live pilot vault (treasury, Pyth, sampler, macro feeds,
 * redeem reserve, proposals, user-flow failures, admin balance) and alerts Slack.
 * AlertsService rate-limits each alert type to one per hour; failed proposals alert once.
 */
@Injectable()
export class PilotMonitorService {
  private readonly logger = new Logger(PilotMonitorService.name);
  private running = false;
  private readonly pythFailures = new Map<string, { count: number; error?: string }>();
  private readonly alertedProposals = new Set<string>();
  private last: VaultHealth[] = [];

  constructor(
    private readonly cfg: PilotConfigService,
    private readonly config: ConfigService,
    private readonly registry: PilotVaultRegistryService,
    private readonly vault: PilotVaultService,
    private readonly market: MarketDataService,
    private readonly errors: PilotErrorTracker,
    private readonly alerts: AlertsService,
    private readonly proposals: AiProposalStore
  ) {}

  /** Last results (what the admin page shows); runs a check when there are none yet. */
  async health(): Promise<VaultHealth[]> {
    if (this.last.length === 0) await this.check();
    return this.last;
  }

  @Cron('15 */5 * * * *', { name: 'catalyst-pilot-monitor' })
  async check(): Promise<VaultHealth[]> {
    if (!pilotEnabled() || this.running || process.env.CATALYST_MONITOR === 'off') return this.last;
    this.running = true;
    try {
      const vaults = await this.registry.live();
      const adminLovelace = await this.adminLovelace();
      const out: VaultHealth[] = [];
      for (const v of vaults) {
        try {
          const issues = healthIssues(await this.gather(v, adminLovelace));
          out.push({
            slug: v.slug,
            name: v.name,
            checkedAt: new Date().toISOString(),
            ok: issues.length === 0,
            issues,
          });
          await this.notify(v, issues);
        } catch (err) {
          this.logger.error(`monitor ${v.slug}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      this.last = out;
      return out;
    } finally {
      this.running = false;
    }
  }

  /** Oldest "last sample" among the vault's asset feeds: the stalest feed is the one to alert on. */
  private async oldestLastSample(v: PilotVaultRef): Promise<number | null> {
    const at = await Promise.all(v.assets.map(a => this.market.lastSampleAt(pythFeedKey(a.feedId))));
    return at.some(x => x === null) ? null : Math.min(...(at as number[]));
  }

  private async gather(v: PilotVaultRef, adminLovelace: number | undefined): Promise<VaultHealthInput> {
    const now = Date.now();
    const input: VaultHealthInput = {
      nowMs: now,
      pythFailuresInARow: 0,
      minReservePct: 10,
      lastSampleAtMs: await this.oldestLastSample(v),
      proposals: [],
      failuresLastHour: { build: 0, submit: 0, stale: 0 },
      adminLovelace,
    };

    // Treasury (no price needed).
    try {
      const st = await this.vault.readCore(v);
      input.pausedUntilMs = Number(st.pausedUntil);
      input.minReservePct = Number(st.rebalance.minReserveBps) / 100;
    } catch (err) {
      input.treasuryError = err instanceof Error ? err.message : String(err);
    }

    // Pyth + NAV (view prices the vault with the live feed).
    if (!input.treasuryError) {
      const f = this.pythFailures.get(v.slug) ?? { count: 0 };
      try {
        const view = await this.vault.viewAny(v);
        input.navUsd = view.navUsd;
        input.stableUsd = Number(view.usdcxHeld) / 10 ** USDCX_DECIMALS;
        input.marketOpen = 'kind' in view ? view.marketOpen : (view.marketSession ?? '').toLowerCase() === 'regular';
        this.pythFailures.set(v.slug, { count: 0 });
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        this.pythFailures.set(v.slug, { count: f.count + 1, error });
        input.pythFailuresInARow = f.count + 1;
        input.lastPythError = error;
      }
    }

    const signals = STRATEGY_SIGNAL_FEEDS[v.strategy] ?? [];
    if (signals.length) {
      input.macroLastSampleAtMs = {};
      for (const feed of signals) {
        input.macroLastSampleAtMs[MACRO_LABELS[feed] ?? String(feed)] = await this.market.lastSampleAt(
          pythFeedKey(feed)
        );
      }
    }

    const recent = [
      ...(await this.proposals.find({ scriptHash: v.scriptHash, status: ['submitted', 'active'] })),
      ...(await this.proposals.find({
        scriptHash: v.scriptHash,
        status: ['failed'],
        createdAfter: new Date(now - 7 * 86_400_000),
      })),
    ];
    input.proposals = recent.map(p => ({
      id: p.id,
      status: p.status,
      votingEndsAtMs: p.voting_ends_at.getTime(),
      executionValidToMs: p.execution_valid_to ? p.execution_valid_to.getTime() : null,
      error: p.error,
    }));

    for (const f of this.errors.since(v.slug, now - 3_600_000)) input.failuresLastHour[f.kind]++;
    return input;
  }

  private async notify(v: PilotVaultRef, issues: HealthIssue[]): Promise<void> {
    for (const issue of issues) {
      // A failed proposal is a one-off event: alert once, not every hour.
      if (issue.code.startsWith('proposal_failed:')) {
        if (this.alertedProposals.has(issue.code)) continue;
        this.alertedProposals.add(issue.code);
      }
      this.logger.warn(`${v.slug} ${issue.severity} ${issue.code}: ${issue.message}`);
      await this.alerts.sendAlert(`catalyst_pilot:${v.slug}:${issue.code.split(':')[0]}`, {
        network: this.cfg.network,
        vault: `${v.name} (${v.slug})`,
        severity: issue.severity,
        issue: issue.message,
      });
    }
  }

  /** Admin wallet ADA (Koios, else the Cardano API); undefined when not configured or the lookup fails. */
  private async adminLovelace(): Promise<number | undefined> {
    const address = this.config.get<string>('CATALYST_ADMIN_ADDRESS');
    if (!address) return undefined;
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.cfg.koiosToken) headers.Authorization = `Bearer ${this.cfg.koiosToken}`;
      const res = await fetch(`${this.cfg.koiosUrl}/address_info`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ _addresses: [address] }),
      });
      if (!res.ok) throw new Error(String(res.status));
      const [row] = (await res.json()) as { balance?: string }[];
      return row?.balance !== undefined ? Number(row.balance) : undefined;
    } catch {
      const row = await cardanoApiGet<{ amount: { unit: string; quantity: string }[] }>(
        this.cfg,
        `/addresses/${address}`
      ).catch(() => null);
      return row ? Number(row.amount.find(a => a.unit === 'lovelace')?.quantity ?? 0) : undefined;
    }
  }
}
