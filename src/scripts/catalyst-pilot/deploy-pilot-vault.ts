/**
 * Deploys a Catalyst pilot vault: liquid_vault.ak (one RWA token + USDCx) or, with RWA_ASSET=ada,
 * ada_vault.ak (ADA + USDCx). The asset's registry preset picks the template / validator.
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
 * Factory: RWA_ASSET picks a registry preset (vault-templates.ts: silver, gold); it sets the Pyth feed,
 * unit conversion and closed-market rule. RWA_ASSET_NAMES (hex, comma separated, 1..8) are the exact asset
 * names the vault may hold (preprod default: the mock token; mainnet: required, must be in the registry).
 * Mainnet is blocked until the asset's due diligence is recorded in the registry.
 *
 * RWA_ASSET=ada: the treasury starts with ADA_UNITS ADA (default 50) and the datum describes ADA
 * (policy "", name "", 1/1e6). Preprod uses the admin's mock USDCx policy (same "any sig admin" script
 * as the token vaults, so the same policy id); nothing is minted at deploy. COUNTERPARTY_ADA (default
 * 200) is what the rebalance test counterparty receives with its mock USDCx.
 *
 * Optional env: PILOT_BLUEPRINT (default ../vault-contract/pilot/plutus.json), SILVER_UNITS (28),
 * INITIAL_VT (SILVER_UNITS x 1e6), FEE_BPS (100), VT_NAME ("TSLVRL"), MANIFEST_NAME
 * (default pilot-vault-<network>; use a new name for a new contract version, e.g. pilot-vault-preprod-v4),
 * OZ_NUM / OZ_DEN (ounces per silver unit, 1/1), FEE_ADDRESS (default ADMIN_ADDRESS),
 * INITIAL_VT_TO (who receives the initial VT, default ADMIN_ADDRESS), MAX_PRICE_AGE_MS (55000; contract cap
 * 60000: a longer window lets a tx wait for a block instead of expiring in the mempool).
 * v4 rebalance limits: RB_MAX_TRADE_BPS (2500), RB_MAX_SLIPPAGE_BPS (100), RB_MIN_GAP_HOURS (24),
 * RB_MIN_RESERVE_BPS (1000). They can only be tightened after Init.
 * Preprod only: COUNTERPARTY_ADDRESS (+ COUNTERPARTY_SILVER, 10; COUNTERPARTY_USDCX, 10000) funds the
 * rebalance test counterparty with mock silver, mock USDCx and 20 ADA.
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
import {
  ADA_VAULT_MIN_LOVELACE,
  LOVELACE_PER_ADA,
  VAULT_TEMPLATES,
  assertDeployable,
  rwaAsset,
} from '../../modules/catalyst-pilot/vault/vault-templates';
import { blockfrostUrl, parseNetwork, promptSecret, requireEnv, type CardanoNetwork } from '../cardano/l4va-policy';

const STATE_NAME = fromText('state');
const TREASURY_LOVELACE = 5_000_000n;
const MOCK_USDCX_SUPPLY = 1_000_000n * 1_000_000n; // 1M mock USDCx

interface Manifest {
  network: CardanoNetwork;
  admin: string;
  mockPolicy?: { policyId: string; script: string };
  /** Preprod ADA vaults: native script of the admin's mock USDCx (to fund the counterparty). */
  mockUsdcxScript?: string;
  rwaPolicy?: string;
  rwaAsset?: string;
  usdcxPolicy?: string;
  usdcxName?: string;
  seed?: { txHash: string; outputIndex: number };
  scriptHash?: string;
  scriptAddress?: string;
  refScript?: string;
  initTx?: string;
  vtName?: string;
  initialVt?: string;
  counterpartyTx?: string;
  updatedAt?: string;
}

const manifestFile = (network: CardanoNetwork): string =>
  path.join(__dirname, 'deployments', `${process.env.MANIFEST_NAME ?? `pilot-vault-${network.toLowerCase()}`}.json`);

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

function loadValidator(seed: { txHash: string; outputIndex: number }, title: string): Script {
  const file = process.env.PILOT_BLUEPRINT ?? path.resolve(process.cwd(), '../vault-contract/pilot/plutus.json');
  const blueprint = JSON.parse(fs.readFileSync(file, 'utf8'));
  const v = blueprint.validators.find((x: { title: string }) => x.title === title);
  if (!v) throw new Error(`${title} not found in ${file} (run aiken build)`);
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
  const assets = PILOT_NETWORKS[network === 'Mainnet' ? 'mainnet' : 'preprod'];
  const preset = rwaAsset(process.env.RWA_ASSET ?? 'silver');
  const template = preset.template;
  const isAda = VAULT_TEMPLATES[template].holdsAda;
  // Token vault: whole RWA units. ADA vault: lovelace (ADA_UNITS ADA).
  const rwaUnits = isAda
    ? BigInt(process.env.ADA_UNITS ?? '50') * LOVELACE_PER_ADA
    : BigInt(process.env.SILVER_UNITS ?? '28');
  if (isAda && rwaUnits < ADA_VAULT_MIN_LOVELACE) throw new Error('ADA_UNITS below the 5 ADA treasury floor');
  const initialVt = BigInt(process.env.INITIAL_VT ?? (isAda ? rwaUnits : rwaUnits * 1_000_000n).toString());
  const feeBps = BigInt(process.env.FEE_BPS ?? '100');
  const vtName = fromText(process.env.VT_NAME ?? (isAda ? 'TADARR' : 'TSLVRL'));
  const mockName = fromText(process.env.MOCK_RWA_NAME ?? 'PilotSilver');
  const rwaNames = isAda
    ? ['']
    : (process.env.RWA_ASSET_NAMES ?? (network === 'Mainnet' ? '' : mockName))
        .split(',')
        .map(n => n.trim().toLowerCase())
        .filter(Boolean);
  assertDeployable(preset, {
    network: network === 'Mainnet' ? 'mainnet' : 'preprod',
    template,
    feeBps,
    assetNames: rwaNames,
  });
  console.log(
    `Vault asset ${preset.label}, template ${template}, feed ${preset.feedId}, names ${isAda ? '(ADA)' : rwaNames.join(',')}`
  );

  const lucid = await Lucid(new Blockfrost(blockfrostUrl(network), requireEnv('BLOCKFROST_PROJECT_ID')), network);
  const adminKeyHash = getAddressDetails(admin).paymentCredential!.hash;
  lucid.selectWallet.fromPrivateKey(adminSKey);
  const keyHash = getAddressDetails(await lucid.wallet().address()).paymentCredential!.hash;
  if (keyHash !== adminKeyHash) throw new Error('ADMIN_S_KEY does not match ADMIN_ADDRESS');
  // Spend from the (base) admin address, sign with the key. Never spend reference scripts: they are
  // the live validators of other vaults, and spending one breaks every buy, redeem and rebalance there.
  const useAdmin = async (exclude?: string, adaOnly = false): Promise<void> => {
    const utxos = (await lucid.utxosAt(admin)).filter(
      u =>
        !u.scriptRef && `${u.txHash}#${u.outputIndex}` !== exclude && (!adaOnly || Object.keys(u.assets).length === 1)
    );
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
  if (network !== 'Mainnet' && isAda && !m.usdcxPolicy) {
    // Same script as below: the admin's existing mock USDCx policy, nothing to mint.
    const usdcxPolicy = scriptFromNative({ type: 'any', scripts: [{ type: 'sig', keyHash: adminKeyHash }] });
    Object.assign(m, {
      rwaPolicy: '',
      usdcxPolicy: mintingPolicyToId(usdcxPolicy),
      usdcxName: fromText('USDCx'),
      mockUsdcxScript: usdcxPolicy.script,
    });
    save(m);
    console.log(`1. ADA vault: mock USDCx ${m.usdcxPolicy} (admin policy, no mint)`);
  }
  if (network !== 'Mainnet' && !isAda && !m.mockPolicy) {
    const rwaPolicy = scriptFromNative({ type: 'all', scripts: [{ type: 'sig', keyHash: adminKeyHash }] });
    const usdcxPolicy = scriptFromNative({ type: 'any', scripts: [{ type: 'sig', keyHash: adminKeyHash }] });
    const silverId = mintingPolicyToId(rwaPolicy);
    const usdcxId = mintingPolicyToId(usdcxPolicy);
    if (silverId === usdcxId) throw new Error('mock policies must differ');
    await useAdmin();
    const tx = await lucid
      .newTx()
      .mintAssets({ [silverId + mockName]: rwaUnits })
      .attach.MintingPolicy(rwaPolicy)
      .mintAssets({ [usdcxId + fromText('USDCx')]: MOCK_USDCX_SUPPLY })
      .attach.MintingPolicy(usdcxPolicy)
      .addSigner(admin)
      .complete();
    const hash = await sign(tx);
    Object.assign(m, {
      mockPolicy: { policyId: silverId, script: rwaPolicy.script },
      rwaPolicy: silverId,
      usdcxPolicy: usdcxId,
      usdcxName: fromText('USDCx'),
    });
    save(m);
    console.log(`1. mock silver ${silverId}, mock USDCx ${usdcxId}`);
    await waitFor(lucid, hash);
  }
  if (network === 'Mainnet') {
    m.rwaPolicy ??= preset.mainnet!.policyId;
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
  const validator = loadValidator(m.seed, VAULT_TEMPLATES[template].validator);
  m.scriptHash = mintingPolicyToId(validator);
  m.scriptAddress = validatorToAddress(network, validator);
  m.vtName = vtName;
  m.rwaAsset = preset.id;
  m.initialVt = initialVt.toString();
  save(m);
  console.log(`2. script hash ${m.scriptHash}\n   address ${m.scriptAddress}`);

  // 3. Reference script (not spending the seed)
  if (!m.refScript) {
    // ADA-only inputs: the reference script alone is close to the 16 KB tx limit.
    await useAdmin(`${m.seed.txHash}#${m.seed.outputIndex}`, true);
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
    const rwaUnit = m.rwaPolicy! + rwaNames[0];
    // ADA vault: the asset is the treasury's lovelace itself.
    const treasuryValue: Record<string, bigint> = isAda
      ? { lovelace: rwaUnits, [m.scriptHash + STATE_NAME]: 1n }
      : { lovelace: TREASURY_LOVELACE, [m.scriptHash + STATE_NAME]: 1n, [rwaUnit]: rwaUnits };
    const feeAddr = getAddressDetails(process.env.FEE_ADDRESS ?? admin);
    if (feeAddr.paymentCredential?.type !== 'Key') throw new Error('FEE_ADDRESS must be a key address');
    // ADA: fixed by the validator (1/1e6); env overrides only apply to token vaults.
    const unitNum = isAda ? preset.unitNum : BigInt(process.env.OZ_NUM ?? preset.unitNum.toString());
    const unitDen = isAda ? preset.unitDen : BigInt(process.env.OZ_DEN ?? preset.unitDen.toString());
    const rebalance = {
      maxTradeBps: BigInt(process.env.RB_MAX_TRADE_BPS ?? '2500'),
      maxSlippageBps: BigInt(process.env.RB_MAX_SLIPPAGE_BPS ?? '100'),
      minGapMs: BigInt(process.env.RB_MIN_GAP_HOURS ?? '24') * 3_600_000n,
      minReserveBps: BigInt(process.env.RB_MIN_RESERVE_BPS ?? '1000'),
    };
    // Same bounds as liquid_vault.ak valid_rebalance_rules: fail here, not on chain.
    if (
      rebalance.maxTradeBps <= 0n ||
      rebalance.maxTradeBps > 5000n ||
      rebalance.maxSlippageBps < 0n ||
      rebalance.maxSlippageBps > 500n ||
      rebalance.minGapMs < 3_600_000n ||
      rebalance.minReserveBps < 0n ||
      rebalance.minReserveBps > 10_000n
    ) {
      throw new Error('rebalance limits outside the contract bounds (trade <= 50%, slippage <= 5%, gap >= 1 h)');
    }

    const state: VaultState = {
      admin: adminKeyHash,
      vtName,
      vtSupply: initialVt,
      rwaPolicy: m.rwaPolicy!,
      rwaNames,
      unitNum,
      unitDen,
      usdcxPolicy: m.usdcxPolicy!,
      usdcxName: m.usdcxName!,
      priceFeed: BigInt(preset.feedId),
      rules: {
        pythId: assets.pythStatePolicy,
        maxAgeMs: BigInt(process.env.MAX_PRICE_AGE_MS ?? '55000'),
        maxValidityMs: 300_000n,
        rejectClosedMarket: preset.rejectClosedMarket,
      },
      feeBps,
      feeAddress: {
        payment: { type: 'key', hash: feeAddr.paymentCredential!.hash },
        stake: feeAddr.stakeCredential ? { type: 'key', hash: feeAddr.stakeCredential.hash } : undefined,
      },
      pausedUntil: 0n,
      rebalance,
      lastRebalanceMs: 0n,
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
      .pay.ToContract(m.scriptAddress, { kind: 'inline', value: toCborHex(encodeVaultState(state)) }, treasuryValue)
      .pay.ToAddress(process.env.INITIAL_VT_TO ?? admin, { [m.scriptHash + vtName]: initialVt })
      .complete();
    const hash = await sign(tx);
    m.initTx = hash;
    save(m);
    console.log(`4. init ${hash}`);
    await waitFor(lucid, hash);
  }

  // 5. Preprod: fund the rebalance counterparty with mock silver + mock USDCx.
  const counterparty = process.env.COUNTERPARTY_ADDRESS;
  if (network !== 'Mainnet' && counterparty && !m.counterpartyTx && m.mockPolicy) {
    const units = BigInt(process.env.COUNTERPARTY_SILVER ?? '10');
    const usdcx = BigInt(process.env.COUNTERPARTY_USDCX ?? '10000') * 1_000_000n;
    const silverUnit = m.rwaPolicy! + rwaNames[0];
    await useAdmin();
    const tx = await lucid
      .newTx()
      .mintAssets({ [silverUnit]: units })
      .attach.MintingPolicy({ type: 'Native', script: m.mockPolicy.script })
      .pay.ToAddress(counterparty, {
        lovelace: 20_000_000n,
        [silverUnit]: units,
        [m.usdcxPolicy! + m.usdcxName!]: usdcx,
      })
      .addSigner(admin)
      .complete();
    const hash = await sign(tx);
    m.counterpartyTx = hash;
    save(m);
    console.log(`5. counterparty funded ${hash}`);
    await waitFor(lucid, hash);
  }

  // 5b. Preprod ADA vault: fund the rebalance counterparty with mock USDCx and ADA.
  if (network !== 'Mainnet' && counterparty && !m.counterpartyTx && isAda && m.mockUsdcxScript) {
    const usdcx = BigInt(process.env.COUNTERPARTY_USDCX ?? '10000') * 1_000_000n;
    const ada = BigInt(process.env.COUNTERPARTY_ADA ?? '200') * LOVELACE_PER_ADA;
    const usdcxUnit = m.usdcxPolicy! + m.usdcxName!;
    await useAdmin();
    const tx = await lucid
      .newTx()
      .mintAssets({ [usdcxUnit]: usdcx })
      .attach.MintingPolicy({ type: 'Native', script: m.mockUsdcxScript })
      .pay.ToAddress(counterparty, { lovelace: ada, [usdcxUnit]: usdcx })
      .addSigner(admin)
      .complete();
    const hash = await sign(tx);
    m.counterpartyTx = hash;
    save(m);
    console.log(`5. counterparty funded ${hash}`);
    await waitFor(lucid, hash);
  }

  // Factory: register the instance (admin API checks the datum against the asset registry).
  const register = {
    slug: process.env.VAULT_SLUG ?? `${preset.id}-${m.scriptHash.slice(0, 6)}`,
    name: process.env.VAULT_NAME ?? `${preset.label} vault`,
    assetId: preset.id,
    template,
    strategy: process.env.VAULT_STRATEGY ?? (isAda ? 'risk_rotation' : 'rotation'),
    scriptHash: m.scriptHash,
    scriptAddress: m.scriptAddress,
    refScript: m.refScript,
    manifest: { seed: m.seed, initTx: m.initTx, network, rwaNames, vtName: m.vtName },
  };
  console.log('\nRegister: POST /api/v1/catalyst-pilot/admin/vaults');
  console.log(JSON.stringify(register, null, 2));
  if (m.mockPolicy)
    console.log(`\nAPI env (preprod mocks): CATALYST_USDCX_POLICY=${m.usdcxPolicy} CATALYST_USDCX_NAME=${m.usdcxName}`);
  console.log(`Manifest: ${file}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
