import { describe, expect, it } from '@jest/globals';

import { DEFAULT_LIMITS, MandateRule, MarketView, RegimeRule, VaultSnapshot } from './ai-governance.types';
import { allDeclined, evaluate, regimeStatus, sizeCap, validateRules } from './trigger-engine';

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

describe('macro regime rule', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { defaultMandate, rwaAsset } = require('../catalyst-pilot/vault/vault-templates');
  const regime = defaultMandate('macro_rotation', rwaAsset('gold')).rules[0] as MandateRule;
  const macro = (changes: Record<string, number | null>): MarketView => ({
    price: 30,
    changePct: () => null,
    feedChangePct: f => (f in changes ? changes[f] : null),
  });
  const DXY = 'pyth:2307';
  const Y10 = 'pyth:1527';
  const VXX = 'pyth:1772';
  // NAV 1200: asset 840 = 70%. Limits: minStable 25%, maxTrade 25%.
  const limits = { ...DEFAULT_LIMITS, minStablePct: 25 };

  it('default macro mandate passes validation', () => {
    expect(validateRules([regime])).toBeNull();
    expect(validateRules(defaultMandate('rotation', rwaAsset('gold')).rules)).toBeNull();
  });

  it('defensive (weak dollar, falling yields, rising VXX) keeps 70%: no trade', () => {
    const e = run([regime], snap(), macro({ [DXY]: -3, [Y10]: -5, [VXX]: 10 }), {}, limits);
    expect(e.triggers).toHaveLength(0);
  });

  it('risk-on sells toward 30%, capped by the per-trade limit', () => {
    const e = run([regime], snap(), macro({ [DXY]: 3, [Y10]: 5, [VXX]: -10 }), {}, limits);
    expect(e.triggers).toHaveLength(1);
    expect(e.triggers[0]).toMatchObject({ side: 'sell', type: 'regime' });
    expect(e.triggers[0].observed).toMatchObject({ score: -3, targetAssetPct: 30, assetPct: 70 });
    expect(e.triggers[0].maxTradeUsd).toBe(300); // 25% of NAV, desired 40% = 480
  });

  it('neutral buys toward 50% from a low asset share', () => {
    const s = snap({ stableUsd: 840, assetUsd: 360 }); // asset 30%
    const e = run([regime], s, macro({ [DXY]: 0.5, [Y10]: 2, [VXX]: 0 }), {}, limits);
    expect(e.triggers[0]).toMatchObject({ side: 'buy' });
    expect(e.triggers[0].observed).toMatchObject({ score: -1, targetAssetPct: 50 });
  });

  it('inside tolerance does nothing', () => {
    const s = snap({ stableUsd: 540, assetUsd: 660 }); // 55% vs neutral 50%, tolerance 7.5
    expect(run([regime], s, macro({ [DXY]: 0, [Y10]: 0, [VXX]: 0 }), {}, limits).triggers).toHaveLength(0);
  });

  it('a missing or stale signal means no action', () => {
    const e = run([regime], snap(), macro({ [DXY]: 3, [Y10]: 5 }), {}, limits);
    expect(e.triggers).toHaveLength(0);
    expect(e.skipped[0].reason).toContain('VXX');
  });

  it('validation rejects regimes that do not cover every score', () => {
    const bad = {
      ...regime,
      regimes: [
        { name: 'a', minScore: 0, targetAssetPct: 50 },
        { name: 'b', minScore: 2, targetAssetPct: 70 },
      ],
    };
    expect(validateRules([bad as MandateRule])).toContain('lowest regime');
  });
});

describe('basket regime (target weights)', () => {
  // NAV 10,000: gold 3,000 (30%), ADA 2,000 (20%), USDCx 5,000 (50%).
  const basket = (over: Partial<VaultSnapshot> = {}): VaultSnapshot =>
    snap({
      navUsd: 10_000,
      stableUsd: 5_000,
      assetUsd: 5_000,
      lotUsd: 0.01,
      assets: [
        { key: 'gold', label: 'gold', usd: 3_000, price: 3600, lotUsd: 116, priceFeed: 'pyth:346' },
        { key: 'ada', label: 'ADA', usd: 2_000, price: 0.5, lotUsd: 0.0000005, minUsd: 2.5, priceFeed: 'pyth:16' },
      ],
      ...over,
    });
  const rule: MandateRule = {
    id: 'basket',
    type: 'regime',
    windowHours: 168,
    deadbandPct: 1,
    tolerancePct: 5,
    signals: [
      { feed: 'pyth:1', label: 'BTC', direction: 1 },
      { feed: 'pyth:346', label: 'XAU', direction: -1 },
    ],
    regimes: [
      { name: 'risk-on', minScore: 1, targetAssetPct: 70, targetWeights: { gold: 20, ada: 50 } },
      { name: 'risk-off', minScore: -2, targetAssetPct: 40, targetWeights: { gold: 35, ada: 5 } },
    ],
  };
  const signals = (btc: number, xau: number): MarketView => ({
    price: 0,
    changePct: () => null,
    feedChangePct: f => ({ 'pyth:1': btc, 'pyth:346': xau })[f] ?? null,
  });
  const limits = { ...DEFAULT_LIMITS, maxTradePct: 50, minStablePct: 10 };

  it('validates weights', () => {
    expect(validateRules([rule])).toBeNull();
    const over = { ...rule, regimes: [rule.regimes[0], { ...rule.regimes[1], targetWeights: { gold: 80, ada: 30 } }] };
    expect(validateRules([over as MandateRule])).toContain('over 100%');
    const mixed = { ...rule, regimes: [rule.regimes[0], { ...rule.regimes[1], targetWeights: undefined }] };
    expect(validateRules([mixed as MandateRule])).toContain('every regime');
  });

  it('risk-on buys the asset furthest below its target', () => {
    const t = run([rule], basket(), signals(5, -2), {}, limits).triggers[0];
    // ADA 20% -> 50% (gold 30% -> 20% is closer)
    expect(t).toMatchObject({ side: 'buy', asset: 'ada', maxTradeUsd: 3_000 });
  });

  it('risk-off sells the asset furthest above its target, keeping its floor', () => {
    const t = run([rule], basket(), signals(-5, 3), {}, limits).triggers[0];
    // ADA 20% -> 5% (15 points) beats gold 30% -> 35% (5 points, inside tolerance)
    expect(t).toMatchObject({ side: 'sell', asset: 'ada', maxTradeUsd: 1_500 });
    expect(sizeCap('sell', basket(), limits, 'ada')).toBe(2_000 - 2.5);
  });

  it('stays quiet inside the tolerance and skips non-weight rules', () => {
    const near = basket({
      assets: [
        { key: 'gold', label: 'gold', usd: 2_100, price: 3600, lotUsd: 116, priceFeed: 'pyth:346' },
        { key: 'ada', label: 'ADA', usd: 4_800, price: 0.5, lotUsd: 0.0000005, priceFeed: 'pyth:16' },
      ],
    });
    expect(run([rule], near, signals(5, -2), {}, limits).triggers).toHaveLength(0);
    const e = run([band], basket(), signals(5, -2), {}, limits);
    expect(e.triggers).toHaveLength(0);
    expect(e.skipped[0].reason).toContain('target weights');
  });
});

describe('allDeclined', () => {
  const t = { ruleId: 'basket-regime', side: 'buy' as const, asset: 'ada' };

  it('holds back a trigger the AI already turned down', () => {
    expect(allDeclined([t], [t])).toBe(true);
  });

  it('asks again when the side, the asset or any trigger is new', () => {
    expect(allDeclined([t], [])).toBe(false);
    expect(allDeclined([t], [{ ...t, side: 'sell' }])).toBe(false);
    expect(allDeclined([t], [{ ...t, asset: 'gold' }])).toBe(false);
    expect(allDeclined([t, { ruleId: 'dip', side: 'buy' }], [t])).toBe(false);
    expect(allDeclined([], [t])).toBe(false);
  });
});

describe('regimeStatus', () => {
  const rule: RegimeRule = {
    id: 'r',
    type: 'regime',
    windowHours: 168,
    deadbandPct: 2,
    tolerancePct: 5,
    signals: [
      { feed: 'pyth:1', label: 'BTC', direction: 1 },
      { feed: 'pyth:346', label: 'XAU', direction: -1 },
    ],
    regimes: [
      { name: 'risk-on', minScore: 1, targetAssetPct: 70, targetWeights: { gold: 20, ada: 50 } },
      { name: 'risk-off', minScore: -2, targetAssetPct: 60, targetWeights: { gold: 50, ada: 10 } },
    ],
  };
  const changes = (c: Record<string, number | null>): Pick<MarketView, 'feedChangePct'> => ({
    feedChangePct: f => c[f] ?? null,
  });

  it('names the regime, its targets and how each signal votes', () => {
    expect(regimeStatus(rule, changes({ 'pyth:1': 0.623, 'pyth:346': -3 }))).toMatchObject({
      missing: null,
      name: 'risk-on',
      score: 1,
      targetWeights: { gold: 20, ada: 50 },
      signals: [
        { label: 'BTC', changePct: 0.62, vote: 0 },
        { label: 'XAU', changePct: -3, vote: 1 },
      ],
    });
  });

  it('gives no targets when a signal is missing', () => {
    expect(regimeStatus(rule, changes({ 'pyth:1': 5 }))).toMatchObject({
      name: null,
      targetWeights: null,
      signals: [],
    });
  });
});
