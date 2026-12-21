import { describe, expect, it } from '@jest/globals';

import { VaultState } from '../vault/liquid-vault.codec';

import { applyAction } from './pilot-admin-tx.service';
import { toPilotAction } from './pilot-ai.adapter';
import { contractLimitProblem, tally, voteWeight } from './pilot-governance.service';

import { DEFAULT_LIMITS, MandateView, VaultSnapshot } from '@/modules/ai-governance/ai-governance.types';

const mandate: MandateView = {
  version: 1,
  objectives: 'Keep redeems liquid',
  rules: [],
  limits: { ...DEFAULT_LIMITS, minFeeBps: 50, maxFeeBps: 300 },
  permittedActions: ['pause', 'unpause', 'set_fee', 'rebalance'],
  votingHours: 6,
  quorumPct: 10,
  aiEnabled: true,
  execution: 'vote',
  vetoHours: 2,
  vetoPct: 10,
};

const snap = (over: Partial<VaultSnapshot> = {}): VaultSnapshot => ({
  navUsd: 1200,
  stableUsd: 360,
  assetUsd: 840,
  assetPrice: 30,
  lotUsd: 30,
  priceFeed: 'pyth:345',
  paused: false,
  marketOpen: true,
  outsideVtPct: 50,
  lastTradeAtMs: null,
  feeBps: 100,
  ...over,
});

const state = (over: Partial<VaultState> = {}): VaultState =>
  ({ feeBps: 100n, pausedUntil: 0n, ...over }) as VaultState;

describe('pilot governance', () => {
  describe('toPilotAction', () => {
    it('accepts a fee within limits and drops one outside', () => {
      expect(toPilotAction({ type: 'set_fee', feeBps: 200 }, mandate, snap())).toEqual({
        type: 'set_fee',
        feeBps: 200,
      });
      expect(() => toPilotAction({ type: 'set_fee', feeBps: 400 }, mandate, snap())).toThrow('outside');
      expect(() => toPilotAction({ type: 'set_fee', feeBps: 100 }, mandate, snap())).toThrow('unchanged');
    });

    it('pause / unpause only when they change something', () => {
      expect(toPilotAction({ type: 'pause', hours: 24 }, mandate, snap())).toEqual({ type: 'pause', hours: 24 });
      expect(() => toPilotAction({ type: 'pause' }, mandate, snap({ paused: true }))).toThrow('already');
      expect(() => toPilotAction({ type: 'pause', hours: 200 }, mandate, snap())).toThrow('1-168');
      expect(() => toPilotAction({ type: 'unpause' }, mandate, snap())).toThrow('not paused');
    });

    it('rebalance rounds down to whole RWA units', () => {
      expect(toPilotAction({ type: 'rebalance', side: 'buy', amountUsd: 95, ruleId: 'dip' }, mandate, snap())).toEqual({
        type: 'rebalance',
        side: 'buy',
        units: '3',
        ruleId: 'dip',
        estimatedUsd: 90,
      });
      expect(() => toPilotAction({ type: 'rebalance', side: 'buy', amountUsd: 29 }, mandate, snap())).toThrow(
        'below one vault asset unit'
      );
      expect(() => toPilotAction({ type: 'rebalance', amountUsd: 90 }, mandate, snap())).toThrow('side');
    });
  });

  describe('contractLimitProblem', () => {
    const st = {
      rebalance: { maxTradeBps: 2500n, maxSlippageBps: 100n, minGapMs: 86_400_000n, minReserveBps: 1000n },
    } as VaultState;
    it('keeps the mandate inside the datum limits', () => {
      expect(contractLimitProblem(DEFAULT_LIMITS, st)).toBeNull();
      expect(contractLimitProblem({ ...DEFAULT_LIMITS, maxTradePct: 30 }, st)).toContain('above the contract cap');
      expect(contractLimitProblem({ ...DEFAULT_LIMITS, minStablePct: 5 }, st)).toContain('below the contract floor');
      expect(contractLimitProblem({ ...DEFAULT_LIMITS, minGapHours: 12 }, st)).toContain('shorter');
      expect(contractLimitProblem({ ...DEFAULT_LIMITS, maxFeeBps: 600 }, null)).toContain('fee limits');
    });
  });

  describe('tally', () => {
    it('needs quorum and a yes majority', () => {
      expect(tally({ yes_weight: '60', no_weight: '40', supply_at_open: '1000' }, 10)).toEqual({
        quorumMet: true,
        passed: true,
      });
      expect(tally({ yes_weight: '60', no_weight: '30', supply_at_open: '1000' }, 10)).toEqual({
        quorumMet: false,
        passed: false,
      });
      expect(tally({ yes_weight: '50', no_weight: '50', supply_at_open: '1000' }, 10).passed).toBe(false);
    });
  });

  describe('applyAction', () => {
    const now = 1_800_000_000_000n;
    const upper = now + 180_000n;
    const day = 86_400_000n;

    it('pauses for the default 72 h and unpauses', () => {
      expect(applyAction(state(), { type: 'pause' }, now, upper).pausedUntil).toBe(now + 72n * 3_600_000n);
      expect(applyAction(state({ pausedUntil: now + day }), { type: 'unpause' }, now, upper).pausedUntil).toBe(now);
      expect(() => applyAction(state(), { type: 'unpause' }, now, upper)).toThrow();
    });

    it('caps a pause at 7 days and enforces the 24 h cooldown', () => {
      expect(() => applyAction(state(), { type: 'pause', hours: 24 * 8 }, now, upper)).toThrow();
      expect(() => applyAction(state({ pausedUntil: now - 3_600_000n }), { type: 'pause' }, now, upper)).toThrow();
      expect(applyAction(state({ pausedUntil: now - day }), { type: 'pause', hours: 1 }, now, upper).pausedUntil).toBe(
        now + 3_600_000n
      );
    });

    it('refuses to turn a rebalance into a datum change', () => {
      expect(() => applyAction(state(), { type: 'rebalance', side: 'buy', units: '1' }, now, upper)).toThrow();
    });

    it('sets the fee within the cap', () => {
      expect(applyAction(state(), { type: 'set_fee', feeBps: 250 }, now, upper)).toEqual(state({ feeBps: 250n }));
      expect(() => applyAction(state(), { type: 'set_fee', feeBps: 501 }, now, upper)).toThrow();
    });
  });
});

describe('vote weight (holder snapshot at open)', () => {
  const snap = { stake_a: '100', stake_b: '0' };
  it('caps by the balance when the proposal opened', () => {
    expect(voteWeight(500n, 500n, snap, 'stake_a')).toBe(100n);
  });
  it('VT bought after the proposal opened does not vote', () => {
    expect(voteWeight(500n, 500n, snap, 'stake_c')).toBe(0n);
    expect(voteWeight(500n, 500n, snap, 'stake_b')).toBe(0n);
  });
  it('VT sold after voting stops counting', () => {
    expect(voteWeight(100n, 40n, snap, 'stake_a')).toBe(40n);
  });
  it('legacy proposals without a snapshot keep min(cast, now)', () => {
    expect(voteWeight(100n, 40n, null, 'x')).toBe(40n);
  });
});

describe('veto mode (auto mandate)', () => {
  const p = (yes: string, no: string) => ({
    yes_weight: yes,
    no_weight: no,
    supply_at_open: '1000',
    mode: 'veto' as const,
  });
  it('passes with no votes at all', () => {
    expect(tally(p('0', '0'), 10, 10).passed).toBe(true);
  });
  it('is blocked when "no" reaches the veto share and outweighs "yes"', () => {
    expect(tally(p('0', '100'), 10, 10)).toMatchObject({ passed: false, vetoed: true });
    expect(tally(p('200', '100'), 10, 10).passed).toBe(true);
    expect(tally(p('0', '99'), 10, 10).passed).toBe(true);
  });
  it('vote mode still needs quorum and a majority', () => {
    expect(tally({ ...p('0', '0'), mode: 'vote' }, 10, 10).passed).toBe(false);
    expect(tally({ ...p('100', '0'), mode: 'vote' }, 10, 10).passed).toBe(true);
  });
});
