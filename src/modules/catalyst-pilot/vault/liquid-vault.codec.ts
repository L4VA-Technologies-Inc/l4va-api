import {
  BaseAddress,
  Credential as CslCredential,
  EnterpriseAddress,
  Ed25519KeyHash,
  PlutusData,
  PlutusDatumSchema,
  ScriptHash,
} from '@emurgo/cardano-serialization-lib-nodejs';

/**
 * Off-chain mirror of vault-contract/pilot/validators/liquid_vault.ak types.
 * Encoding uses the CSL "detailed schema" JSON form of PlutusData.
 */

export type PD = { constructor: number; fields: PD[] } | { int: bigint } | { bytes: string } | { list: PD[] };

export interface Credential {
  type: 'key' | 'script';
  hash: string;
}

export interface PlutusAddress {
  payment: Credential;
  stake?: Credential;
}

export interface PriceRules {
  pythId: string;
  maxAgeMs: bigint;
  maxValidityMs: bigint;
  rejectClosedMarket: boolean;
}

/** Limits of the v4 Rebalance action (liquid_vault.ak RebalanceRules). */
export interface RebalanceRules {
  maxTradeBps: bigint;
  maxSlippageBps: bigint;
  minGapMs: bigint;
  minReserveBps: bigint;
}

export interface VaultState {
  admin: string;
  vtName: string;
  vtSupply: bigint;
  rwaPolicy: string;
  /** Exact RWA asset names (hex), sorted ascending, 1..8 (liquid_vault.ak max_rwa_names). */
  rwaNames: string[];
  unitNum: bigint;
  unitDen: bigint;
  usdcxPolicy: string;
  usdcxName: string;
  priceFeed: bigint;
  rules: PriceRules;
  feeBps: bigint;
  feeAddress: PlutusAddress;
  /** POSIX ms; trading is paused until then (0 = open). */
  pausedUntil: bigint;
  rebalance: RebalanceRules;
  /** Lower validity bound of the last Rebalance tx, POSIX ms (0 = never). */
  lastRebalanceMs: bigint;
}

export type SpendAction = 'Buy' | 'Redeem' | 'Admin' | 'Rebalance';
export type MintAction = { type: 'Init'; initialVt: bigint } | { type: 'Trade' };

export const constr = (i: number, fields: PD[] = []): PD => ({ constructor: i, fields });
export const int = (n: bigint): PD => ({ int: n });
export const bytes = (hex: string): PD => ({ bytes: hex.toLowerCase() });
export const bool = (b: boolean): PD => constr(b ? 1 : 0);

function credential(c: Credential): PD {
  return constr(c.type === 'key' ? 0 : 1, [bytes(c.hash)]);
}

export function address(a: PlutusAddress): PD {
  // Option<StakeCredential>: Some = 0, None = 1; Inline(credential) = 0.
  const stake = a.stake ? constr(0, [constr(0, [credential(a.stake)])]) : constr(1);
  return constr(0, [credential(a.payment), stake]);
}

export function encodeVaultState(s: VaultState): PD {
  return constr(0, [
    bytes(s.admin),
    bytes(s.vtName),
    int(s.vtSupply),
    bytes(s.rwaPolicy),
    { list: sortedNames(s.rwaNames).map(bytes) },
    int(s.unitNum),
    int(s.unitDen),
    bytes(s.usdcxPolicy),
    bytes(s.usdcxName),
    int(s.priceFeed),
    constr(0, [
      bytes(s.rules.pythId),
      int(s.rules.maxAgeMs),
      int(s.rules.maxValidityMs),
      bool(s.rules.rejectClosedMarket),
    ]),
    int(s.feeBps),
    address(s.feeAddress),
    int(s.pausedUntil),
    constr(0, [
      int(s.rebalance.maxTradeBps),
      int(s.rebalance.maxSlippageBps),
      int(s.rebalance.minGapMs),
      int(s.rebalance.minReserveBps),
    ]),
    int(s.lastRebalanceMs),
  ]);
}

export function encodeSpendAction(a: SpendAction): PD {
  return constr({ Buy: 0, Redeem: 1, Admin: 2, Rebalance: 3 }[a]);
}

export function encodeMintAction(a: MintAction): PD {
  return a.type === 'Init' ? constr(0, [int(a.initialVt)]) : constr(1);
}

/** Pyth withdraw redeemer: List<ByteArray> of signed updates. */
export function encodePythRedeemer(updatesHex: string[]): PD {
  return { list: updatesHex.map(bytes) };
}

/** Detailed-schema JSON with integers as bare JSON numbers (bigint-safe). */
function toJson(pd: PD): string {
  if ('int' in pd) return `{"int":${pd.int.toString()}}`;
  if ('bytes' in pd) return JSON.stringify({ bytes: pd.bytes });
  if ('list' in pd) return `{"list":[${pd.list.map(toJson).join(',')}]}`;
  return `{"constructor":${pd.constructor},"fields":[${pd.fields.map(toJson).join(',')}]}`;
}

export function toCborHex(pd: PD): string {
  return PlutusData.from_json(toJson(pd), PlutusDatumSchema.DetailedSchema).to_hex();
}

export function fromCborHex(hex: string): PD {
  const json = PlutusData.from_hex(hex).to_json(PlutusDatumSchema.DetailedSchema);
  // Keep integers exact: wrap every "int" value as a string before JSON.parse.
  const safe = json.replace(/"int":\s*(-?\d+)/g, '"int":"$1"');
  return JSON.parse(safe, (k, v) => (k === 'int' ? BigInt(v) : v)) as PD;
}

// --- decoding -------------------------------------------------------------

export function asConstr(pd: PD, expectedFields?: number): { constructor: number; fields: PD[] } {
  // `'constructor' in x` is true for every object, so test `fields`.
  if (!('fields' in pd)) throw new Error('expected constr');
  if (expectedFields !== undefined && pd.fields.length !== expectedFields) {
    throw new Error(`expected ${expectedFields} fields, got ${pd.fields.length}`);
  }
  return pd;
}

export function asInt(pd: PD): bigint {
  if (!('int' in pd)) throw new Error('expected int');
  return BigInt(pd.int);
}

export function asBytes(pd: PD): string {
  if (!('bytes' in pd)) throw new Error('expected bytes');
  return pd.bytes;
}

export function asBool(pd: PD): boolean {
  return asConstr(pd, 0).constructor === 1;
}

function asCredential(pd: PD): Credential {
  const c = asConstr(pd, 1);
  return { type: c.constructor === 0 ? 'key' : 'script', hash: asBytes(c.fields[0]) };
}

export function asAddress(pd: PD): PlutusAddress {
  const [pay, stakeOpt] = asConstr(pd, 2).fields;
  const opt = asConstr(stakeOpt);
  if (opt.constructor === 1) return { payment: asCredential(pay) };
  const ref = asConstr(opt.fields[0]);
  if (ref.constructor !== 0) throw new Error('pointer stake credentials are not supported');
  return { payment: asCredential(pay), stake: asCredential(ref.fields[0]) };
}

export function decodeVaultState(pd: PD): VaultState {
  const f = asConstr(pd, 16).fields;
  const r = asConstr(f[10], 4).fields;
  const rb = asConstr(f[14], 4).fields;
  return {
    admin: asBytes(f[0]),
    vtName: asBytes(f[1]),
    vtSupply: asInt(f[2]),
    rwaPolicy: asBytes(f[3]),
    rwaNames: asList(f[4]).map(asBytes),
    unitNum: asInt(f[5]),
    unitDen: asInt(f[6]),
    usdcxPolicy: asBytes(f[7]),
    usdcxName: asBytes(f[8]),
    priceFeed: asInt(f[9]),
    rules: {
      pythId: asBytes(r[0]),
      maxAgeMs: asInt(r[1]),
      maxValidityMs: asInt(r[2]),
      rejectClosedMarket: asBool(r[3]),
    },
    feeBps: asInt(f[11]),
    feeAddress: asAddress(f[12]),
    pausedUntil: asInt(f[13]),
    rebalance: {
      maxTradeBps: asInt(rb[0]),
      maxSlippageBps: asInt(rb[1]),
      minGapMs: asInt(rb[2]),
      minReserveBps: asInt(rb[3]),
    },
    lastRebalanceMs: asInt(f[15]),
  };
}

export function asList(pd: PD): PD[] {
  if (!('list' in pd)) throw new Error('expected list');
  return pd.list;
}

/**
 * The validator requires strictly ascending names (bytewise, as Aiken compares
 * ByteArrays). Hex of equal-length-per-byte strings sorts the same way.
 */
export function sortedNames(names: string[]): string[] {
  const out = [...new Set(names.map(n => n.toLowerCase()))].sort((a, b) => {
    const n = Math.min(a.length, b.length);
    const c = a.slice(0, n) < b.slice(0, n) ? -1 : a.slice(0, n) > b.slice(0, n) ? 1 : 0;
    return c !== 0 ? c : a.length - b.length;
  });
  if (out.length !== names.length) throw new Error('duplicate RWA asset names');
  return out;
}

/** Pyth State datum: withdraw_script is the 4th field. */
export function decodePythWithdrawScript(pd: PD): string {
  return asBytes(asConstr(pd, 4).fields[3]);
}

function cslCredential(c: Credential): CslCredential {
  return c.type === 'key'
    ? CslCredential.from_keyhash(Ed25519KeyHash.from_hex(c.hash))
    : CslCredential.from_scripthash(ScriptHash.from_hex(c.hash));
}

/** Plutus Address (from a datum) -> bech32 (base or enterprise). */
export function plutusAddressToBech32(a: PlutusAddress, mainnet: boolean): string {
  const net = mainnet ? 1 : 0;
  const addr = a.stake
    ? BaseAddress.new(net, cslCredential(a.payment), cslCredential(a.stake)).to_address()
    : EnterpriseAddress.new(net, cslCredential(a.payment)).to_address();
  return addr.to_bech32(mainnet ? 'addr' : 'addr_test');
}
