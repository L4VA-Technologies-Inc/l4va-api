/**
 * Health rules for pilot vaults (pure, unit tested). The monitor gathers the
 * facts; this decides what is wrong. Thresholds are deliberately simple and
 * documented in catalyst-pilot/07-m1-evidence-pack.md (test bundle).
 */

export type HealthSeverity = 'critical' | 'warning';

export interface HealthIssue {
  code: string;
  severity: HealthSeverity;
  message: string;
}

export interface VaultHealthInput {
  nowMs: number;
  /** Treasury could not be read (indexer down, state NFT missing). */
  treasuryError?: string;
  pausedUntilMs?: number;
  /** Pyth calls for this vault's feed failing in a row (one per monitor run). */
  pythFailuresInARow: number;
  lastPythError?: string;
  /** Market session reported by Pyth; closed markets are normal at weekends. */
  marketOpen?: boolean;
  /** NAV and USDCx at mid price (undefined when no price). */
  navUsd?: number;
  stableUsd?: number;
  minReservePct: number;
  /** Newest stored sample of the vault's feed (sampler alive?). */
  lastSampleAtMs: number | null;
  /** Macro strategy only: newest sample per macro signal label. */
  macroLastSampleAtMs?: Record<string, number | null>;
  proposals: {
    id: string;
    status: string;
    votingEndsAtMs: number;
    executionValidToMs: number | null;
    error: string | null;
  }[];
  /** User-flow failures in the last hour, by kind. */
  failuresLastHour: { build: number; submit: number; stale: number };
  /** Admin wallet balance, lovelace (undefined = not checked). */
  adminLovelace?: number;
}

export const HEALTH = {
  /** Monitor runs every 5 min: 3 in a row = 15 min of Pyth failing. */
  pythFailuresAlert: 3,
  /** Vault feed sampler silent this long while the market is open. */
  samplerStaleMs: 30 * 60_000,
  /** Macro signals are stale after this (they pause at weekends; same bound as the rule). */
  macroStaleMs: 80 * 3_600_000,
  /** A sent tx should be confirmed or expired this long after its validity window. */
  submittedStuckMs: 30 * 60_000,
  /** The governance cron runs every 5 min: an ended vote left open this long means it is not running. */
  voteNotClosedMs: 30 * 60_000,
  /** Build or submit failures per hour before alerting. */
  failuresAlert: 5,
  /** Stale-treasury conflicts per hour: contention worth knowing about (M-3). */
  staleAlert: 10,
  /** Admin wallet needs ADA for admin / rebalance-related txs. */
  adminMinLovelace: 20_000_000,
} as const;

export function healthIssues(h: VaultHealthInput): HealthIssue[] {
  const out: HealthIssue[] = [];
  const add = (code: string, severity: HealthSeverity, message: string): void => {
    out.push({ code, severity, message });
  };

  if (h.treasuryError) add('treasury_unreadable', 'critical', `treasury not readable: ${h.treasuryError}`);

  if (h.pausedUntilMs !== undefined && h.pausedUntilMs > h.nowMs) {
    add('paused', 'warning', `vault paused until ${new Date(h.pausedUntilMs).toISOString()}`);
  }

  if (h.pythFailuresInARow >= HEALTH.pythFailuresAlert) {
    add(
      'pyth_unavailable',
      'critical',
      `Pyth price unavailable for ${h.pythFailuresInARow} checks in a row: ${h.lastPythError ?? 'unknown error'}`
    );
  }

  if (h.marketOpen && (h.lastSampleAtMs === null || h.nowMs - h.lastSampleAtMs > HEALTH.samplerStaleMs)) {
    add('sampler_stale', 'warning', 'price sampler has not stored the vault feed recently (rule history at risk)');
  }

  const staleMacro = Object.entries(h.macroLastSampleAtMs ?? {})
    .filter(([, at]) => at === null || h.nowMs - at > HEALTH.macroStaleMs)
    .map(([label]) => label);
  if (staleMacro.length) {
    add(
      'macro_stale',
      'warning',
      `macro signals missing or stale (${staleMacro.join(', ')}): the regime rule takes no action`
    );
  }

  if (h.navUsd !== undefined && h.stableUsd !== undefined && h.navUsd > 0) {
    const pct = (h.stableUsd / h.navUsd) * 100;
    if (pct < h.minReservePct) {
      add(
        'low_redeem_reserve',
        'warning',
        `USDCx is ${pct.toFixed(1)}% of NAV, below the ${h.minReservePct}% reserve: large redeems will fail`
      );
    }
  }

  for (const p of h.proposals) {
    if (p.status === 'failed') {
      add(`proposal_failed:${p.id}`, 'critical', `proposal ${p.id} failed: ${p.error ?? 'no error recorded'}`);
    }
    if (
      p.status === 'submitted' &&
      p.executionValidToMs !== null &&
      h.nowMs - p.executionValidToMs > HEALTH.submittedStuckMs
    ) {
      add(`proposal_stuck:${p.id}`, 'critical', `proposal ${p.id} sent but neither confirmed nor resent`);
    }
    if (p.status === 'active' && h.nowMs - p.votingEndsAtMs > HEALTH.voteNotClosedMs) {
      add(
        `vote_not_closed:${p.id}`,
        'critical',
        `vote on ${p.id} ended but was not closed: governance cron not running?`
      );
    }
  }

  const f = h.failuresLastHour;
  if (f.build >= HEALTH.failuresAlert)
    add('build_failures', 'critical', `${f.build} buy/redeem builds failed in the last hour`);
  if (f.submit >= HEALTH.failuresAlert)
    add('submit_failures', 'critical', `${f.submit} submits failed in the last hour`);
  if (f.stale >= HEALTH.staleAlert)
    add('treasury_contention', 'warning', `${f.stale} trades hit a stale treasury in the last hour`);

  if (h.adminLovelace !== undefined && h.adminLovelace < HEALTH.adminMinLovelace) {
    add('admin_low_ada', 'warning', `admin wallet has ${(h.adminLovelace / 1e6).toFixed(2)} ADA`);
  }
  return out;
}
