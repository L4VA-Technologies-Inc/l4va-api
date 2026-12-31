/**
 * Exact off-chain mirror of the basket vault maths (lib/basket/basket.ak, validators/basket_vault.ak).
 */
import {
  BuyQuote,
  Frac,
  RedeemQuote,
  add,
  floor,
  frac,
  mul,
  redeemGross,
  vtForDeposit,
} from '../vault/liquid-vault.math';

import { BASKET_MIN_LOVELACE } from './basket-templates';
import { isAdaAsset, type BasketAsset, type BasketState } from './basket.codec';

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

/** limits.ak min_trade_usdcx: smallest buy or redeem, USDCx base units. */
export const BASKET_MIN_TRADE_USDCX = 1_000_000n;
/** limits.ak min_vt: smallest in-kind redeem, VT base units. */
export const BASKET_MIN_VT = 1_000_000n;

/** Fee rounded up (limits.ak fee_of). */
export const basketFee = (amount: bigint, feeBps: bigint): bigint => (amount * feeBps + 9_999n) / 10_000n;

export function quoteBasketBuy(deposit: bigint, navHigh: Frac, supply: bigint, feeBps: bigint): BuyQuote {
  if (deposit < BASKET_MIN_TRADE_USDCX) throw new Error('the smallest deposit is 1 USDCx');
  const fee = basketFee(deposit, feeBps);
  return { vtOut: vtForDeposit(deposit, navHigh, supply), fee, totalUsdcx: deposit + fee };
}

export function quoteBasketRedeem(
  vt: bigint,
  navLow: Frac,
  supply: bigint,
  feeBps: bigint,
  usdcxHeld: bigint
): RedeemQuote {
  const gross = redeemGross(vt, navLow, supply);
  if (gross < BASKET_MIN_TRADE_USDCX) throw new Error('the smallest redeem is worth 1 USDCx');
  if (gross > usdcxHeld) throw new Error('not enough USDCx in the vault for this redeem');
  const fee = basketFee(gross, feeBps);
  return { gross, fee, net: gross - fee };
}

export interface InKindQuote {
  /** Base units paid per asset, in basket order (lovelace for ADA). */
  units: bigint[];
  usdcx: bigint;
  /** Part of the share that stays in the vault for the other holders, bps (0 for the last holder). */
  feeBps: bigint;
}

/** Share of every asset for burning `vt` (basket.in_kind_ok). Needs no price. */
export function quoteInKind(
  s: Pick<BasketState, 'config' | 'vtSupply' | 'feeBps'>,
  vt: bigint,
  held: bigint[],
  usdcxHeld: bigint
): InKindQuote {
  const last = vt === s.vtSupply;
  if (vt <= 0n || vt > s.vtSupply) throw new Error('invalid redeem');
  if (vt < BASKET_MIN_VT && !last) throw new Error('the smallest in-kind redeem is 1 vault token');
  const feeBps = last ? 0n : s.feeBps;
  const share = (units: bigint): bigint => (units * vt * (10_000n - feeBps)) / (s.vtSupply * 10_000n);
  return {
    units: s.config.assets.map((a, i) => share(isAdaAsset(a) ? held[i] - BASKET_MIN_LOVELACE : held[i])),
    usdcx: share(usdcxHeld),
    feeBps,
  };
}

/**
 * basket.peg_holds: the vault takes USDCx at $1 only while USDC is worth at least $0.99, and pays
 * it out only while it is worth at most $1.01. Returns the reason a trade must wait, or null.
 */
export function pegProblem(usdc: { low: Frac; high: Frac }, vaultReceives: boolean): string | null {
  if (vaultReceives && !ge(usdc.low, frac(99n, 100n))) {
    return 'USDC is below $0.99: the vault does not accept USDCx until it recovers';
  }
  if (!vaultReceives && !ge(frac(101n, 100n), usdc.high)) {
    return 'USDC is above $1.01: the vault does not pay out USDCx until it settles';
  }
  return null;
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
