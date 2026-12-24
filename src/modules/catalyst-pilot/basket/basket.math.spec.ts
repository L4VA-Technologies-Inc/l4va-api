import { describe, expect, it } from '@jest/globals';

import { type Frac, frac, pythPrice, quoteBuy, quoteRedeem } from '../vault/liquid-vault.math';

import type { BasketAsset } from './basket.codec';
import {
  basketFee,
  basketNav,
  pegProblem,
  quoteBasketBuy,
  quoteBasketRebalance,
  quoteBasketRedeem,
  quoteInKind,
} from './basket.math';

// Same basket as vault-contract/pilot/validators/basket_vault.test.ak.
const gold: BasketAsset = {
  policy: '8d9cd65c4555e4224ed276af47be7785ae8056b4436aac4ef69ef669',
  name: '66474c44',
  feed: 346n,
  unitNum: 10_000n,
  unitDen: 311_035n,
  rejectClosedMarket: true,
};
const ada: BasketAsset = {
  policy: '',
  name: '',
  feed: 16n,
  unitNum: 1n,
  unitDen: 1_000_000n,
  rejectClosedMarket: false,
};
const assets = [gold, ada];
const mids = [pythPrice(3_630_005n, -3), pythPrice(12_591_105n, -8)];
const held = [100n, 50_000_000_000n];
const usdcxHeld = 10_000_000_000n;
const base = {
  assets,
  held,
  usdcxHeld,
  mids,
  maxTradeBps: 2500n,
  maxSlippageBps: 100n,
  minReserveBps: 1000n,
  maxWeightsBps: [6000n, 7000n],
};

describe('basket maths (mirrors basket_vault.test.ak)', () => {
  it('NAV sums every asset and USDCx', () => {
    const nav = basketNav(assets, held, mids, usdcxHeld);
    // 100 g = 3.2150 oz x 3630.005 + 50,000 x 0.12591105 + 10,000 ~ 27,966.5 USD
    expect(Number(nav.n) / Number(nav.d)).toBeCloseTo(27_966.5, 0);
  });

  it('buy and redeem reuse the single-asset quotes on the basket NAV', () => {
    const nav = basketNav(assets, held, mids, usdcxHeld);
    expect(quoteBuy(1_000_000_000n, nav, 1_000_000_000n, 100n).vtOut).toBeGreaterThan(0n);
    expect(() => quoteRedeem(500_000_000n, nav, 1_000_000_000n, 100n, usdcxHeld)).toThrow('USDCx');
  });

  it('gold limits at mid +/- 1% match the contract test boundaries', () => {
    const buy = quoteBasketRebalance({ ...base, side: 'buy', index: 0, units: 10n });
    const sell = quoteBasketRebalance({ ...base, side: 'sell', index: 0, units: 10n });
    // value = 10 x 10000/311035 x 3630.005 USD
    const v = (10 * 10_000 * 3630.005) / 311_035;
    expect(Number(buy.limitUsdcx)).toBeCloseTo(v * 1.01 * 1e6, -1);
    expect(Number(sell.limitUsdcx)).toBeCloseTo(v * 0.99 * 1e6, -1);
  });

  it('checks size cap, reserve, weight cap and the ADA floor', () => {
    expect(() => quoteBasketRebalance({ ...base, side: 'sell', index: 0, units: 70n })).toThrow('per-trade cap');
    expect(() =>
      quoteBasketRebalance({ ...base, usdcxHeld: 3_000_000_000n, side: 'buy', index: 0, units: 10n })
    ).toThrow('reserve');
    expect(() =>
      quoteBasketRebalance({ ...base, maxWeightsBps: [6000n, 3000n], side: 'buy', index: 1, units: 20_000_000_000n })
    ).toThrow('weight cap');
    expect(
      quoteBasketRebalance({ ...base, maxWeightsBps: [6000n, 3500n], side: 'buy', index: 1, units: 20_000_000_000n })
        .weightAfterBps
    ).toBeLessThanOrEqual(3500);
    const small = { ...base, held: [100n, 10_000_000n] };
    expect(() => quoteBasketRebalance({ ...small, side: 'sell', index: 1, units: 6_000_000n })).toThrow('5 ADA');
    expect(quoteBasketRebalance({ ...small, side: 'sell', index: 1, units: 5_000_000n }).unitsAfter).toBe(5_000_000n);
  });

  it('rejects an index outside the basket', () => {
    expect(() => quoteBasketRebalance({ ...base, side: 'sell', index: 2, units: 1n })).toThrow('position 2');
  });
});

describe('hardened basket rules', () => {
  const config = {
    assets,
    usdcxPolicy: '',
    usdcxName: '',
    pythId: '',
    vtName: '',
    trade: '',
    rebalance: '',
    adminLogic: '',
  };
  const vault = { config, vtSupply: 1_000_000_000n, feeBps: 100n };

  it('rounds the fee up and refuses dust', () => {
    expect(basketFee(1_000_000n, 100n)).toBe(10_000n);
    expect(basketFee(1_000_001n, 100n)).toBe(10_001n);
    const nav = basketNav(assets, held, mids, usdcxHeld);
    expect(() => quoteBasketBuy(999_999n, nav, 1_000_000_000n, 100n)).toThrow('1 USDCx');
    expect(() => quoteBasketRedeem(30_000n, nav, 1_000_000_000n, 100n, usdcxHeld)).toThrow('1 USDCx');
  });

  it('in-kind share matches the contract test (10% of supply, 1% fee)', () => {
    expect(quoteInKind(vault, 100_000_000n, held, usdcxHeld)).toEqual({
      units: [9n, 4_949_505_000n],
      usdcx: 990_000_000n,
      feeBps: 100n,
    });
  });

  it('the last holder takes everything above the ADA floor, without a fee', () => {
    expect(quoteInKind(vault, 1_000_000_000n, held, usdcxHeld)).toEqual({
      units: [100n, 49_995_000_000n],
      usdcx: usdcxHeld,
      feeBps: 0n,
    });
    expect(() => quoteInKind(vault, 1_000_000_001n, held, usdcxHeld)).toThrow();
    expect(() => quoteInKind(vault, 999_999n, held, usdcxHeld)).toThrow('1 vault token');
  });

  it('USDC must be within $0.99 (vault receives) and $1.01 (vault pays)', () => {
    const at = (raw: bigint): { low: Frac; high: Frac } => ({ low: frac(raw, 10_000n), high: frac(raw, 10_000n) });
    expect(pegProblem(at(9_900n), true)).toBeNull();
    expect(pegProblem(at(9_899n), true)).toContain('below');
    expect(pegProblem(at(9_899n), false)).toBeNull();
    expect(pegProblem(at(10_100n), false)).toBeNull();
    expect(pegProblem(at(10_101n), false)).toContain('above');
  });
});
