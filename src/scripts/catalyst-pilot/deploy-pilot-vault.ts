/**
 * Deploys the Catalyst pilot liquid vault (vault-contract/pilot/validators/liquid_vault.ak).
 *
 *   NETWORK=Preprod ADMIN_ADDRESS=... BLOCKFROST_PROJECT_ID=... [ADMIN_S_KEY=...] \
 *   npx ts-node -r tsconfig-paths/register src/scripts/catalyst-pilot/deploy-pilot-vault.ts
 *
 * Steps (each is skipped when the manifest already records it):
 *   1. Preprod only: mint mock silver ("PilotSilver") and mock USDCx ("USDCx") under an admin native policy.
 *   2. Apply the seed UTxO parameter to the validator.
 *   3. Publish the validator as a reference script (output to the admin address).
 *   4. Init: mint the state NFT + initial VT, lock the silver in the treasury with the VaultState datum.
 *
 * Optional env: PILOT_BLUEPRINT (default ../vault-contract/pilot/plutus.json), SILVER_UNITS (28),
 * INITIAL_VT (SILVER_UNITS x 1e6), FEE_BPS (100), VT_NAME ("TSLVRL").
 * ADMIN_S_KEY is prompted without echo when not set.
 */
import * as fs from 'fs';
import * as path from 'path';

import {
  Blockfrost,
  Lucid,
  applyDoubleCborEncoding,
  applySingleCborEncoding,
  fromHex,
  fromText,
  getAddressDetails,
  mintingPolicyToId,
  scriptFromNative,
  toHex,
  validatorToAddress,
  type LucidEvolution,
  type Script,
  type UTxO,
} from '@lucid-evolution/lucid';
import { apply_params_to_script } from '@lucid-evolution/uplc';

import { PILOT_NETWORKS } from '../../modules/catalyst-pilot/pilot.constants';
import {
  VaultState,
  encodeMintAction,
  encodeVaultState,
  toCborHex,
} from '../../modules/catalyst-pilot/vault/liquid-vault.codec';
import { blockfrostUrl, parseNetwork, promptSecret, requireEnv, type CardanoNetwork } from '../cardano/l4va-policy';

const VALIDATOR_TITLE = 'liquid_vault.liquid_vault.spend';
const STATE_NAME = fromText('state');
const TREASURY_LOVELACE = 5_000_000n;
const MOCK_USDCX_SUPPLY = 1_000_000n * 1_000_000n; // 1M mock USDCx

interface Manifest {
  network: CardanoNetwork;
  admin: string;
  mockPolicy?: { policyId: string; script: string };
  silverPolicy?: string;
  usdcxPolicy?: string;
  usdcxName?: string;
  seed?: { txHash: string; outputIndex: number };
  scriptHash?: string;
  scriptAddress?: string;
  refScript?: string;
  initTx?: string;
  vtName?: string;
  initialVt?: string;
  updatedAt?: string;
}

const manifestFile = (network: CardanoNetwork): string =>
  path.join(__dirname, 'deployments', `pilot-vault-${network.toLowerCase()}.json`);

function save(m: Manifest): void {
  const file = manifestFile(m.network);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ ...m, updatedAt: new Date().toISOString() }, null, 2)}\n`);
}

async function waitFor(lucid: LucidEvolution, txHash: string): Promise<void> {
  process.stdout.write(`  waiting for ${txHash} `);
  await lucid.awaitTx(txHash, 5_000);
  process.stdout.write('confirmed\n');
}

function loadValidator(seed: { txHash: string; outputIndex: number }): Script {
  const file = process.env.PILOT_BLUEPRINT ?? path.resolve(process.cwd(), '../vault-contract/pilot/plutus.json');
  const blueprint = JSON.parse(fs.readFileSync(file, 'utf8'));
  const v = blueprint.validators.find((x: { title: string }) => x.title === VALIDATOR_TITLE);
  if (!v) throw new Error(`${VALIDATOR_TITLE} not found in ${file} (run aiken build)`);
  // OutputReference { transaction_id, output_index } = Constr 0 [bytes, int]
  const param = toCborHex({
    list: [{ constructor: 0, fields: [{ bytes: seed.txHash }, { int: BigInt(seed.outputIndex) }] }],
  });
  const applied = apply_params_to_script(fromHex(param), fromHex(applySingleCborEncoding(v.compiledCode)));
  return { type: 'PlutusV3', script: applyDoubleCborEncoding(toHex(applied)) };
}

async function main(): Promise<void> {
  const network = parseNetwork(requireEnv('NETWORK'));
  const admin = requireEnv('ADMIN_ADDRESS');
  const adminSKey = process.env.ADMIN_S_KEY?.trim() || (await promptSecret('ADMIN_S_KEY: '));
  const silverUnits = BigInt(process.env.SILVER_UNITS ?? '28');
  const initialVt = BigInt(process.env.INITIAL_VT ?? (silverUnits * 1_000_000n).toString());
  const feeBps = BigInt(process.env.FEE_BPS ?? '100');
  const vtName = fromText(process.env.VT_NAME ?? 'TSLVRL');
  const assets = PILOT_NETWORKS[network === 'Mainnet' ? 'mainnet' : 'preprod'];

  const lucid = await Lucid(new Blockfrost(blockfrostUrl(network), requireEnv('BLOCKFROST_PROJECT_ID')), network);
  const adminKeyHash = getAddressDetails(admin).paymentCredential!.hash;
  lucid.selectWallet.fromPrivateKey(adminSKey);
  const keyHash = getAddressDetails(await lucid.wallet().address()).paymentCredential!.hash;
  if (keyHash !== adminKeyHash) throw new Error('ADMIN_S_KEY does not match ADMIN_ADDRESS');
  // Spend from the (base) admin address, sign with the key.
  const useAdmin = async (exclude?: string): Promise<void> => {
    const utxos = (await lucid.utxosAt(admin)).filter(u => `${u.txHash}#${u.outputIndex}` !== exclude);
    lucid.selectWallet.fromAddress(admin, utxos);
  };
  const sign = async (tx: {
    sign: { withPrivateKey: (k: string) => { complete: () => Promise<{ submit: () => Promise<string> }> } };
  }): Promise<string> => (await tx.sign.withPrivateKey(adminSKey).complete()).submit();

  const file = manifestFile(network);
  const m: Manifest = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { network, admin };
  console.log(`Network ${network}, admin ${admin}`);

  // 1. Mock silver + mock USDCx (preprod only), under two DIFFERENT admin native
  //    policies: the validator counts every unit of silver_policy as silver.
  if (network !== 'Mainnet' && !m.mockPolicy) {
    const silverPolicy = scriptFromNative({ type: 'all', scripts: [{ type: 'sig', keyHash: adminKeyHash }] });
    const usdcxPolicy = scriptFromNative({ type: 'any', scripts: [{ type: 'sig', keyHash: adminKeyHash }] });
    const silverId = mintingPolicyToId(silverPolicy);
    const usdcxId = mintingPolicyToId(usdcxPolicy);
    if (silverId === usdcxId) throw new Error('mock policies must differ');
    await useAdmin();
    const tx = await lucid
      .newTx()
      .mintAssets({ [silverId + fromText('PilotSilver')]: silverUnits })
      .attach.MintingPolicy(silverPolicy)
      .mintAssets({ [usdcxId + fromText('USDCx')]: MOCK_USDCX_SUPPLY })
      .attach.MintingPolicy(usdcxPolicy)
      .addSigner(admin)
      .complete();
    const hash = await sign(tx);
    Object.assign(m, {
      mockPolicy: { policyId: silverId, script: silverPolicy.script },
      silverPolicy: silverId,
      usdcxPolicy: usdcxId,
      usdcxName: fromText('USDCx'),
    });
    save(m);
    console.log(`1. mock silver ${silverId}, mock USDCx ${usdcxId}`);
    await waitFor(lucid, hash);
  }
  if (network === 'Mainnet') {
    m.silverPolicy ??= requireEnv('SILVER_POLICY');
    m.usdcxPolicy ??= assets.usdcxPolicy;
    m.usdcxName ??= assets.usdcxAssetName;
  }

  // 2. Seed + parameterised validator
  if (!m.seed) {
    const utxos = await lucid.utxosAt(admin);
    const seed = utxos.find(u => Object.keys(u.assets).length === 1 && u.assets.lovelace >= 5_000_000n && !u.scriptRef);
    if (!seed) throw new Error('No pure-ADA UTxO >= 5 ADA at admin for the seed');
    m.seed = { txHash: seed.txHash, outputIndex: seed.outputIndex };
  }
  const validator = loadValidator(m.seed);
  m.scriptHash = mintingPolicyToId(validator);
  m.scriptAddress = validatorToAddress(network, validator);
  m.vtName = vtName;
  m.initialVt = initialVt.toString();
  save(m);
  console.log(`2. script hash ${m.scriptHash}\n   address ${m.scriptAddress}`);

  // 3. Reference script (not spending the seed)
  if (!m.refScript) {
    await useAdmin(`${m.seed.txHash}#${m.seed.outputIndex}`);
    const tx = await lucid.newTx().pay.ToAddressWithData(admin, undefined, {}, validator).complete();
    const hash = await sign(tx);
    m.refScript = `${hash}#0`;
    save(m);
    console.log(`3. reference script ${m.refScript}`);
    await waitFor(lucid, hash);
  }

  // 4. Init
  if (!m.initTx) {
    const utxos = await lucid.utxosAt(admin);
    const seed = utxos.find(u => u.txHash === m.seed!.txHash && u.outputIndex === m.seed!.outputIndex);
    if (!seed) throw new Error('Seed UTxO already spent: delete seed/scriptHash/refScript from the manifest and rerun');
    const [ref] = await lucid.utxosByOutRef([
      { txHash: m.refScript.split('#')[0], outputIndex: Number(m.refScript.split('#')[1]) },
    ]);
    const silverUnit = m.silverPolicy! + (process.env.SILVER_ASSET_NAME ?? fromText('PilotSilver'));
    const feeAddr = getAddressDetails(admin);

    const state: VaultState = {
      admin: adminKeyHash,
      vtName,
      vtSupply: initialVt,
      silverPolicy: m.silverPolicy!,
      ozNum: 1n,
      ozDen: 1n,
      usdcxPolicy: m.usdcxPolicy!,
      usdcxName: m.usdcxName!,
      xagFeed: 345n,
      rules: { pythId: assets.pythStatePolicy, maxAgeMs: 45_000n, maxValidityMs: 300_000n, rejectClosedMarket: true },
      feeBps,
      feeAddress: {
        payment: { type: 'key', hash: feeAddr.paymentCredential!.hash },
        stake: feeAddr.stakeCredential ? { type: 'key', hash: feeAddr.stakeCredential.hash } : undefined,
      },
      pausedUntil: 0n,
    };

    await useAdmin();
    const tx = await lucid
      .newTx()
      .collectFrom([seed])
      .readFrom([ref as UTxO])
      .mintAssets(
        { [m.scriptHash + STATE_NAME]: 1n, [m.scriptHash + vtName]: initialVt },
        toCborHex(encodeMintAction({ type: 'Init', initialVt }))
      )
      .pay.ToContract(
        m.scriptAddress,
        { kind: 'inline', value: toCborHex(encodeVaultState(state)) },
        { lovelace: TREASURY_LOVELACE, [m.scriptHash + STATE_NAME]: 1n, [silverUnit]: silverUnits }
      )
      .pay.ToAddress(admin, { [m.scriptHash + vtName]: initialVt })
      .complete();
    const hash = await sign(tx);
    m.initTx = hash;
    save(m);
    console.log(`4. init ${hash}`);
    await waitFor(lucid, hash);
  }

  const feeAddressBech32 = admin;
  console.log('\nAPI env:');
  console.log(`CATALYST_VAULT_SCRIPT_HASH=${m.scriptHash}`);
  console.log(`CATALYST_VAULT_REF_SCRIPT=${m.refScript}`);
  console.log(`CATALYST_VAULT_FEE_ADDRESS=${feeAddressBech32}`);
  console.log(`CATALYST_FOOTPRINT_SCRIPT_HASHES=${m.scriptHash}`);
  console.log(`CATALYST_FOOTPRINT_ADDRESSES=${m.scriptAddress}`);
  if (m.mockPolicy) console.log(`CATALYST_USDCX_POLICY=${m.usdcxPolicy}\nCATALYST_USDCX_NAME=${m.usdcxName}`);
  console.log(`Manifest: ${file}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
