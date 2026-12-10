import { describe, expect, it } from '@jest/globals';

import { DEFAULT_LIMITS, MandateRule, MarketView, VaultSnapshot } from './ai-governance.types';
import { evaluate, sizeCap, validateRules } from './trigger-engine';

const NOW = Date.UTC(2026, 11, 10, 12);
const HOUR = 3_600_000;

// 28 oz at $30 = 840 + 360 USDCx -> NAV 1200, stable 30%.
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
  ...over,
});

const market = (price: number, changes: Record<number, number | null> = {}): MarketView => ({
  price,
  changePct: h => (h in changes ? changes[h] : null),
});

const band: MandateRule = { id: 'band', type: 'band', minStablePct: 20, maxStablePct: 40, targetStablePct: 30 };
const dip: MandateRule = { id: 'dip', type: 'move', windowHours: 168, changePct: -5, side: 'buy', tradePct: 10 };
const rally: MandateRule = { id: 'rally', type: 'move', windowHours: 168, changePct: 8, side: 'sell', tradePct: 10 };
const floor: MandateRule = { id: 'floor', type: 'level', below: 25, side: 'buy', tradePct: 10 };

const run = (
  rules: MandateRule[],
  s = snap(),
  m = market(30),
  last: Record<string, number> = {},
  limits = DEFAULT_LIMITS
): ReturnType<typeof evaluate> => evaluate({ rules, limits }, s, m, { lastTriggerAtMs: last, nowMs: NOW });

describe('trigger engine', () => {
  it('band: quiet inside, buys above, sells below', () => {
    expect(run([band]).triggers).toHaveLength(0);
    const high = run([band], snap({ stableUsd: 600, assetUsd: 600 })).triggers[0];
    expect(high.side).toBe('buy');
    expect(high.maxTradeUsd).toBe(240); // 50% -> 30% of 1200
    const low = run([band], snap({ stableUsd: 120, assetUsd: 1080 })).triggers[0];
    expect(low.side).toBe('sell');
    expect(low.maxTradeUsd).toBe(240);
  });

  it('move: fires on the signed threshold only', () => {
    expect(run([dip], snap(), market(30, { 168: -4.9 })).triggers).toHaveLength(0);
    const t = run([dip], snap(), market(28, { 168: -6 })).triggers[0];
    expect(t).toMatchObject({ ruleId: 'dip', side: 'buy', maxTradeUsd: 120 });
    expect(run([rally], snap(), market(33, { 168: 8 })).triggers[0].side).toBe('sell');
  });

  it('move: skips without enough history', () => {
    const e = run([dip], snap(), market(30));
    expect(e.triggers).toHaveLength(0);
    expect(e.skipped[0].reason).toContain('history');
  });

  it('level: fires at or below the level', () => {
    expect(run([floor], snap(), market(25.01)).triggers).toHaveLength(0);
    expect(run([floor], snap(), market(25)).triggers).toHaveLength(1);
  });

  it('global guards block everything', () => {
    expect(run([floor], snap({ paused: true }), market(20)).blocked).toBe('vault is paused');
    expect(run([floor], snap({ marketOpen: false }), market(20)).blocked).toBe('market is closed');
    expect(run([floor], snap({ outsideVtPct: 5 }), market(20)).blocked).toContain('outside holders');
    expect(run([floor], snap({ outsideVtPct: null }), market(20)).blocked).toContain('unknown');
    expect(run([floor], snap({ lastTradeAtMs: NOW - 2 * HOUR }), market(20)).blocked).toContain('last trade');
    expect(run([floor], snap({ lastTradeAtMs: NOW - 25 * HOUR }), market(20)).triggers).toHaveLength(1);
  });

  it('rule cooldown', () => {
    const e = run([floor], snap(), market(20), { floor: NOW - HOUR });
    expect(e.triggers).toHaveLength(0);
    expect(e.skipped[0].reason).toContain('cooling');
    expect(run([floor], snap(), market(20), { floor: NOW - 25 * HOUR }).triggers).toHaveLength(1);
  });

  it('buy size keeps the stable reserve; sell keeps one lot', () => {
    // stable 150 of 1200 (12.5%): reserve 10% = 120 -> only 30 USD spendable = 1 lot
    expect(sizeCap('buy', snap({ stableUsd: 150, assetUsd: 1050 }), DEFAULT_LIMITS)).toBe(30);
    expect(sizeCap('sell', snap({ assetUsd: 60, stableUsd: 1140 }), DEFAULT_LIMITS)).toBe(30);
    // reserve exhausted: skipped, below one lot
    const e = run([floor], snap({ stableUsd: 130, assetUsd: 1070 }), market(20));
    expect(e.triggers).toHaveLength(0);
    expect(e.skipped[0].reason).toContain('below one lot');
  });

  it('caps by max trade percent of NAV', () => {
    const big: MandateRule = { ...floor, tradePct: 90 };
    expect(run([big], snap({ stableUsd: 1000, assetUsd: 200 }), market(20)).triggers[0].maxTradeUsd).toBe(300);
  });
});

describe('rule validation', () => {
  it('accepts the examples and rejects bad input', () => {
    expect(validateRules([band, dip, rally, floor])).toBeNull();
    expect(validateRules([band, band])).toContain('duplicate');
    expect(validateRules([{ ...band, minStablePct: 50 }])).toContain('min <= target');
    expect(validateRules([{ ...dip, changePct: 0 }])).toContain('non-zero');
    expect(validateRules([{ id: 'x', type: 'level', side: 'buy', tradePct: 5 }])).toContain('below or above');
    expect(validateRules([{ ...floor, id: 'bad id!' }])).toContain('rule id');
  });
});
