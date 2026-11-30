/**
 * Exact off-chain mirror of the on-chain NAV maths (pyth_price.ak + liquid_vault.ak).
 * All values are bigint fractions; every rounding is floor, as on chain.
 */

export interface Frac {
  n: bigint;
  d: bigint;
}

const USDCX_UNIT = 1_000_000n;

const gcd = (a: bigint, b: bigint): bigint => {
  a = a < 0n ? -a : a;
  while (b !== 0n) [a, b] = [b, a % b];
  return a === 0n ? 1n : a;
};

/** Reduced fraction with a positive denominator. */
export const frac = (n: bigint, d = 1n): Frac => {
  if (d === 0n) throw new Error('division by zero');
  if (d < 0n) [n, d] = [-n, -d];
  const g = gcd(n, d);
  return { n: n / g, d: d / g };
};
export const add = (a: Frac, b: Frac): Frac => frac(a.n * b.d + b.n * a.d, a.d * b.d);
export const mul = (a: Frac, b: Frac): Frac => frac(a.n * b.n, a.d * b.d);
export const div = (a: Frac, b: Frac): Frac => frac(a.n * b.d, a.d * b.n);

/** floor for possibly negative fractions (Aiken rational.floor). */
export function floor(a: Frac): bigint {
  const q = a.n / a.d;
  return a.n % a.d !== 0n && a.n < 0n !== a.d < 0n ? q - 1n : q;
}

/** Pyth price = raw * 10^exponent. */
export function pythPrice(raw: bigint, exponent: number): Frac {
  return exponent >= 0 ? frac(raw * 10n ** BigInt(exponent)) : frac(raw, 10n ** BigInt(-exponent));
}

export const fracAdd = add;
export const fracSub = (a: Frac, b: Frac): Frac => frac(a.n * b.d - b.n * a.d, a.d * b.d);

/** Max confidence relative to price accepted on chain (pyth_price.ak max_conf_bps). */
export const MAX_CONF_BPS = 200n;

/** Price band like the validator: buys use price + conf, redeems price - conf. */
export function priceBand(raw: bigint, conf: bigint, exponent: number): { mid: Frac; high: Frac; low: Frac } {
  const c = conf < 0n ? -conf : conf;
  if (c * 10_000n > raw * MAX_CONF_BPS) throw new Error('price confidence too wide; trading is suspended');
  const mid = pythPrice(raw, exponent);
  const cf = pythPrice(c, exponent);
  const low = fracSub(mid, cf);
  if (low.n <= 0n) throw new Error('price band below zero');
  return { mid, high: add(mid, cf), low };
}

export interface NavInput {
  silverUnits: bigint;
  ozNum: bigint;
  ozDen: bigint;
  xagUsd: Frac;
  usdcxHeld: bigint;
}

/** NAV in USD = units x oz x XAG/USD + USDCx held. */
export function navUsd(i: NavInput): Frac {
  const oz = mul(frac(i.silverUnits), frac(i.ozNum, i.ozDen));
  return add(mul(oz, i.xagUsd), frac(i.usdcxHeld, USDCX_UNIT));
}

/** VT minted for a USDCx deposit (base units). */
export function vtForDeposit(depositUnits: bigint, nav: Frac, supply: bigint): bigint {
  if (supply <= 0n || nav.n <= 0n) throw new Error('empty vault');
  return floor(mul(div(frac(depositUnits, USDCX_UNIT), nav), frac(supply)));
}

/** Gross USDCx base units released for burning `vt`. */
export function redeemGross(vt: bigint, nav: Frac, supply: bigint): bigint {
  if (supply <= 0n || vt <= 0n || vt > supply) throw new Error('invalid redeem');
  return floor(mul(mul(frac(vt, supply), nav), frac(USDCX_UNIT)));
}

export function feeOf(amount: bigint, feeBps: bigint): bigint {
  return (amount * feeBps) / 10_000n;
}

export interface BuyQuote {
  vtOut: bigint;
  fee: bigint;
  /** USDCx the user pays in total. */
  totalUsdcx: bigint;
}

export function quoteBuy(depositUnits: bigint, nav: Frac, supply: bigint, feeBps: bigint): BuyQuote {
  const vtOut = vtForDeposit(depositUnits, nav, supply);
  const fee = feeOf(depositUnits, feeBps);
  return { vtOut, fee, totalUsdcx: depositUnits + fee };
}

export interface RedeemQuote {
  gross: bigint;
  fee: bigint;
  /** USDCx the user receives. */
  net: bigint;
}

export function quoteRedeem(vt: bigint, nav: Frac, supply: bigint, feeBps: bigint, usdcxHeld: bigint): RedeemQuote {
  const gross = redeemGross(vt, nav, supply);
  if (gross > usdcxHeld) throw new Error('not enough USDCx in the vault for this redeem');
  const fee = feeOf(gross, feeBps);
  return { gross, fee, net: gross - fee };
}
