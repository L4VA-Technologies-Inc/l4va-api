/**
 * Off-chain mirror of the basket vault (V6) types:
 * vault-contract/pilot/lib/basket/basket.ak and lib/basket/limits.ak.
 * Golden vectors: vault-contract/pilot/validators/basket_golden.test.ak.
 */
import {
  PD,
  PlutusAddress,
  RebalanceRules,
  address,
  asAddress,
  asBool,
  asBytes,
  asConstr,
  asInt,
  asList,
  bool,
  bytes,
  constr,
  int,
} from '../vault/liquid-vault.codec';

export interface BasketAsset {
  /** '' = ADA (then name '' and unit 1/1e6). */
  policy: string;
  /** Hex asset name. */
  name: string;
  /** Pyth Pro feed id. */
  feed: bigint;
  /** Feed units per asset base unit: unitNum / unitDen. */
  unitNum: bigint;
  unitDen: bigint;
  rejectClosedMarket: boolean;
}

/**
 * Fixed at Init, never changed. `usdcxFeed` (here) and `approver` (state) exist only on vaults of
 * the hardened contract; the first preprod vault has neither and is still read and traded.
 */
export interface BasketConfig {
  assets: BasketAsset[];
  usdcxPolicy: string;
  usdcxName: string;
  /** Pyth feed of USDC/USD: priced trades stop when it leaves $1. */
  usdcxFeed?: bigint;
  pythId: string;
  vtName: string;
  /** Logic scripts (stake credentials) the treasury defers to. */
  trade: string;
  rebalance: string;
  adminLogic: string;
}

export interface BasketState {
  config: BasketConfig;
  admin: string;
  /** Second key: co-signs rebalances and admin changes; can start a pause alone. */
  approver?: string;
  vtSupply: bigint;
  feeBps: bigint;
  feeAddress: PlutusAddress;
  /** POSIX ms; trading is paused until then (0 = open). */
  pausedUntil: bigint;
  maxAgeMs: bigint;
  maxValidityMs: bigint;
  rebalance: RebalanceRules;
  /** Max share of NAV per asset after a purchase, bps, same order as config.assets. */
  maxWeights: bigint[];
  /** Lower validity bound of the last rebalance tx, POSIX ms (0 = never). */
  lastRebalanceMs: bigint;
}

export type BasketMintAction = { type: 'Init'; initialVt: bigint } | { type: 'Trade' };
/** Treasury spend redeemer: the logic script that must run in the same tx. */
export type TreasuryAction = 'UseTrade' | 'UseRebalance' | 'UseAdmin';
export type TradeAction = 'Buy' | 'Redeem' | 'RedeemInKind';

export const isAdaAsset = (a: Pick<BasketAsset, 'policy'>): boolean => a.policy === '';
/** Evolution / Lucid unit of an asset: 'lovelace' for ADA, else policy + name. */
export const assetUnit = (a: Pick<BasketAsset, 'policy' | 'name'>): string =>
  isAdaAsset(a) ? 'lovelace' : a.policy + a.name;

function encodeAsset(a: BasketAsset): PD {
  return constr(0, [
    bytes(a.policy),
    bytes(a.name),
    int(a.feed),
    int(a.unitNum),
    int(a.unitDen),
    bool(a.rejectClosedMarket),
  ]);
}

export function encodeBasketState(s: BasketState): PD {
  const c = s.config;
  return constr(0, [
    constr(0, [
      { list: c.assets.map(encodeAsset) },
      bytes(c.usdcxPolicy),
      bytes(c.usdcxName),
      ...(c.usdcxFeed === undefined ? [] : [int(c.usdcxFeed)]),
      bytes(c.pythId),
      bytes(c.vtName),
      bytes(c.trade),
      bytes(c.rebalance),
      bytes(c.adminLogic),
    ]),
    bytes(s.admin),
    ...(s.approver === undefined ? [] : [bytes(s.approver)]),
    int(s.vtSupply),
    int(s.feeBps),
    address(s.feeAddress),
    int(s.pausedUntil),
    int(s.maxAgeMs),
    int(s.maxValidityMs),
    constr(0, [
      int(s.rebalance.maxTradeBps),
      int(s.rebalance.maxSlippageBps),
      int(s.rebalance.minGapMs),
      int(s.rebalance.minReserveBps),
    ]),
    { list: s.maxWeights.map(int) },
    int(s.lastRebalanceMs),
  ]);
}

function decodeAsset(pd: PD): BasketAsset {
  const f = asConstr(pd, 6).fields;
  return {
    policy: asBytes(f[0]),
    name: asBytes(f[1]),
    feed: asInt(f[2]),
    unitNum: asInt(f[3]),
    unitDen: asInt(f[4]),
    rejectClosedMarket: asBool(f[5]),
  };
}

export function decodeBasketState(pd: PD): BasketState {
  const all = asConstr(pd).fields;
  const hardened = all.length === 12;
  const f = hardened ? all.filter((_, i) => i !== 2) : asConstr(pd, 11).fields;
  const approver = hardened ? asBytes(all[2]) : undefined;
  const cfg = asConstr(f[0], hardened ? 9 : 8).fields;
  const c = hardened ? cfg.filter((_, i) => i !== 3) : cfg;
  const usdcxFeed = hardened ? asInt(cfg[3]) : undefined;
  const rb = asConstr(f[8], 4).fields;
  return {
    config: {
      assets: asList(c[0]).map(decodeAsset),
      usdcxPolicy: asBytes(c[1]),
      usdcxName: asBytes(c[2]),
      ...(usdcxFeed === undefined ? {} : { usdcxFeed }),
      pythId: asBytes(c[3]),
      vtName: asBytes(c[4]),
      trade: asBytes(c[5]),
      rebalance: asBytes(c[6]),
      adminLogic: asBytes(c[7]),
    },
    admin: asBytes(f[1]),
    ...(approver === undefined ? {} : { approver }),
    vtSupply: asInt(f[2]),
    feeBps: asInt(f[3]),
    feeAddress: asAddress(f[4]),
    pausedUntil: asInt(f[5]),
    maxAgeMs: asInt(f[6]),
    maxValidityMs: asInt(f[7]),
    rebalance: {
      maxTradeBps: asInt(rb[0]),
      maxSlippageBps: asInt(rb[1]),
      minGapMs: asInt(rb[2]),
      minReserveBps: asInt(rb[3]),
    },
    maxWeights: asList(f[9]).map(asInt),
    lastRebalanceMs: asInt(f[10]),
  };
}

export function encodeBasketMintAction(a: BasketMintAction): PD {
  return a.type === 'Init' ? constr(0, [int(a.initialVt)]) : constr(1);
}

export function encodeTreasuryAction(a: TreasuryAction): PD {
  return constr({ UseTrade: 0, UseRebalance: 1, UseAdmin: 2 }[a]);
}

export function encodeTradeAction(a: TradeAction): PD {
  return constr({ Buy: 0, Redeem: 1, RedeemInKind: 2 }[a]);
}

export function encodeRebalanceAction(index: number): PD {
  return constr(0, [int(BigInt(index))]);
}

/** Redeemer of the admin logic script and of stake registrations (any data; Void). */
export const VOID: PD = constr(0);
