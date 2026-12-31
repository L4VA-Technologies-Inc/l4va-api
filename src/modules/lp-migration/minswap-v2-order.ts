import { createHash } from 'crypto';

import { Constr, Data, credentialToAddress, getAddressDetails } from '@lucid-evolution/lucid';

/**
 * Minswap DEX V2: deposit orders into an existing pool.
 * Ported from the official SDK (https://github.com/minswap/sdk): src/types/order.ts (OrderV2.Datum),
 * src/dex-v2.ts (order value and address), src/calculate.ts (calculateDeposit),
 * src/types/constants.ts (DexV2Constant.CONFIG). Testnet values are Preprod.
 */

export type MinswapV2Network = 'mainnet' | 'testnet';

export const MINSWAP_V2_ORDER_CONFIG: Record<
  MinswapV2Network,
  { lpPolicyId: string; poolScriptHashBech32: string; orderEnterpriseAddress: string }
> = {
  testnet: {
    lpPolicyId: 'd6aae2059baee188f74917493cf7637e679cd219bdfbbf4dcbeb1d0b',
    poolScriptHashBech32: 'script166afkagfatyxv2y075rj62scypdv2mm5f0yzmnvq3ju0uqqmszv',
    orderEnterpriseAddress: 'addr_test1wrdf2f2x8pq3wwk3yv936ksmt59rz94mm66yzge8zj9pk7s0kjph3',
  },
  mainnet: {
    lpPolicyId: 'f5808c2c990d86da54bfc97d89cee6efa20cd8461616359478d96b4c',
    poolScriptHashBech32: 'script1agrmwv7exgffcdu27cn5xmnuhsh0p0ukuqpkhdgm800xksw7e2w',
    orderEnterpriseAddress: 'addr1w8p79rpkcdz8x9d6tft0x0dx5mwuzac2sa4gm8cvkw5hcnqst2ctf',
  },
};

/** SDK BATCHER_FEE_DEX_V2[DEPOSIT]. */
export const MINSWAP_V2_BATCHER_FEE = 2_000_000n;
/** SDK FIXED_DEPOSIT_ADA: returned to the receiver with the LP tokens. */
export const MINSWAP_V2_ORDER_DEPOSIT_ADA = 2_000_000n;
export const MINSWAP_V2_DEPOSIT_METADATA = 'SDK Minswap: Deposit Order';

export type MinswapAsset = { policyId: string; tokenName: string };

export function assetFromUnit(unit: string): MinswapAsset {
  if (unit === 'lovelace' || unit === '') return { policyId: '', tokenName: '' };
  return { policyId: unit.slice(0, 56), tokenName: unit.slice(56) };
}

export function assetToUnit(asset: MinswapAsset): string {
  return asset.policyId === '' ? 'lovelace' : asset.policyId + asset.tokenName;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a === b ? 0 : 1;
}

/** Pool asset order: ADA first, then by policy id, then by token name. */
export function compareAssets(a: MinswapAsset, b: MinswapAsset): number {
  return a.policyId === b.policyId ? compareStrings(a.tokenName, b.tokenName) : compareStrings(a.policyId, b.policyId);
}

/** The pair as the pool stores it (A < B). */
export function normalizePair(unitX: string, unitY: string): [MinswapAsset, MinswapAsset] {
  const x = assetFromUnit(unitX);
  const y = assetFromUnit(unitY);
  return compareAssets(x, y) <= 0 ? [x, y] : [y, x];
}

function sha3(hex: string): string {
  return createHash('sha3-256').update(Buffer.from(hex, 'hex')).digest('hex');
}

/** LP asset name = sha3(sha3(A) ++ sha3(B)) over the normalized pair. */
export function lpAssetName(a: MinswapAsset, b: MinswapAsset): string {
  const [first, second] = compareAssets(a, b) <= 0 ? [a, b] : [b, a];
  return sha3(sha3(first.policyId + first.tokenName) + sha3(second.policyId + second.tokenName));
}

export type MinswapPoolState = {
  assetA: MinswapAsset;
  assetB: MinswapAsset;
  totalLiquidity: bigint;
  reserveA: bigint;
  reserveB: bigint;
};

/** Reads the pool fields a deposit needs from a V2 pool datum (inline CBOR). */
export function decodePoolDatum(datumCbor: string): MinswapPoolState {
  const d = Data.from(datumCbor) as Constr<Data>;
  if (!(d instanceof Constr) || d.index !== 0 || d.fields.length < 6) {
    throw new Error('Invalid Minswap V2 pool datum');
  }
  const asset = (c: Data): MinswapAsset => {
    const f = (c as Constr<Data>).fields;
    return { policyId: f[0] as string, tokenName: f[1] as string };
  };
  return {
    assetA: asset(d.fields[1]),
    assetB: asset(d.fields[2]),
    totalLiquidity: d.fields[3] as bigint,
    reserveA: d.fields[4] as bigint,
    reserveB: d.fields[5] as bigint,
  };
}

/**
 * SDK calculateDeposit: the part of (amountA, amountB) the pool takes at its current ratio and
 * the LP it mints for it. The surplus of one side is not deposited (an order sent with it would
 * swap it in, which we avoid).
 */
export function calculateDeposit(p: {
  amountA: bigint;
  amountB: bigint;
  reserveA: bigint;
  reserveB: bigint;
  totalLiquidity: bigint;
}): { amountA: bigint; amountB: bigint; lpAmount: bigint } {
  const lpA = (p.amountA * p.totalLiquidity) / p.reserveA;
  const lpB = (p.amountB * p.totalLiquidity) / p.reserveB;
  if (lpA > lpB) return { amountA: (p.amountB * p.reserveA) / p.reserveB, amountB: p.amountB, lpAmount: lpB };
  if (lpA < lpB) return { amountA: p.amountA, amountB: (p.amountA * p.reserveB) / p.reserveA, lpAmount: lpA };
  return { amountA: p.amountA, amountB: p.amountB, lpAmount: lpA };
}

function credentialData(c: { type: 'Key' | 'Script'; hash: string }): Constr<Data> {
  return new Constr(c.type === 'Key' ? 0 : 1, [c.hash]);
}

/** Plutus encoding of a Shelley address (payment credential + optional inline stake credential). */
export function addressToPlutusData(address: string): Constr<Data> {
  const { paymentCredential, stakeCredential } = getAddressDetails(address);
  if (!paymentCredential) throw new Error(`Address ${address} has no payment credential`);
  return new Constr(0, [
    credentialData(paymentCredential),
    stakeCredential ? new Constr(0, [new Constr(0, [credentialData(stakeCredential)])]) : new Constr(1, []),
  ]);
}

/**
 * OrderV2.Datum for a DEPOSIT step with specific amounts. The sender cancels by signature and gets
 * both the LP and any refund; KILL_ON_FAILED makes the batcher refund instead of leaving the order
 * pending when the minimum LP cannot be met.
 */
export function encodeDepositOrderDatum(p: {
  senderAddress: string;
  lpAsset: MinswapAsset;
  amountA: bigint;
  amountB: bigint;
  minimumLp: bigint;
}): string {
  const { paymentCredential } = getAddressDetails(p.senderAddress);
  if (!paymentCredential || paymentCredential.type !== 'Key') {
    throw new Error('Deposit orders need a key-based sender address');
  }
  const noDatum = new Constr(0, []);
  const receiver = addressToPlutusData(p.senderAddress);
  return Data.to(
    new Constr(0, [
      new Constr(0, [paymentCredential.hash]), // canceller: SIGNATURE
      receiver, // refund receiver
      noDatum,
      receiver, // success receiver
      noDatum,
      new Constr(0, [p.lpAsset.policyId, p.lpAsset.tokenName]),
      // Step DEPOSIT (index 4): SPECIFIC_AMOUNT(a, b), minimum LP, KILL_ON_FAILED
      new Constr(4, [new Constr(0, [p.amountA, p.amountB]), p.minimumLp, new Constr(1, [])]),
      MINSWAP_V2_BATCHER_FEE,
      new Constr(1, []), // no expiry
    ])
  );
}

/** Order script address carrying the sender's stake credential (SDK buildOrderAddress). */
export function orderAddressFor(senderAddress: string, network: MinswapV2Network): string {
  const base = MINSWAP_V2_ORDER_CONFIG[network].orderEnterpriseAddress;
  const { stakeCredential } = getAddressDetails(senderAddress);
  if (!stakeCredential) return base;
  return credentialToAddress(
    network === 'mainnet' ? 'Mainnet' : 'Preprod',
    getAddressDetails(base).paymentCredential,
    stakeCredential
  );
}
