import { describe, expect, it } from '@jest/globals';

import { PilotErrorTracker } from './pilot-error-tracker';
import { HEALTH, VaultHealthInput, healthIssues } from './pilot-health';

const NOW = Date.UTC(2026, 11, 15, 12);
const base = (over: Partial<VaultHealthInput> = {}): VaultHealthInput => ({
  nowMs: NOW,
  pythFailuresInARow: 0,
  marketOpen: true,
  navUsd: 1000,
  stableUsd: 300,
  minReservePct: 10,
  lastSampleAtMs: NOW - 60_000,
  proposals: [],
  failuresLastHour: { build: 0, submit: 0, stale: 0 },
  adminLovelace: 100_000_000,
  ...over,
});
const codes = (h: VaultHealthInput): string[] => healthIssues(h).map(i => i.code);

describe('pilot vault health', () => {
  it('a healthy vault has no issues', () => {
    expect(healthIssues(base())).toEqual([]);
  });

  it('treasury unreadable and Pyth down after 3 checks are critical', () => {
    expect(codes(base({ treasuryError: 'no state NFT' }))).toContain('treasury_unreadable');
    expect(codes(base({ pythFailuresInARow: 2 }))).not.toContain('pyth_unavailable');
    const i = healthIssues(base({ pythFailuresInARow: 3, lastPythError: '503' }));
    expect(i.find(x => x.code === 'pyth_unavailable')?.severity).toBe('critical');
  });

  it('pause and low redeem reserve are warnings', () => {
    expect(codes(base({ pausedUntilMs: NOW + 3_600_000 }))).toContain('paused');
    expect(codes(base({ pausedUntilMs: NOW - 1 }))).not.toContain('paused');
    expect(codes(base({ stableUsd: 50 }))).toContain('low_redeem_reserve');
  });

  it('sampler stale only while the market is open; macro signals checked when given', () => {
    const old = NOW - HEALTH.samplerStaleMs - 1;
    expect(codes(base({ lastSampleAtMs: old }))).toContain('sampler_stale');
    expect(codes(base({ lastSampleAtMs: old, marketOpen: false }))).not.toContain('sampler_stale');
    expect(codes(base({ macroLastSampleAtMs: { DXY: NOW, VXX: null } }))).toEqual(['macro_stale']);
  });

  it('flags failed, stuck and unclosed proposals', () => {
    const c = codes(
      base({
        proposals: [
          { id: 'a', status: 'failed', votingEndsAtMs: NOW, executionValidToMs: null, error: 'x' },
          {
            id: 'b',
            status: 'submitted',
            votingEndsAtMs: NOW,
            executionValidToMs: NOW - HEALTH.submittedStuckMs - 1,
            error: null,
          },
          {
            id: 'c',
            status: 'active',
            votingEndsAtMs: NOW - HEALTH.voteNotClosedMs - 1,
            executionValidToMs: null,
            error: null,
          },
          { id: 'd', status: 'active', votingEndsAtMs: NOW + 1000, executionValidToMs: null, error: null },
        ],
      })
    );
    expect(c).toEqual(['proposal_failed:a', 'proposal_stuck:b', 'vote_not_closed:c']);
  });

  it('flags repeated user-flow failures, contention and low admin ADA', () => {
    const c = codes(base({ failuresLastHour: { build: 5, submit: 5, stale: 10 }, adminLovelace: 5_000_000 }));
    expect(c).toEqual(['build_failures', 'submit_failures', 'treasury_contention', 'admin_low_ada']);
  });

  it('error tracker keeps failures per vault and window', () => {
    const t = new PilotErrorTracker();
    t.record('gold', 'build', 'x', NOW - 2 * 3_600_000);
    t.record('gold', 'submit', 'y', NOW - 60_000);
    t.record('silver', 'submit', 'z', NOW - 60_000);
    expect(t.since('gold', NOW - 3_600_000).map(f => f.kind)).toEqual(['submit']);
  });
});
