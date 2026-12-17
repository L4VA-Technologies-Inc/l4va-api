import { describe, expect, it } from '@jest/globals';

import { Footprint, KoiosAsset, KoiosIo, KoiosTxInfo, isScriptAddress, toPilotTx } from './koios-mapping';

const fp: Footprint = {
  scriptHashes: new Set(['our_script']),
  pythStatePolicy: 'pyth_policy',
  usdcxPolicy: 'usdcx_policy',
  usdcxAssetName: '5553444378',
};

const user = (stake: string | null, assets: KoiosAsset[] = []): KoiosIo => ({
  payment_addr: { bech32: 'addr1qxyz', cred: `cred_${stake}` },
  stake_addr: stake,
  asset_list: assets,
});

const script = (assets: KoiosAsset[] = []): KoiosIo => ({
  payment_addr: { bech32: 'addr1wscript', cred: 'script_cred' },
  stake_addr: null,
  asset_list: assets,
});

const base: KoiosTxInfo = {
  tx_hash: 'h',
  tx_timestamp: 1_800_000_000,
  epoch_no: 682,
  fee: '612345',
  inputs: [user('stake1user', [{ policy_id: 'usdcx_policy', asset_name: '5553444378', quantity: '100000000' }])],
  outputs: [script([{ policy_id: 'usdcx_policy', asset_name: '5553444378', quantity: '100000000' }])],
  reference_inputs: [script([{ policy_id: 'pyth_policy', asset_name: '507974682053746174', quantity: '1' }])],
  withdrawals: [{ amount: '0', stake_addr: 'stake1pyth' }],
  plutus_contracts: [{ script_hash: 'our_script', address: 'addr1wour' }],
  assets_minted: [],
};

describe('koios mapping', () => {
  it('detects script addresses by header', () => {
    expect(isScriptAddress('addr1wxvzpv0rwyl9jzk')).toBe(true);
    expect(isScriptAddress('addr1q9knf0yfw4kg9h2')).toBe(false);
    expect(isScriptAddress('addr_test1wqq')).toBe(true);
  });

  it('maps a full pilot buy', () => {
    expect(toPilotTx(base, fp)).toEqual({
      txHash: 'h',
      blockTime: 1_800_000_000,
      epochNo: 682,
      feeLovelace: 612345,
      payers: ['stake1user'],
      runsDeclaredScript: true,
      scriptHashes: ['our_script'],
      consumesPyth: true,
      movesUsdcx: true,
    });
  });

  it('ignores script inputs as payers and falls back to payment cred', () => {
    const t = toPilotTx({ ...base, inputs: [script(), user(null)] }, fp);
    expect(t.payers).toEqual(['cred_null']);
  });

  it('no Pyth without the state reference input', () => {
    expect(toPilotTx({ ...base, reference_inputs: [] }, fp).consumesPyth).toBe(false);
  });

  it('declared policy via mint counts as declared script', () => {
    const t = toPilotTx(
      { ...base, plutus_contracts: [], assets_minted: [{ policy_id: 'our_script', asset_name: '', quantity: '1' }] },
      fp
    );
    expect(t.runsDeclaredScript).toBe(true);
  });
});
