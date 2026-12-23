/**
 * Deploys a Catalyst pilot basket vault (template V6, vault-contract/pilot/validators/basket_vault.ak).
 *
 *   NETWORK=Preprod ADMIN_ADDRESS=... APPROVER_ADDRESS=... BLOCKFROST_PROJECT_ID=... PYTH_PRO_ACCESS_TOKEN=... \
 *   [ADMIN_S_KEY=...] [APPROVER_S_KEY=...] MANIFEST_NAME=... \
 *   BASKET=gold-ada npx ts-node -r tsconfig-paths/register src/scripts/catalyst-pilot/deploy-basket-vault.ts
 *
 * Steps (each is skipped when the manifest already records it):
 *   1. Preprod only: mint mock tokens for the basket's token assets (admin "all" native policy, the same
 *      policy as the single-asset mocks) and mock USDCx (admin "any" policy).
 *   2. Pick the seed, apply parameters: mint(seed); treasury / trade / rebalance / admin (mint policy id).
 *   3. Publish the five scripts as reference scripts (trade and rebalance alone: ~11 KB each).
 *   4. Register trade / rebalance / admin as stake credentials (Conway reg cert, 2 ADA deposit each:
 *      the treasury requires their zero withdrawal).
 *   5. Init: mint the state NFT + initial VT, lock the starting assets in the treasury with the datum.
 *      INITIAL_VT defaults to the treasury's NAV at the live Pyth prices x 1e6 (1 VT ~ 1 USD).
 *   6. Preprod: fund the rebalance test counterparty (COUNTERPARTY_ADDRESS) with mock tokens, USDCx, ADA.
 *
 * Keys: APPROVER_ADDRESS is the second key (co-signs every rebalance and admin change, can pause alone).
 * It must differ from the admin and signs Init, so a wrong address is caught here. On mainnet FEE_ADDRESS
 * and INITIAL_VT_TO are required and must not belong to the admin or the approver.
 *
 * Starting treasury: <ASSET>_UNITS per asset id (e.g. GOLD_UNITS=10, ADA_UNITS=500 in whole ADA) and
 * USDCX_UNITS (whole USDCx, default 1000). Preprod mock token names: MOCK_<ASSET>_NAME (default
 * Pilot<Asset>, e.g. PilotGold, the mock used by the single-asset gold vault).
 * MAX_WEIGHTS_PCT: weight cap per asset in basket order, e.g. "60,70" (default: the preset, 100% = no cap);
 * the admin can change them after deploy.
 * Optional: FEE_BPS (100), VT_NAME ("TBSKT"), MAX_PRICE_AGE_MS (55000), FEE_ADDRESS, INITIAL_VT_TO,
 * RB_MAX_TRADE_BPS (2500), RB_MAX_SLIPPAGE_BPS (100), RB_MIN_GAP_HOURS (24), RB_MIN_RESERVE_BPS (1000),
 * MANIFEST_NAME (default basket-<basket>-<network>; use a new name for a new contract version),
 * PILOT_BLUEPRINT (../vault-contract/pilot/plutus.json, must match basket-blueprint.json).
 */
import * as fs from 'fs';
import * as path from 'path';

import {
  Blockfrost,
  Lucid,
  fromText,
  getAddressDetails,
  mintingPolicyToId,
  scriptFromNative,
  validatorToRewardAddress,
  type LucidEvolution,
  type UTxO,
} from '@lucid-evolution/lucid';

import * as committedCode from '../../modules/catalyst-pilot/basket/basket-blueprint.json';
import { basketDeployment } from '../../modules/catalyst-pilot/basket/basket-scripts';
import {
  BASKET_MIN_LOVELACE,
  BASKET_SCRIPTS,
  BASKET_TEMPLATE,
  basketAssetPresets,
  basketDatumAssets,
  basketPreset,
} from '../../modules/catalyst-pilot/basket/basket-templates';
import {
  BasketAsset,
  BasketState,
  VOID,
  assetUnit,
  encodeBasketMintAction,
  encodeBasketState,
} from '../../modules/catalyst-pilot/basket/basket.codec';
import { PILOT_NETWORKS, PYTH_FEED, PYTH_PRO_REST_URL } from '../../modules/catalyst-pilot/pilot.constants';
import { toCborHex } from '../../modules/catalyst-pilot/vault/liquid-vault.codec';
import { blockfrostUrl, parseNetwork, promptSecret, requireEnv, type CardanoNetwork } from '../cardano/l4va-policy';

const STATE_NAME = fromText('state');
const MOCK_USDCX_SUPPLY = 1_000_000n * 1_000_000n;

interface Manifest {
  network: CardanoNetwork;
  basket: string;
  admin: string;
  /** Preprod: assetId -> mock token. */
  mocks?: Record<string, { policy: string; name: string }>;
  mockTokenScript?: string;
  mockUsdcxScript?: string;
  usdcxPolicy?: string;
  usdcxName?: string;
  seed?: { txHash: string; outputIndex: number };
  mintPolicy?: string;
  scripts?: Record<keyof typeof BASKET_SCRIPTS, string>;
  treasuryAddress?: string;
  /** Reference script UTxO per script. */
  refs?: Partial<Record<keyof typeof BASKET_SCRIPTS, string>>;
  registerTx?: string;
  initTx?: string;
  vtName?: string;
  initialVt?: string;
  counterpartyTx?: string;
  updatedAt?: string;
}

const manifestFile = (network: CardanoNetwork, basket: string): string =>
  path.join(
    __dirname,
    'deployments',
    `${process.env.MANIFEST_NAME ?? `basket-${basket}-${network.toLowerCase()}`}.json`
  );

function save(m: Manifest): void {
  const file = manifestFile(m.network, m.basket);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ ...m, updatedAt: new Date().toISOString() }, null, 2)}\n`);
}

async function waitFor(lucid: LucidEvolution, txHash: string): Promise<void> {
  process.stdout.write(`  waiting for ${txHash} `);
  await lucid.awaitTx(txHash, 5_000);
  // Blockfrost's address UTxOs lag the tx: the next step would pick inputs that are already spent.
  await new Promise(r => setTimeout(r, 20_000));
  process.stdout.write('confirmed\n');
}

/** We deploy the committed copy; it must be the code that was built (and tested) in vault-contract. */
function assertBlueprintCurrent(): void {
  const file = process.env.PILOT_BLUEPRINT ?? path.resolve(process.cwd(), '../vault-contract/pilot/plutus.json');
  const built = JSON.parse(fs.readFileSync(file, 'utf8')).validators as { title: string; compiledCode: string }[];
  for (const title of Object.values(BASKET_SCRIPTS)) {
    if (built.find(v => v.title === title)?.compiledCode !== (committedCode as Record<string, string>)[title]) {
      throw new Error(`${title}: basket-blueprint.json differs from ${file} (update the copy after aiken build)`);
    }
  }
}

/** Live Pyth Pro mid prices (USD per feed unit) for the basket's feeds. */
async function pythMids(feeds: number[]): Promise<Map<number, { n: bigint; d: bigint }>> {
  const res = await fetch(`${PYTH_PRO_REST_URL}/latest_price`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${requireEnv('PYTH_PRO_ACCESS_TOKEN')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      priceFeedIds: feeds,
      properties: ['price', 'exponent'],
      formats: [],
      channel: 'fixed_rate@200ms',
      parsed: true,
    }),
  });
  if (!res.ok) throw new Error(`Pyth ${res.status}`);
  const body = (await res.json()) as {
    parsed: { priceFeeds: { priceFeedId: number; price: string; exponent: number }[] };
  };
  const out = new Map<number, { n: bigint; d: bigint }>();
  for (const f of body.parsed.priceFeeds) {
    if (f.price === undefined) throw new Error(`no Pyth price for feed ${f.priceFeedId} (market closed?)`);
    const e = f.exponent;
    out.set(
      f.priceFeedId,
      e >= 0 ? { n: BigInt(f.price) * 10n ** BigInt(e), d: 1n } : { n: BigInt(f.price), d: 10n ** BigInt(-e) }
    );
  }
  return out;
}

/** MAX_WEIGHTS_PCT ("60,70") -> bps, else the preset's caps. */
function maxWeights(preset: bigint[]): bigint[] {
  const raw = process.env.MAX_WEIGHTS_PCT;
  if (!raw) return preset;
  const caps = raw.split(',').map(x => BigInt(Math.round(Number(x.trim()) * 100)));
  if (caps.length !== preset.length || caps.some(c => c < 0n || c > 10_000n)) {
    throw new Error(`MAX_WEIGHTS_PCT needs ${preset.length} values within 0..100`);
  }
  return caps;
}

async function main(): Promise<void> {
  const network = parseNetwork(requireEnv('NETWORK'));
  const net = network === 'Mainnet' ? 'mainnet' : 'preprod';
  const admin = requireEnv('ADMIN_ADDRESS');
  const adminSKey = process.env.ADMIN_S_KEY?.trim() || (await promptSecret('ADMIN_S_KEY: '));
  const approver = requireEnv('APPROVER_ADDRESS');
  const approverSKey = process.env.APPROVER_S_KEY?.trim() || (await promptSecret('APPROVER_S_KEY: '));
  const mainnet = network === 'Mainnet';
  const feeAddress = mainnet ? requireEnv('FEE_ADDRESS') : (process.env.FEE_ADDRESS ?? admin);
  const initialVtTo = mainnet ? requireEnv('INITIAL_VT_TO') : (process.env.INITIAL_VT_TO ?? admin);
  assertBlueprintCurrent();
  const basket = basketPreset(process.env.BASKET ?? 'gold-ada');
  const presets = basketAssetPresets(basket);
  const feeBps = BigInt(process.env.FEE_BPS ?? '100');
  if (feeBps < 30n || feeBps > 500n) throw new Error('FEE_BPS outside 30..500');
  const vtName = fromText(process.env.VT_NAME ?? 'TBSKT');
  const pilotAssets = PILOT_NETWORKS[net];

  // Starting units per asset (base units): ADA in lovelace, tokens in token units.
  const startUnits = presets.map(a => {
    const whole = BigInt(process.env[`${a.id.toUpperCase()}_UNITS`] ?? (a.id === 'ada' ? '500' : '10'));
    return a.mainnet?.policyId === '' ? whole * 1_000_000n : whole;
  });
  const usdcxStart = BigInt(process.env.USDCX_UNITS ?? '1000') * 1_000_000n;

  const lucid = await Lucid(new Blockfrost(blockfrostUrl(network), requireEnv('BLOCKFROST_PROJECT_ID')), network);
  const adminKeyHash = getAddressDetails(admin).paymentCredential!.hash;
  lucid.selectWallet.fromPrivateKey(adminSKey);
  if (getAddressDetails(await lucid.wallet().address()).paymentCredential!.hash !== adminKeyHash) {
    throw new Error('ADMIN_S_KEY does not match ADMIN_ADDRESS');
  }
  const keyOf = (addr: string, what: string): string => {
    const c = getAddressDetails(addr).paymentCredential;
    if (c?.type !== 'Key') throw new Error(`${what} must be a key address`);
    return c.hash;
  };
  const approverKeyHash = keyOf(approver, 'APPROVER_ADDRESS');
  if (approverKeyHash === adminKeyHash) throw new Error('APPROVER_ADDRESS must not use the admin key');
  if (mainnet) {
    for (const [what, addr] of [
      ['FEE_ADDRESS', feeAddress],
      ['INITIAL_VT_TO', initialVtTo],
    ]) {
      if ([adminKeyHash, approverKeyHash].includes(getAddressDetails(addr).paymentCredential!.hash)) {
        throw new Error(`${what} must not belong to the admin or approver key`);
      }
    }
  }
  // Spend from the admin address; never touch reference-script UTxOs; optionally ADA-only inputs.
  const useAdmin = async (opts: { exclude?: string; adaOnly?: boolean } = {}): Promise<void> => {
    const utxos = (await lucid.utxosAt(admin)).filter(
      u =>
        !u.scriptRef &&
        `${u.txHash}#${u.outputIndex}` !== opts.exclude &&
        (!opts.adaOnly || Object.keys(u.assets).length === 1)
    );
    lucid.selectWallet.fromAddress(admin, utxos);
  };
  const sign = async (tx: {
    sign: { withPrivateKey: (k: string) => { complete: () => Promise<{ submit: () => Promise<string> }> } };
  }): Promise<string> => (await tx.sign.withPrivateKey(adminSKey).complete()).submit();

  const file = manifestFile(network, basket.id);
  const m: Manifest = fs.existsSync(file)
    ? JSON.parse(fs.readFileSync(file, 'utf8'))
    : { network, basket: basket.id, admin };
  console.log(`Network ${network}, basket ${basket.label} (${basket.assets.join(' + ')} + USDCx), admin ${admin}`);

  // 1. Preprod mocks (same admin policies as the single-asset vaults: same policy ids).
  if (network !== 'Mainnet' && !m.usdcxPolicy) {
    const tokenPolicy = scriptFromNative({ type: 'all', scripts: [{ type: 'sig', keyHash: adminKeyHash }] });
    const usdcxPolicy = scriptFromNative({ type: 'any', scripts: [{ type: 'sig', keyHash: adminKeyHash }] });
    const tokenId = mintingPolicyToId(tokenPolicy);
    const usdcxId = mintingPolicyToId(usdcxPolicy);
    const mocks: Record<string, { policy: string; name: string }> = {};
    const toMint: Record<string, bigint> = {};
    presets.forEach((a, i) => {
      if (a.mainnet?.policyId === '') return;
      const label = `Pilot${a.id[0].toUpperCase()}${a.id.slice(1)}`;
      const name = fromText(process.env[`MOCK_${a.id.toUpperCase()}_NAME`] ?? label);
      mocks[a.id] = { policy: tokenId, name };
      toMint[tokenId + name] = startUnits[i] * 10n; // treasury + counterparty
    });
    await useAdmin();
    let tx = lucid
      .newTx()
      .mintAssets({ [usdcxId + fromText('USDCx')]: MOCK_USDCX_SUPPLY })
      .attach.MintingPolicy(usdcxPolicy);
    if (Object.keys(toMint).length) tx = tx.mintAssets(toMint).attach.MintingPolicy(tokenPolicy);
    const hash = await sign(await tx.addSigner(admin).complete());
    Object.assign(m, {
      mocks,
      mockTokenScript: tokenPolicy.script,
      mockUsdcxScript: usdcxPolicy.script,
      usdcxPolicy: usdcxId,
      usdcxName: fromText('USDCx'),
    });
    save(m);
    console.log(`1. mocks ${JSON.stringify(mocks)}, USDCx ${usdcxId}`);
    await waitFor(lucid, hash);
  }
  if (network === 'Mainnet') {
    m.usdcxPolicy ??= pilotAssets.usdcxPolicy;
    m.usdcxName ??= pilotAssets.usdcxAssetName;
  }
  const datumAssets: BasketAsset[] = basketDatumAssets(basket, net, m.mocks);

  // 2. Seed + parameterised scripts.
  if (!m.seed) {
    const seed = (await lucid.utxosAt(admin)).find(
      u => Object.keys(u.assets).length === 1 && u.assets.lovelace >= 5_000_000n && !u.scriptRef
    );
    if (!seed) throw new Error('No pure-ADA UTxO >= 5 ADA at admin for the seed');
    m.seed = { txHash: seed.txHash, outputIndex: seed.outputIndex };
  }
  const { scripts, hashes, treasuryAddress } = basketDeployment(m.seed, net);
  const policy = hashes.mint;
  if (m.mintPolicy && m.mintPolicy !== policy) {
    throw new Error(`${file} belongs to another contract version: set MANIFEST_NAME to deploy a new vault`);
  }
  m.mintPolicy = policy;
  m.scripts = hashes;
  m.treasuryAddress = treasuryAddress;
  m.vtName = vtName;
  save(m);
  console.log(`2. mint policy ${policy}\n   treasury ${m.treasuryAddress}\n   scripts ${JSON.stringify(m.scripts)}`);

  // 3. Reference scripts: [mint, treasury, admin] together, trade alone, rebalance alone.
  m.refs ??= {};
  const groups: (keyof typeof scripts)[][] = [['mint', 'treasury', 'admin'], ['trade'], ['rebalance']];
  for (const group of groups) {
    if (group.every(k => m.refs![k])) continue;
    await useAdmin({ exclude: `${m.seed.txHash}#${m.seed.outputIndex}`, adaOnly: true });
    let tx = lucid.newTx();
    for (const k of group) tx = tx.pay.ToAddressWithData(admin, undefined, {}, scripts[k]);
    const hash = await sign(await tx.complete());
    group.forEach((k, i) => (m.refs![k] = `${hash}#${i}`));
    save(m);
    console.log(`3. reference scripts ${group.join(', ')}: ${hash}`);
    await waitFor(lucid, hash);
  }
  const refUtxos = async (keys: (keyof typeof scripts)[]): Promise<UTxO[]> =>
    lucid.utxosByOutRef(
      keys.map(k => {
        const [txHash, i] = m.refs![k]!.split('#');
        return { txHash, outputIndex: Number(i) };
      })
    );

  // 4. Stake registration of the three logic scripts.
  if (!m.registerTx) {
    await useAdmin({ exclude: `${m.seed.txHash}#${m.seed.outputIndex}`, adaOnly: true });
    // Coin selection does not count the stake deposits (3 x 2 ADA): spend enough ADA explicitly.
    const inputs: UTxO[] = [];
    let ada = 0n;
    for (const u of await lucid.wallet().getUtxos()) {
      if (ada >= 12_000_000n) break;
      inputs.push(u);
      ada += u.assets.lovelace;
    }
    let tx = lucid
      .newTx()
      .collectFrom(inputs)
      .readFrom(await refUtxos(['trade', 'rebalance', 'admin']));
    for (const k of ['trade', 'rebalance', 'admin'] as const) {
      tx = tx.register.Stake(validatorToRewardAddress(network, scripts[k]), toCborHex(VOID));
    }
    const hash = await sign(await tx.complete());
    m.registerTx = hash;
    save(m);
    console.log(`4. stake registration ${hash}`);
    await waitFor(lucid, hash);
  }

  // 5. Init.
  if (!m.initTx) {
    const seed = (await lucid.utxosAt(admin)).find(
      u => u.txHash === m.seed!.txHash && u.outputIndex === m.seed!.outputIndex
    );
    if (!seed) throw new Error('Seed UTxO already spent: delete seed and later fields from the manifest and rerun');

    // Treasury value: starting assets + USDCx + state NFT (+ min-ADA when ADA is not an asset).
    const value: Record<string, bigint> = { [policy + STATE_NAME]: 1n, [m.usdcxPolicy! + m.usdcxName!]: usdcxStart };
    datumAssets.forEach((a, i) => (value[assetUnit(a)] = (value[assetUnit(a)] ?? 0n) + startUnits[i]));
    if (!datumAssets.some(a => a.policy === '')) value.lovelace = 5_000_000n;
    if ((value.lovelace ?? 0n) < BASKET_MIN_LOVELACE) throw new Error('ADA_UNITS below the 5 ADA treasury floor');

    // Initial VT = NAV x 1e6 at the live mid prices (1 VT ~ 1 USD), unless INITIAL_VT is set.
    let initialVt: bigint;
    if (process.env.INITIAL_VT) {
      initialVt = BigInt(process.env.INITIAL_VT);
    } else {
      const mids = await pythMids(datumAssets.map(a => Number(a.feed)));
      let navMicro = usdcxStart; // USDCx: 6 decimals = micro-USD
      datumAssets.forEach((a, i) => {
        const px = mids.get(Number(a.feed))!;
        navMicro += (startUnits[i] * a.unitNum * px.n * 1_000_000n) / (a.unitDen * px.d);
      });
      initialVt = navMicro;
    }
    if (initialVt <= 0n) throw new Error('initial VT must be positive');

    const feeAddr = getAddressDetails(feeAddress);
    if (feeAddr.paymentCredential?.type !== 'Key') throw new Error('FEE_ADDRESS must be a key address');
    const rebalance = {
      maxTradeBps: BigInt(process.env.RB_MAX_TRADE_BPS ?? '2500'),
      maxSlippageBps: BigInt(process.env.RB_MAX_SLIPPAGE_BPS ?? '100'),
      minGapMs: BigInt(process.env.RB_MIN_GAP_HOURS ?? '24') * 3_600_000n,
      minReserveBps: BigInt(process.env.RB_MIN_RESERVE_BPS ?? '1000'),
    };
    const state: BasketState = {
      config: {
        assets: datumAssets,
        usdcxPolicy: m.usdcxPolicy!,
        usdcxName: m.usdcxName!,
        usdcxFeed: BigInt(PYTH_FEED.USDC_USD),
        pythId: pilotAssets.pythStatePolicy,
        vtName,
        trade: m.scripts.trade,
        rebalance: m.scripts.rebalance,
        adminLogic: m.scripts.admin,
      },
      admin: adminKeyHash,
      approver: approverKeyHash,
      vtSupply: initialVt,
      feeBps,
      feeAddress: {
        payment: { type: 'key', hash: feeAddr.paymentCredential!.hash },
        stake: feeAddr.stakeCredential ? { type: 'key', hash: feeAddr.stakeCredential.hash } : undefined,
      },
      pausedUntil: 0n,
      maxAgeMs: BigInt(process.env.MAX_PRICE_AGE_MS ?? '55000'),
      maxValidityMs: 300_000n,
      rebalance,
      maxWeights: maxWeights(basket.maxWeightsBps),
      lastRebalanceMs: 0n,
    };

    await useAdmin();
    const tx = await lucid
      .newTx()
      .collectFrom([seed])
      .readFrom(await refUtxos(['mint']))
      .mintAssets(
        { [policy + STATE_NAME]: 1n, [policy + vtName]: initialVt },
        toCborHex(encodeBasketMintAction({ type: 'Init', initialVt }))
      )
      .pay.ToContract(m.treasuryAddress, { kind: 'inline', value: toCborHex(encodeBasketState(state)) }, value)
      .pay.ToAddress(initialVtTo, { [policy + vtName]: initialVt })
      // Init checks that both keys can sign.
      .addSignerKey(adminKeyHash)
      .addSignerKey(approverKeyHash)
      .complete();
    const signed = await tx.sign.withPrivateKey(adminSKey).sign.withPrivateKey(approverSKey).complete();
    const hash = await signed.submit();
    m.initTx = hash;
    m.initialVt = initialVt.toString();
    save(m);
    console.log(`5. init ${hash} (initial VT ${initialVt})`);
    await waitFor(lucid, hash);
  }

  // 6. Preprod: fund the rebalance counterparty.
  const counterparty = process.env.COUNTERPARTY_ADDRESS;
  if (network !== 'Mainnet' && counterparty && !m.counterpartyTx && m.mockUsdcxScript) {
    const pay: Record<string, bigint> = {
      lovelace: BigInt(process.env.COUNTERPARTY_ADA ?? '500') * 1_000_000n,
      [m.usdcxPolicy! + m.usdcxName!]: BigInt(process.env.COUNTERPARTY_USDCX ?? '10000') * 1_000_000n,
    };
    const mintMore: Record<string, bigint> = { [m.usdcxPolicy! + m.usdcxName!]: pay[m.usdcxPolicy! + m.usdcxName!] };
    datumAssets.forEach((a, i) => {
      if (a.policy === '') return;
      pay[assetUnit(a)] = startUnits[i] * 5n;
    });
    await useAdmin();
    let tx = lucid.newTx().mintAssets(mintMore).attach.MintingPolicy({ type: 'Native', script: m.mockUsdcxScript });
    tx = tx.pay.ToAddress(counterparty, pay).addSigner(admin);
    const hash = await sign(await tx.complete());
    m.counterpartyTx = hash;
    save(m);
    console.log(`6. counterparty funded ${hash}`);
    await waitFor(lucid, hash);
  }

  const register = {
    slug: process.env.VAULT_SLUG ?? `${basket.id}-${policy.slice(0, 6)}`,
    name: process.env.VAULT_NAME ?? `${basket.label} basket`,
    basketId: basket.id,
    template: BASKET_TEMPLATE,
    strategy: process.env.VAULT_STRATEGY ?? basket.strategies[0],
    scriptHash: policy,
    scriptAddress: m.treasuryAddress,
    refScript: m.refs!.mint,
    manifest: { seed: m.seed, initTx: m.initTx, network, scripts: m.scripts, refs: m.refs, vtName: m.vtName },
  };
  console.log('\nRegister:');
  console.log(JSON.stringify(register, null, 2));
  console.log(`Manifest: ${file}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
