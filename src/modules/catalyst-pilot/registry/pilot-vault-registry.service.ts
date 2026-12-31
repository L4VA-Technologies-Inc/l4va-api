import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';

import { basketDeployment } from '../basket/basket-scripts';
import { BASKET_TEMPLATE, BasketPreset, basketAssetPresets, vaultBasket } from '../basket/basket-templates';
import { BasketVaultService } from '../basket/basket-vault.service';
import type { BasketState } from '../basket/basket.codec';
import { PilotConfigService } from '../pilot-config.service';
import { NetworkAssets, PYTH_FEED } from '../pilot.constants';
import { PilotVaultService } from '../vault/pilot-vault.service';
import {
  RWA_ASSETS,
  RwaAssetPreset,
  VAULT_TEMPLATES,
  VaultStrategyId,
  VaultTemplateId,
  rwaAsset,
} from '../vault/vault-templates';

import { AiVaultSyncService } from './ai-vault-sync.service';
import { PilotVault, PilotVaultStatus } from './pilot-vault.entity';
import { PilotVaultRef, toRef } from './pilot-vault.ref';

export interface RegisterVaultInput {
  slug: string;
  name: string;
  /** RWA_ASSETS id (single-asset vaults). */
  assetId?: string;
  /** BASKETS id (basket vaults, template BASKET_V6). */
  basketId?: string;
  template?: VaultTemplateId | typeof BASKET_TEMPLATE;
  strategy?: VaultStrategyId;
  scriptHash: string;
  scriptAddress: string;
  refScript: string;
  sort?: number;
  manifest?: Record<string, unknown>;
}

const SLUG = /^[a-z0-9][a-z0-9-]{1,40}$/;
const RESERVED_SLUGS = new Set(['admin', 'new', 'create']);
const HASH = /^[0-9a-f]{56}$/;
const OUT_REF = /^[0-9a-f]{64}#\d+$/;

/** Problems of a vault definition against the curated registry (pure, unit tested). */
export function registrationProblem(input: RegisterVaultInput): string | null {
  if (!SLUG.test(input.slug ?? '')) return 'slug: lowercase letters, digits and dashes';
  // Static client routes under /pilot/.
  if (RESERVED_SLUGS.has(input.slug)) return `slug "${input.slug}" is reserved`;
  if (!input.name?.trim()) return 'name is required';
  if (!HASH.test(input.scriptHash ?? '')) return 'scriptHash: 56 hex chars';
  if (!OUT_REF.test(input.refScript ?? '')) return 'refScript: "<txHash>#<index>"';
  if (!input.scriptAddress?.startsWith('addr')) return 'scriptAddress: bech32 address';
  if (input.template === BASKET_TEMPLATE || input.basketId) return basketRegistrationProblem(input);
  if (!input.assetId || !RWA_ASSETS[input.assetId]) return `unknown asset ${input.assetId}`;
  const template = input.template ?? RWA_ASSETS[input.assetId].template;
  if (!VAULT_TEMPLATES[template]) return `unknown template ${template}`;
  // The template decides which validator code (and tx shapes) the vault uses.
  if (template !== RWA_ASSETS[input.assetId].template) {
    return `${input.assetId} vaults use template ${RWA_ASSETS[input.assetId].template}, not ${template}`;
  }
  const strategy = input.strategy ?? 'rotation';
  if (!RWA_ASSETS[input.assetId].strategies.includes(strategy)) {
    return `strategy ${strategy} is not allowed for ${input.assetId}`;
  }
  return null;
}

const BASKET_SCRIPT_KEYS = ['mint', 'treasury', 'trade', 'rebalance', 'admin'] as const;

/** Basket vault definition: curated basket, its strategy, and every script hash + reference UTxO. */
function basketRegistrationProblem(input: RegisterVaultInput): string | null {
  if (input.template && input.template !== BASKET_TEMPLATE) return `baskets use template ${BASKET_TEMPLATE}`;
  if (!input.basketId) return 'basketId is required';
  let b: BasketPreset;
  try {
    b = vaultBasket(input.basketId, input.manifest);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  const strategy = input.strategy ?? b.strategies[0];
  if (!(b.strategies as string[]).includes(strategy)) return `strategy ${strategy} is not allowed for ${b.id}`;
  const m = (input.manifest ?? {}) as {
    seed?: { txHash?: string; outputIndex?: number };
    scripts?: Record<string, string>;
    refs?: Record<string, string>;
  };
  if (!/^[0-9a-f]{64}$/.test(m.seed?.txHash ?? '') || !Number.isInteger(m.seed?.outputIndex)) {
    return 'manifest.seed: { txHash, outputIndex }';
  }
  for (const k of BASKET_SCRIPT_KEYS) {
    if (!HASH.test(m.scripts?.[k] ?? '')) return `manifest.scripts.${k}: 56 hex chars`;
    if (!OUT_REF.test(m.refs?.[k] ?? '')) return `manifest.refs.${k}: "<txHash>#<index>"`;
  }
  if (m.scripts!.mint !== input.scriptHash.toLowerCase()) return 'scriptHash must be the basket mint policy';
  if (m.refs!.mint !== input.refScript.toLowerCase()) return 'refScript must be the mint reference script';
  return null;
}

/**
 * The registered scripts are ours: every hash and the treasury address are recomputed from the seed
 * and our compiled code, never taken from the manifest alone. With our mint policy, the state NFT
 * proves that Init ran and checked the limits, the keys and the assets.
 */
export function basketScriptsProblem(input: RegisterVaultInput, network: 'mainnet' | 'preprod'): string | null {
  const m = input.manifest as {
    seed: { txHash: string; outputIndex: number };
    scripts: Record<string, string>;
  };
  const real = basketDeployment(m.seed, network);
  for (const k of BASKET_SCRIPT_KEYS) {
    if (m.scripts[k] !== real.hashes[k]) return `${k} script is not the basket contract for this seed`;
  }
  if (input.scriptAddress !== real.treasuryAddress) return 'scriptAddress is not the treasury of this vault';
  return null;
}

/**
 * On-chain basket datum against the curated basket: same assets in the same order, the registry's
 * feeds and units (a wrong one misprices every trade), weight caps in range, the real Pyth and
 * USDCx, separate keys, and the logic scripts the treasury trusts are the ones we build txs with.
 */
export function basketDatumProblem(
  b: BasketPreset,
  state: BasketState,
  network: 'mainnet' | 'preprod',
  scripts: { trade: string; rebalance: string; admin: string },
  net: NetworkAssets
): string | null {
  const presets = basketAssetPresets(b);
  const assets = state.config.assets;
  if (assets.length !== presets.length) return `datum holds ${assets.length} assets, ${b.id} has ${presets.length}`;
  for (let i = 0; i < presets.length; i++) {
    const p = presets[i];
    const a = assets[i];
    const isAda = p.mainnet?.policyId === '';
    if (Number(a.feed) !== p.feedId) return `asset ${i}: feed ${a.feed} is not the ${p.label} feed ${p.feedId}`;
    if (a.unitNum * p.unitDen !== p.unitNum * a.unitDen) return `asset ${i}: unit conversion differs from ${p.label}`;
    if (a.rejectClosedMarket !== p.rejectClosedMarket) return `asset ${i}: closed-market rule differs from ${p.label}`;
    if (isAda !== (a.policy === '')) return `asset ${i}: must ${isAda ? '' : 'not '}be ADA`;
    if (network === 'mainnet' && !isAda) {
      if (p.dueDiligence !== 'done' || !p.mainnet) return `${p.label} is not cleared for mainnet`;
      if (a.policy !== p.mainnet.policyId || !p.mainnet.assetNames.includes(a.name)) {
        return `asset ${i}: not the registered ${p.label} token`;
      }
    }
    // Weight caps are configuration (admin-editable on chain): only their range is checked.
    if (state.maxWeights[i] === undefined || state.maxWeights[i] < 0n || state.maxWeights[i] > 10_000n) {
      return `asset ${i}: weight cap outside 0..100%`;
    }
  }
  const c = state.config;
  if (c.trade !== scripts.trade || c.rebalance !== scripts.rebalance || c.adminLogic !== scripts.admin) {
    return 'datum logic scripts differ from the deploy manifest';
  }
  if (c.pythId !== net.pythStatePolicy) return 'datum Pyth policy is not the real Pyth State policy';
  if (c.usdcxPolicy !== net.usdcxPolicy || c.usdcxName !== net.usdcxAssetName) return 'datum USDCx is not our USDCx';
  if (Number(c.usdcxFeed) !== PYTH_FEED.USDC_USD) return `datum USDC feed must be ${PYTH_FEED.USDC_USD}`;
  if (!state.approver || state.approver === state.admin) return 'the vault needs an approver key other than the admin';
  // A stolen hot key must not also receive the fees (preprod demo vaults may share them).
  const feeKey = state.feeAddress.payment.hash;
  if (network === 'mainnet' && (feeKey === state.admin || feeKey === state.approver)) {
    return 'the fee address must not belong to the admin or approver key';
  }
  return null;
}

/** On-chain datum against the asset preset: the vault must really be what we list it as. */
export function datumProblem(
  asset: RwaAssetPreset,
  state: { rwaPolicy: string; rwaNames: string[]; priceFeed: bigint; unitNum: bigint; unitDen: bigint },
  network: 'mainnet' | 'preprod'
): string | null {
  if (Number(state.priceFeed) !== asset.feedId) {
    return `datum feed ${state.priceFeed} is not the ${asset.label} feed ${asset.feedId}`;
  }
  // ADA vaults on every network: the datum must describe ADA exactly (the validator checks it at Init).
  if (VAULT_TEMPLATES[asset.template].holdsAda !== (state.rwaPolicy === '')) {
    return VAULT_TEMPLATES[asset.template].holdsAda
      ? 'datum does not describe an ADA vault'
      : 'datum describes an ADA vault, not a token vault';
  }
  if (state.rwaPolicy === '') {
    if (state.rwaNames.length !== 1 || state.rwaNames[0] !== '') return 'ADA vault datum must list one empty name';
    if (state.unitNum !== asset.unitNum || state.unitDen !== asset.unitDen) {
      return 'ADA vault datum unit must be 1/1000000 ADA per lovelace';
    }
  }
  if (network === 'mainnet') {
    if (asset.dueDiligence !== 'done' || !asset.mainnet) return `${asset.label} is not cleared for mainnet`;
    if (state.rwaPolicy !== asset.mainnet.policyId) return 'datum RWA policy is not the registered one';
    const allowed = new Set(asset.mainnet.assetNames.map(n => n.toLowerCase()));
    if (state.rwaNames.some(n => !allowed.has(n.toLowerCase()))) return 'datum lists an unregistered asset name';
    // Unit conversion is part of pricing: it must match the registry exactly on mainnet.
    if (state.unitNum * asset.unitDen !== asset.unitNum * state.unitDen) {
      return 'datum unit conversion differs from the registry';
    }
  }
  return null;
}

/** Deployed vault instances (the factory's registry). */
@Injectable()
export class PilotVaultRegistryService {
  constructor(
    private readonly cfg: PilotConfigService,
    private readonly vault: PilotVaultService,
    @InjectRepository(PilotVault) private readonly vaults: Repository<PilotVault>,
    private readonly baskets: BasketVaultService,
    private readonly aiVaults: AiVaultSyncService
  ) {}

  /** Listed vaults (active), or every vault for admins. */
  async list(all = false): Promise<PilotVaultRef[]> {
    const rows = await this.vaults.find({
      where: all ? {} : { status: 'active' },
      order: { sort: 'ASC', created_at: 'ASC' },
    });
    return rows.map(toRef);
  }

  /** Vaults the background jobs work on (governance, AI, sampler): not retired. */
  async live(): Promise<PilotVaultRef[]> {
    const rows = await this.vaults.find({ where: { status: In(['active', 'hidden']) } });
    return rows.map(toRef);
  }

  async anyStrategy(strategy: VaultStrategyId): Promise<boolean> {
    return this.vaults.exist({ where: { strategy, status: In(['active', 'hidden']) } });
  }

  /** By slug or id. */
  async get(key: string): Promise<PilotVaultRef> {
    const row = await this.vaults.findOne({
      where: /^[0-9a-f-]{36}$/.test(key) ? [{ id: key }, { slug: key }] : { slug: key },
    });
    if (!row) throw new NotFoundException(`vault ${key} not found`);
    return toRef(row);
  }

  /** Vault that can trade (not retired). */
  async tradable(key: string): Promise<PilotVaultRef> {
    const v = await this.get(key);
    if (v.status === 'retired') throw new BadRequestException('this vault is retired: trading is closed');
    return v;
  }

  async byScriptHash(scriptHash: string): Promise<PilotVaultRef> {
    const row = await this.vaults.findOne({ where: { script_hash: scriptHash } });
    if (!row) throw new NotFoundException(`no vault with script hash ${scriptHash}`);
    return toRef(row);
  }

  exists(slug: string): Promise<boolean> {
    return this.vaults.exist({ where: { slug } });
  }

  async findByScriptHash(scriptHash: string): Promise<PilotVaultRef | null> {
    const row = await this.vaults.findOne({ where: { script_hash: scriptHash } });
    return row ? toRef(row) : null;
  }

  /** Every script hash / address ever registered: Catalyst footprint (declared once, never removed). */
  async footprint(): Promise<{ scriptHashes: string[]; addresses: string[] }> {
    const rows = await this.vaults.find();
    return { scriptHashes: rows.map(r => r.script_hash), addresses: rows.map(r => r.script_address) };
  }

  /**
   * Admin: adds a deployed vault. Reads its treasury and checks the datum against the
   * asset registry before listing it (a wrong feed or unit misprices every trade).
   */
  async register(input: RegisterVaultInput): Promise<PilotVaultRef> {
    const problem = registrationProblem(input);
    if (problem) throw new BadRequestException(problem);
    const scriptHash = input.scriptHash.toLowerCase();
    if (await this.vaults.exist({ where: [{ slug: input.slug }, { script_hash: scriptHash }] })) {
      throw new BadRequestException('a vault with this slug or script hash already exists');
    }
    if (input.basketId) return this.registerBasket(input, scriptHash);
    const asset = rwaAsset(input.assetId!);
    const draft = this.vaults.create({
      slug: input.slug,
      name: input.name.trim(),
      asset_id: input.assetId,
      template: input.template ?? asset.template,
      strategy: input.strategy ?? 'rotation',
      script_hash: scriptHash,
      script_address: input.scriptAddress,
      ref_script: input.refScript.toLowerCase(),
      status: 'active',
      sort: input.sort ?? 100,
      manifest: input.manifest ?? null,
    });
    const state = await this.vault.readState(toRef(draft)).catch(err => {
      throw new BadRequestException(`treasury not readable: ${err instanceof Error ? err.message : String(err)}`);
    });
    const bad = datumProblem(asset, state, this.cfg.network);
    if (bad) throw new BadRequestException(bad);
    return this.saveWithVaultRow(draft, state.vtName);
  }

  private async registerBasket(input: RegisterVaultInput, scriptHash: string): Promise<PilotVaultRef> {
    const b = vaultBasket(input.basketId!, input.manifest);
    const m = input.manifest as { scripts: Record<string, string> };
    const notOurs = basketScriptsProblem(input, this.cfg.network);
    if (notOurs) throw new BadRequestException(notOurs);
    const draft = this.vaults.create({
      slug: input.slug,
      name: input.name.trim(),
      asset_id: b.id,
      template: BASKET_TEMPLATE,
      strategy: input.strategy ?? b.strategies[0],
      script_hash: scriptHash,
      script_address: input.scriptAddress,
      ref_script: input.refScript.toLowerCase(),
      status: 'active',
      sort: input.sort ?? 100,
      manifest: input.manifest ?? null,
    });
    const { state, address } = await this.baskets.readTreasury(toRef(draft)).catch(err => {
      throw new BadRequestException(`treasury not readable: ${err instanceof Error ? err.message : String(err)}`);
    });
    // Init accepts any script address for the state NFT: it must be our treasury script.
    if (address !== input.scriptAddress) throw new BadRequestException('the state NFT is not at the treasury address');
    const bad = basketDatumProblem(
      b,
      state,
      this.cfg.network,
      { trade: m.scripts.trade, rebalance: m.scripts.rebalance, admin: m.scripts.admin },
      this.cfg.assets
    );
    if (bad) throw new BadRequestException(bad);
    return this.saveWithVaultRow(draft, state.config.vtName);
  }

  /** The pilot row and its vaults row (public identity) in one DB transaction. */
  private async saveWithVaultRow(draft: PilotVault, vtNameHex: string): Promise<PilotVaultRef> {
    const saved = await this.vaults.manager.transaction(async em => {
      const row = await em.save(PilotVault, draft);
      await this.aiVaults.ensureVaultRow(em, row, vtNameHex);
      return row;
    });
    return toRef(saved);
  }

  async setStatus(key: string, status: PilotVaultStatus): Promise<PilotVaultRef> {
    if (!['active', 'hidden', 'retired'].includes(status)) throw new BadRequestException('bad status');
    const v = await this.get(key);
    await this.vaults.update(v.id, { status });
    return { ...v, status };
  }
}
