/**
 * Exact off-chain mirror of the basket vault maths (lib/basket/basket.ak, validators/basket_vault.ak).
 * Buy / redeem quotes reuse the single-asset functions (quoteBuy, quoteRedeem) with the basket NAV.
 */
import { Frac, add, floor, frac, mul } from '../vault/liquid-vault.math';

import { BASKET_MIN_LOVELACE } from './basket-templates';
import type { BasketAsset } from './basket.codec';

const USDCX_UNIT = 1_000_000n;
const ge = (a: Frac, b: Frac): boolean => a.n * b.d >= b.n * a.d;
const bps = (x: Frac, b: bigint): Frac => mul(x, frac(b, 10_000n));
const ceil = (f: Frac): bigint => -floor(frac(-f.n, f.d));

/** USD value of `units` base units of an asset at `px` (USD per feed unit): basket.value_usd. */
export function assetUsd(units: bigint, a: Pick<BasketAsset, 'unitNum' | 'unitDen'>, px: Frac): Frac {
  return mul(mul(frac(units), frac(a.unitNum, a.unitDen)), px);
}

/** NAV in USD: every asset at its price + USDCx (basket.nav). `units` and `prices` follow the asset order. */
export function basketNav(assets: BasketAsset[], units: bigint[], prices: Frac[], usdcxHeld: bigint): Frac {
  if (units.length !== assets.length || prices.length !== assets.length)
    throw new Error('one amount and price per asset');
  return assets.reduce((acc, a, i) => add(acc, assetUsd(units[i], a, prices[i])), frac(usdcxHeld, USDCX_UNIT));
}

export interface BasketRebalanceInput {
  side: 'buy' | 'sell';
  /** Position of the traded asset in config.assets. */
  index: number;
  /** Base units the vault buys or sells (lovelace for ADA). */
  units: bigint;
  assets: BasketAsset[];
  held: bigint[];
  usdcxHeld: bigint;
  /** Pyth mid prices, asset order. */
  mids: Frac[];
  maxTradeBps: bigint;
  maxSlippageBps: bigint;
  minReserveBps: bigint;
  maxWeightsBps: bigint[];
  /** Counterparty spread over mid, bps (<= maxSlippageBps). */
  spreadBps?: bigint;
}

export interface BasketRebalanceQuote {
  /** USDCx base units leaving (buy) or entering (sell) the treasury. */
  usdcx: bigint;
  valueUsd: Frac;
  navBeforeUsd: Frac;
  /** Contract limit: max paid (buy) / min received (sell), base units. */
  limitUsdcx: bigint;
  unitsAfter: bigint;
  usdcxAfter: bigint;
  /** Weight of the traded asset after the trade, bps of NAV (mid). */
  weightAfterBps: number;
}

/**
 * Prices a rebalance of one asset against USDCx at mid +/- spread and checks every limit the
 * rebalance script checks. Throws with a plain reason when the contract would reject it.
 */
export function quoteBasketRebalance(i: BasketRebalanceInput): BasketRebalanceQuote {
  const a = i.assets[i.index];
  if (!a) throw new Error(`no basket asset at position ${i.index}`);
  if (i.units <= 0n) throw new Error('rebalance size must be positive');
  const spread = i.spreadBps ?? 0n;
  if (spread < 0n || spread > i.maxSlippageBps) throw new Error('counterparty spread above the slippage limit');
  const mid = i.mids[i.index];
  const valueUsd = assetUsd(i.units, a, mid);
  const navBeforeUsd = basketNav(i.assets, i.held, i.mids, i.usdcxHeld);
  if (!ge(bps(navBeforeUsd, i.maxTradeBps), valueUsd)) throw new Error('trade above the per-trade cap of NAV');
  const unitsOf = (usd: Frac): Frac => mul(usd, frac(USDCX_UNIT));
  const heldAfter = [...i.held];

  if (i.side === 'buy') {
    const usdcx = floor(unitsOf(bps(valueUsd, 10_000n + spread)));
    const limitUsdcx = floor(unitsOf(bps(valueUsd, 10_000n + i.maxSlippageBps)));
    if (usdcx > i.usdcxHeld) throw new Error('not enough USDCx in the vault');
    heldAfter[i.index] = i.held[i.index] + i.units;
    const usdcxAfter = i.usdcxHeld - usdcx;
    const navAfter = basketNav(i.assets, heldAfter, i.mids, usdcxAfter);
    if (!ge(frac(usdcxAfter, USDCX_UNIT), bps(navAfter, i.minReserveBps))) {
      throw new Error('purchase would take USDCx below the redeem reserve');
    }
    const after = assetUsd(heldAfter[i.index], a, mid);
    if (!ge(bps(navAfter, i.maxWeightsBps[i.index]), after)) {
      throw new Error(`purchase would put the asset above its ${Number(i.maxWeightsBps[i.index]) / 100}% weight cap`);
    }
    return {
      usdcx,
      valueUsd,
      navBeforeUsd,
      limitUsdcx,
      unitsAfter: heldAfter[i.index],
      usdcxAfter,
      weightAfterBps: weightBps(after, navAfter),
    };
  }
  const usdcx = ceil(unitsOf(bps(valueUsd, 10_000n - spread)));
  const limitUsdcx = ceil(unitsOf(bps(valueUsd, 10_000n - i.maxSlippageBps)));
  heldAfter[i.index] = i.held[i.index] - i.units;
  if (heldAfter[i.index] < 0n) throw new Error('not enough of the asset in the vault');
  if (a.policy === '' && heldAfter[i.index] < BASKET_MIN_LOVELACE) {
    throw new Error(`the vault must keep at least ${BASKET_MIN_LOVELACE / 1_000_000n} ADA`);
  }
  const usdcxAfter = i.usdcxHeld + usdcx;
  const navAfter = basketNav(i.assets, heldAfter, i.mids, usdcxAfter);
  return {
    usdcx,
    valueUsd,
    navBeforeUsd,
    limitUsdcx,
    unitsAfter: heldAfter[i.index],
    usdcxAfter,
    weightAfterBps: weightBps(assetUsd(heldAfter[i.index], a, mid), navAfter),
  };
}

function weightBps(part: Frac, whole: Frac): number {
  if (whole.n <= 0n) return 0;
  return Number((part.n * whole.d * 10_000n) / (part.d * whole.n));
}
