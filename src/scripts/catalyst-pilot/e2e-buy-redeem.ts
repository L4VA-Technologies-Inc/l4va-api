/**
 * Preprod e2e for the pilot liquid vault: view -> buy -> redeem, through PilotVaultService
 * (same code path as the API), signed with ADMIN_S_KEY from .env.
 *
 *   npx ts-node -r tsconfig-paths/register src/scripts/catalyst-pilot/e2e-buy-redeem.ts
 *
 * Env: ADMIN_S_KEY, ADMIN_ADDRESS, PYTH_PRO_ACCESS_TOKEN, BLOCKFROST_API_KEY.
 * Optional: BUY_UNITS (USDCx base units, default 10 USDCx), MANIFEST, BUY_ONLY=1,
 * USER_ADDRESS + USER_S_KEY (trade from another wallet than the admin).
 */
import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';

import {
  FixedTransaction,
  PrivateKey,
  TransactionWitnessSet,
  Vkeywitnesses,
  make_vkey_witness,
} from '@emurgo/cardano-serialization-lib-nodejs';
import { ConfigService } from '@nestjs/config';

import { PilotConfigService } from '@/modules/catalyst-pilot/pilot-config.service';
import { PythPriceService } from '@/modules/catalyst-pilot/pyth/pyth-price.service';
import type { PilotVaultRef } from '@/modules/catalyst-pilot/registry/pilot-vault.ref';
import { PilotVaultService } from '@/modules/catalyst-pilot/vault/pilot-vault.service';
import { rwaAsset } from '@/modules/catalyst-pilot/vault/vault-templates';

const manifestPath = process.env.MANIFEST ?? path.resolve(__dirname, 'deployments/pilot-vault-preprod.json');
const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

const overrides: Record<string, string> = {
  CARDANO_NETWORK: 'preprod',
  CATALYST_VAULT_SCRIPT_HASH: m.scriptHash,
  CATALYST_VAULT_REF_SCRIPT: m.refScript,
  CATALYST_USDCX_POLICY: m.usdcxPolicy,
  CATALYST_USDCX_NAME: m.usdcxName,
  KOIOS_API_URL: 'https://preprod.koios.rest/api/v1',
};
const config = {
  get: <T = string>(k: string): T | undefined => (overrides[k] ?? process.env[k]) as T | undefined,
} as unknown as ConfigService;

const cfg = new PilotConfigService(config);
const vault = new PilotVaultService(cfg, new PythPriceService(cfg));
// No DB here: the vault comes straight from the deploy manifest.
const ref: PilotVaultRef = {
  id: 'manifest',
  slug: process.env.VAULT_SLUG ?? 'e2e',
  name: 'e2e',
  assetId: m.rwaAsset ?? process.env.RWA_ASSET ?? 'silver',
  asset: rwaAsset(m.rwaAsset ?? process.env.RWA_ASSET ?? 'silver'),
  template: 'SINGLE_RWA_V5',
  strategy: 'rotation',
  scriptHash: m.scriptHash,
  scriptAddress: m.scriptAddress,
  refScript: m.refScript,
  status: 'active',
};

const user = process.env.USER_ADDRESS ?? process.env.ADMIN_ADDRESS!;
const skey = parseKey(process.env.USER_S_KEY ?? process.env.ADMIN_S_KEY!);
const bf = process.env.BLOCKFROST_API_KEY!;

function parseKey(k: string): PrivateKey {
  k = k.trim();
  if (k.startsWith('ed25519e_sk') || k.startsWith('ed25519_sk')) return PrivateKey.from_bech32(k);
  const hex = k.startsWith('5820') ? k.slice(4) : k;
  return hex.length === 128
    ? PrivateKey.from_extended_bytes(Buffer.from(hex, 'hex'))
    : PrivateKey.from_normal_bytes(Buffer.from(hex, 'hex'));
}

function witness(txCbor: string): string {
  const tx = FixedTransaction.from_hex(txCbor);
  const vks = Vkeywitnesses.new();
  vks.add(make_vkey_witness(tx.transaction_hash(), skey));
  const ws = TransactionWitnessSet.new();
  ws.set_vkeys(vks);
  return ws.to_hex();
}

async function waitTx(hash: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const r = await fetch(`https://cardano-preprod.blockfrost.io/api/v0/txs/${hash}`, { headers: { project_id: bf } });
    if (r.ok) {
      await new Promise(res => setTimeout(res, 8000)); // indexers lag a few seconds
      return;
    }
    await new Promise(res => setTimeout(res, 5000));
  }
  throw new Error(`tx ${hash} not confirmed in 5 min`);
}

const show = (label: string, v: Awaited<ReturnType<PilotVaultService['view']>>): void =>
  console.log(
    `${label}: supply=${v.state.vtSupply} usdcx=${v.usdcxHeld} rwa=${v.rwaUnits} price=${v.priceUsd} nav=$${v.navUsd.toFixed(4)} session=${v.marketSession}`
  );

async function main(): Promise<void> {
  const v0 = await vault.view(ref);
  show('before', v0);

  if (process.env.REDEEM_ONLY) {
    const vtIn = BigInt(process.env.REDEEM_ONLY);
    const red = await vault.buildRedeem(ref, user, vtIn);
    console.log('redeem quote', red.quote, 'priceTs', red.priceTimestampMs, 'now', Date.now());
    const { txHash } = await vault.submit(ref, red.txCbor, witness(red.txCbor));
    console.log('redeem tx', txHash);
    await waitTx(txHash);
    const v = await vault.view(ref);
    show('after redeem', v);
    console.log(
      `check redeem: burned ${BigInt(v0.state.vtSupply) - BigInt(v.state.vtSupply)} (asked ${vtIn}), treasury -${BigInt(v0.usdcxHeld) - BigInt(v.usdcxHeld)} (gross ${red.quote.gross})`
    );
    return;
  }

  const buyUnits = BigInt(process.env.BUY_UNITS ?? '10000000');
  const buy = await vault.buildBuy(ref, user, buyUnits);
  console.log('buy quote', buy.quote);
  const { txHash: buyHash } = await vault.submit(ref, buy.txCbor, witness(buy.txCbor));
  console.log('buy tx', buyHash);
  await waitTx(buyHash);

  const v1 = await vault.view(ref);
  show('after buy', v1);
  const vtGot = BigInt(v1.state.vtSupply) - BigInt(v0.state.vtSupply);
  const usdcxIn = BigInt(v1.usdcxHeld) - BigInt(v0.usdcxHeld);
  console.log(`check buy: minted ${vtGot} (quote ${buy.quote.vtOut}), treasury +${usdcxIn} (deposit ${buyUnits})`);

  if (process.env.BUY_ONLY) return;

  const vtIn = vtGot / 2n;
  const red = await vault.buildRedeem(ref, user, vtIn);
  console.log('redeem quote', red.quote);
  const { txHash: redHash } = await vault.submit(ref, red.txCbor, witness(red.txCbor));
  console.log('redeem tx', redHash);
  await waitTx(redHash);

  const v2 = await vault.view(ref);
  show('after redeem', v2);
  const out = BigInt(v1.usdcxHeld) - BigInt(v2.usdcxHeld);
  console.log(
    `check redeem: burned ${BigInt(v1.state.vtSupply) - BigInt(v2.state.vtSupply)} (asked ${vtIn}), treasury -${out} (gross ${red.quote.gross})`
  );
}

main().catch(e => {
  console.error('E2E FAILED:', e?.response?.message ?? e?.message ?? e);
  process.exit(1);
});
