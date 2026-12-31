/**
 * Deploys a basket vault (template V6) step by step: mocks (preprod), seed and scripts, reference
 * scripts, stake registration, Init, counterparty funding. Used by deploy-basket-vault.ts and by the
 * admin create form. Every finished step is written to the manifest through `save`, so a run that
 * stops half way continues with the same manifest and never repeats a paid step.
 */
import {
  Lucid,
  fromText,
  getAddressDetails,
  mintingPolicyToId,
  scriptFromNative,
  validatorToRewardAddress,
  type LucidEvolution,
  type UTxO,
} from '@lucid-evolution/lucid';

import { PILOT_NETWORKS, PYTH_FEED, PYTH_PRO_REST_URL } from '../pilot.constants';
import { toCborHex } from '../vault/liquid-vault.codec';

import { basketDeployment } from './basket-scripts';
import {
  BASKET_MIN_LOVELACE,
  BASKET_SCRIPTS,
  BASKET_TEMPLATE,
  BasketPreset,
  basketAssetPresets,
  basketDatumAssets,
} from './basket-templates';
import { BasketAsset, BasketState, VOID, assetUnit, encodeBasketMintAction, encodeBasketState } from './basket.codec';

import { createLucidBlockfrostProvider } from '@/common/cardano/blockfrost-lucid';

const STATE_NAME = fromText('state');
/** Preprod: ADA set apart in token-free outputs for the contract scripts (~145) and the stake deposits. */
const SCRIPTS_LOVELACE = 165_000_000n;
const SEED_LOVELACE = 6_000_000n;
const MOCK_USDCX_SUPPLY = 1_000_000n * 1_000_000n;
/** A tx that is not in a block by then has almost surely been dropped: stop, the run can be continued. */
const TX_TIMEOUT_MS = 8 * 60_000;

export interface BasketManifest {
  network: 'Mainnet' | 'Preprod';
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

export interface BasketDeployInput {
  network: 'Mainnet' | 'Preprod';
  blockfrostKey: string;
  pythToken: string;
  admin: string;
  adminSKey: string;
  approver: string;
  approverSKey: string;
  feeAddress: string;
  initialVtTo: string;
  basket: BasketPreset;
  feeBps: bigint;
  /** VT asset name, hex. */
  vtName: string;
  /** Starting units per asset in datum order, base units (lovelace for ADA). */
  startUnits: bigint[];
  /** Starting USDCx, base units. */
  usdcxStart: bigint;
  rebalance: BasketState['rebalance'];
  maxPriceAgeMs: bigint;
  maxWeights?: bigint[];
  /** Default: NAV at live prices, 1 VT ~ 1 USD. */
  initialVt?: bigint;
  /** Preprod mock token names by asset id (default Pilot<Asset>). */
  mockNames?: Record<string, string>;
  /** Preprod: wallet that trades the rebalances; gets mock tokens and USDCx. */
  counterparty?: { address: string; lovelace: bigint; usdcx: bigint };
  /** Progress so far; mutated and saved after every step. */
  manifest: BasketManifest;
  save: (m: BasketManifest) => void | Promise<void>;
  log?: (line: string) => void;
}

/** Live Pyth Pro mid prices (USD per feed unit) for the basket's feeds. */
async function pythMids(token: string, feeds: number[]): Promise<Map<number, { n: bigint; d: bigint }>> {
  const res = await fetch(`${PYTH_PRO_REST_URL}/latest_price`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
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
    parsed: {
      priceFeeds: { priceFeedId: number; price: string; exponent: number }[];
    };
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

export interface BasketRegistration {
  basketId: string;
  template: typeof BASKET_TEMPLATE;
  scriptHash: string;
  scriptAddress: string;
  refScript: string;
  manifest: Record<string, unknown>;
}

/** Runs the steps the manifest does not record yet; returns what the vault registry needs. */
export async function deployBasketVault(d: BasketDeployInput): Promise<BasketRegistration> {
  const { network, admin, adminSKey, approver, approverSKey, feeAddress, initialVtTo, basket } = d;
  const { feeBps, vtName, startUnits, usdcxStart, manifest: m } = d;
  const log = d.log ?? ((): void => undefined);
  const mainnet = network === 'Mainnet';
  const net = mainnet ? 'mainnet' : 'preprod';
  const pilotAssets = PILOT_NETWORKS[net];
  const presets = basketAssetPresets(basket);
  if (feeBps < 30n || feeBps > 500n) throw new Error('fee outside 0.3%..5%');
  if (startUnits.length !== presets.length || startUnits.some(u => u <= 0n)) {
    throw new Error('every asset needs a starting amount');
  }

  const waitFor = async (lucid: LucidEvolution, txHash: string): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${txHash} is not confirmed yet: continue later`)), TX_TIMEOUT_MS);
    });
    await Promise.race([lucid.awaitTx(txHash, 5_000), timeout]).finally(() => clearTimeout(timer));
    // Blockfrost's address UTxOs lag the tx: the next step would pick inputs that are already spent.
    await new Promise(r => setTimeout(r, 20_000));
    log(`   confirmed ${txHash}`);
  };

  const lucid = await Lucid(createLucidBlockfrostProvider(d.blockfrostKey, network), network);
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
    sign: {
      withPrivateKey: (k: string) => {
        complete: () => Promise<{ submit: () => Promise<string> }>;
      };
    };
  }): Promise<string> => (await tx.sign.withPrivateKey(adminSKey).complete()).submit();

  log(`Network ${network}, basket ${basket.label} (${basket.assets.join(' + ')} + USDCx), admin ${admin}`);

  // 1. Preprod mocks (same admin policies as the single-asset vaults: same policy ids).
  if (network !== 'Mainnet' && !m.usdcxPolicy) {
    const tokenPolicy = scriptFromNative({
      type: 'all',
      scripts: [{ type: 'sig', keyHash: adminKeyHash }],
    });
    const usdcxPolicy = scriptFromNative({
      type: 'any',
      scripts: [{ type: 'sig', keyHash: adminKeyHash }],
    });
    const tokenId = mintingPolicyToId(tokenPolicy);
    const usdcxId = mintingPolicyToId(usdcxPolicy);
    const mocks: Record<string, { policy: string; name: string }> = {};
    const toMint: Record<string, bigint> = {};
    presets.forEach((a, i) => {
      if (a.mainnet?.policyId === '') return;
      const label = `Pilot${a.id[0].toUpperCase()}${a.id.slice(1)}`;
      const name = fromText(d.mockNames?.[a.id] ?? label);
      mocks[a.id] = { policy: tokenId, name };
      toMint[tokenId + name] = startUnits[i] * 10n; // treasury + counterparty
    });
    await useAdmin();
    let tx = lucid
      .newTx()
      .mintAssets({ [usdcxId + fromText('USDCx')]: MOCK_USDCX_SUPPLY })
      .attach.MintingPolicy(usdcxPolicy)
      // The next steps spend token-free outputs only; without these the change would mix ADA and tokens.
      .pay.ToAddress(admin, { lovelace: SEED_LOVELACE })
      .pay.ToAddress(admin, { lovelace: SCRIPTS_LOVELACE });
    if (Object.keys(toMint).length) tx = tx.mintAssets(toMint).attach.MintingPolicy(tokenPolicy);
    const hash = await sign(await tx.addSigner(admin).complete());
    Object.assign(m, {
      mocks,
      mockTokenScript: tokenPolicy.script,
      mockUsdcxScript: usdcxPolicy.script,
      usdcxPolicy: usdcxId,
      usdcxName: fromText('USDCx'),
    });
    await d.save(m);
    log(`1. mocks ${JSON.stringify(mocks)}, USDCx ${usdcxId}`);
    await waitFor(lucid, hash);
  }
  if (network === 'Mainnet') {
    m.usdcxPolicy ??= pilotAssets.usdcxPolicy;
    m.usdcxName ??= pilotAssets.usdcxAssetName;
  }
  const datumAssets: BasketAsset[] = basketDatumAssets(basket, net, m.mocks);

  // 2. Seed + parameterised scripts.
  if (!m.seed) {
    // The smallest one: the seed is held back until Init, the rest pays for the scripts.
    const [seed] = (await lucid.utxosAt(admin))
      .filter(u => Object.keys(u.assets).length === 1 && u.assets.lovelace >= 5_000_000n && !u.scriptRef)
      .sort((a, b) => Number(a.assets.lovelace - b.assets.lovelace));
    if (!seed) throw new Error('No pure-ADA UTxO >= 5 ADA at admin for the seed');
    m.seed = { txHash: seed.txHash, outputIndex: seed.outputIndex };
  }
  const { scripts, hashes, treasuryAddress } = basketDeployment(m.seed, net);
  const policy = hashes.mint;
  if (m.mintPolicy && m.mintPolicy !== policy) {
    throw new Error(`this manifest belongs to another contract version: start a new deploy`);
  }
  m.mintPolicy = policy;
  m.scripts = hashes;
  m.treasuryAddress = treasuryAddress;
  m.vtName = vtName;
  await d.save(m);
  log(`2. mint policy ${policy}\n   treasury ${m.treasuryAddress}\n   scripts ${JSON.stringify(m.scripts)}`);

  // 3. Reference scripts: [mint, treasury, admin] together, trade alone, rebalance alone.
  m.refs ??= {};
  const groups: (keyof typeof scripts)[][] = [['mint', 'treasury', 'admin'], ['trade'], ['rebalance']];
  for (const group of groups) {
    if (group.every(k => m.refs![k])) continue;
    await useAdmin({
      exclude: `${m.seed.txHash}#${m.seed.outputIndex}`,
      adaOnly: true,
    });
    let tx = lucid.newTx();
    for (const k of group) tx = tx.pay.ToAddressWithData(admin, undefined, {}, scripts[k]);
    const hash = await sign(await tx.complete());
    group.forEach((k, i) => (m.refs![k] = `${hash}#${i}`));
    await d.save(m);
    log(`3. reference scripts ${group.join(', ')}: ${hash}`);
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
    await useAdmin({
      exclude: `${m.seed.txHash}#${m.seed.outputIndex}`,
      adaOnly: true,
    });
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
    await d.save(m);
    log(`4. stake registration ${hash}`);
    await waitFor(lucid, hash);
  }

  // 5. Init.
  if (!m.initTx) {
    const seed = (await lucid.utxosAt(admin)).find(
      u => u.txHash === m.seed!.txHash && u.outputIndex === m.seed!.outputIndex
    );
    if (!seed) throw new Error('Seed UTxO already spent: delete seed and later fields from the manifest and rerun');

    // Treasury value: starting assets + USDCx + state NFT (+ min-ADA when ADA is not an asset).
    const value: Record<string, bigint> = {
      [policy + STATE_NAME]: 1n,
      [m.usdcxPolicy! + m.usdcxName!]: usdcxStart,
    };
    datumAssets.forEach((a, i) => (value[assetUnit(a)] = (value[assetUnit(a)] ?? 0n) + startUnits[i]));
    if (!datumAssets.some(a => a.policy === '')) value.lovelace = 5_000_000n;
    if ((value.lovelace ?? 0n) < BASKET_MIN_LOVELACE) throw new Error('ADA_UNITS below the 5 ADA treasury floor');

    // Initial VT = NAV x 1e6 at the live mid prices (1 VT ~ 1 USD), unless INITIAL_VT is set.
    let initialVt: bigint;
    if (d.initialVt) {
      initialVt = d.initialVt;
    } else {
      const mids = await pythMids(
        d.pythToken,
        datumAssets.map(a => Number(a.feed))
      );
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
      maxAgeMs: d.maxPriceAgeMs,
      maxValidityMs: 300_000n,
      rebalance: d.rebalance,
      maxWeights: d.maxWeights ?? basket.maxWeightsBps,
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
    await d.save(m);
    log(`5. init ${hash} (initial VT ${initialVt})`);
    await waitFor(lucid, hash);
  }

  // 6. Preprod: fund the rebalance counterparty.
  const { counterparty } = d;
  if (network !== 'Mainnet' && counterparty && !m.counterpartyTx && m.mockUsdcxScript) {
    const pay: Record<string, bigint> = {
      lovelace: counterparty.lovelace,
      [m.usdcxPolicy! + m.usdcxName!]: counterparty.usdcx,
    };
    const mintMore: Record<string, bigint> = {
      [m.usdcxPolicy! + m.usdcxName!]: pay[m.usdcxPolicy! + m.usdcxName!],
    };
    datumAssets.forEach((a, i) => {
      if (a.policy === '') return;
      pay[assetUnit(a)] = startUnits[i] * 5n;
    });
    await useAdmin();
    let tx = lucid.newTx().mintAssets(mintMore).attach.MintingPolicy({ type: 'Native', script: m.mockUsdcxScript });
    tx = tx.pay.ToAddress(counterparty.address, pay).addSigner(admin);
    const hash = await sign(await tx.complete());
    m.counterpartyTx = hash;
    await d.save(m);
    log(`6. counterparty funded ${hash}`);
    await waitFor(lucid, hash);
  }

  return {
    basketId: basket.id,
    template: BASKET_TEMPLATE,
    scriptHash: policy,
    scriptAddress: treasuryAddress,
    refScript: m.refs!.mint!,
    manifest: {
      seed: m.seed,
      initTx: m.initTx,
      network,
      scripts: m.scripts,
      refs: m.refs,
      vtName: m.vtName,
    },
  };
}
