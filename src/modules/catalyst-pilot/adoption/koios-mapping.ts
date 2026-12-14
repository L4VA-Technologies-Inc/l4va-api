import { PilotTx } from './adoption.calc';

/** Subset of Koios /tx_info fields we rely on. */
export interface KoiosAsset {
  policy_id: string;
  asset_name: string | null;
  quantity: string;
}

export interface KoiosIo {
  payment_addr: { bech32: string; cred: string };
  stake_addr: string | null;
  asset_list?: KoiosAsset[];
}

export interface KoiosTxInfo {
  tx_hash: string;
  /** Unix seconds. */
  tx_timestamp: number;
  epoch_no: number;
  fee: string;
  inputs: KoiosIo[];
  outputs: KoiosIo[];
  reference_inputs?: KoiosIo[] | null;
  withdrawals?: { amount: string; stake_addr: string }[] | null;
  plutus_contracts?: { script_hash: string | null; address: string | null }[] | null;
  assets_minted?: KoiosAsset[] | null;
}

export interface Footprint {
  /** Our newly declared script hashes (validators and minting policies). */
  scriptHashes: Set<string>;
  pythStatePolicy: string;
  usdcxPolicy: string;
  usdcxAssetName: string;
}

/** Bech32 address header after the "1": z, x, w = script payment credential. */
export function isScriptAddress(bech32: string): boolean {
  const sep = bech32.lastIndexOf('1');
  const header = bech32.charAt(sep + 1);
  return header === 'z' || header === 'x' || header === 'w';
}

function hasAsset(io: KoiosIo[] | null | undefined, policy: string, name?: string): boolean {
  return (io ?? []).some(x =>
    (x.asset_list ?? []).some(a => a.policy_id === policy && (name === undefined || a.asset_name === name))
  );
}

/**
 * Maps a Koios tx to the calculator's view.
 * Payers: owners of non-script inputs, by stake key (payment credential when none) — AG §4.1, §5.3.
 */
export function toPilotTx(tx: KoiosTxInfo, fp: Footprint): PilotTx {
  const payers = tx.inputs
    .filter(i => !isScriptAddress(i.payment_addr.bech32))
    .map(i => i.stake_addr ?? i.payment_addr.cred);

  const ran = new Set<string>();
  for (const c of tx.plutus_contracts ?? [])
    if (c.script_hash && fp.scriptHashes.has(c.script_hash)) ran.add(c.script_hash);
  for (const a of tx.assets_minted ?? []) if (fp.scriptHashes.has(a.policy_id)) ran.add(a.policy_id);
  const runsDeclaredScript = ran.size > 0;

  const consumesPyth =
    hasAsset(tx.reference_inputs, fp.pythStatePolicy) && (tx.withdrawals ?? []).some(w => w.amount === '0');

  const movesUsdcx =
    hasAsset(tx.inputs, fp.usdcxPolicy, fp.usdcxAssetName) || hasAsset(tx.outputs, fp.usdcxPolicy, fp.usdcxAssetName);

  return {
    txHash: tx.tx_hash,
    blockTime: tx.tx_timestamp,
    epochNo: tx.epoch_no,
    feeLovelace: Number(tx.fee),
    payers,
    runsDeclaredScript,
    scriptHashes: [...ran],
    consumesPyth,
    movesUsdcx,
  };
}
