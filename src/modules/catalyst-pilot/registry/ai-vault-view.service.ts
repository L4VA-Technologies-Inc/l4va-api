import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import type { BasketView } from '../basket/basket-vault.service';
import { PilotGovernanceService } from '../governance/pilot-governance.service';
import type { VaultView } from '../vault/pilot-vault.service';
import { PilotVaultService } from '../vault/pilot-vault.service';

import { PilotVault } from './pilot-vault.entity';
import { PilotVaultRef, toRef } from './pilot-vault.ref';

/** One asset of an AI vault, as /vaults/:id shows it. */
export interface AiVaultAsset {
  id: string;
  label: string;
  feedId: number;
  feedUnit: string;
  /** Base units held (lovelace for ADA). */
  units: string;
  priceUsd: number;
  valueUsd: number;
  weightPct: number;
  /** Basket vaults: the on-chain cap; null for single-asset vaults. */
  maxWeightPct: number | null;
  marketSession?: string;
}

/** The `aiVault` block of GET /vaults/:id for archetype ai_liquid. */
export interface AiVaultBlock {
  kind: 'single' | 'basket';
  /** Key of the catalyst-pilot endpoints (buy / redeem, mandate, AI). */
  slug: string;
  template: string;
  strategy: string;
  status: string;
  navUsd: number;
  vtPriceUsd: number;
  vtSupply: string;
  usdcxHeld: string;
  stablePct: number;
  marketOpen: boolean;
  pausedUntil: number;
  feeBps: number;
  /** Vault tokens can be burned for a share of every asset: no price needed, open while paused. */
  canRedeemInKind: boolean;
  priceTimestampMs: number;
  assets: AiVaultAsset[];
  mandate: { version: number; aiEnabled: boolean; execution: string } | null;
  /** Set when the live view could not be read (Pyth / chain); the profile still renders. */
  error?: string;
}

const CACHE_MS = 30_000;
const VT_DECIMALS = 6;

/** Live view (single or basket) -> the block clients get. Pure. */
export function toAiVaultBlock(
  v: PilotVaultRef,
  view: VaultView | BasketView,
  mandate: AiVaultBlock['mandate']
): AiVaultBlock {
  const usdcx = Number(view.usdcxHeld) / 1e6;
  const supply = Number(view.state.vtSupply) / 10 ** VT_DECIMALS;
  const base = {
    slug: v.slug,
    template: v.template,
    strategy: v.strategy,
    status: v.status,
    navUsd: view.navUsd,
    vtPriceUsd: supply > 0 ? view.navUsd / supply : 0,
    vtSupply: view.state.vtSupply.toString(),
    usdcxHeld: view.usdcxHeld,
    stablePct: view.navUsd > 0 ? (usdcx / view.navUsd) * 100 : 0,
    pausedUntil: Number(view.state.pausedUntil),
    feeBps: Number(view.state.feeBps),
    priceTimestampMs: view.priceTimestampMs,
    mandate,
  };
  if ('kind' in view) {
    return {
      ...base,
      kind: 'basket',
      canRedeemInKind: view.state.approver !== undefined,
      marketOpen: view.marketOpen,
      assets: view.assets.map(a => ({
        id: a.id,
        label: a.label,
        feedId: a.feedId,
        feedUnit: a.feedUnit,
        units: a.units,
        priceUsd: a.priceUsd,
        valueUsd: a.valueUsd,
        weightPct: a.weightPct,
        maxWeightPct: a.maxWeightPct,
        marketSession: a.marketSession,
      })),
    };
  }
  const assetUsd = view.navUsd - usdcx;
  const session = (view.marketSession ?? '').toLowerCase();
  return {
    ...base,
    kind: 'single',
    canRedeemInKind: false,
    marketOpen: v.asset.rejectClosedMarket ? session === 'regular' : true,
    assets: [
      {
        id: v.asset.id,
        label: v.asset.label,
        feedId: v.asset.feedId,
        feedUnit: v.asset.feedUnit,
        units: view.rwaUnits,
        priceUsd: view.priceUsd,
        valueUsd: assetUsd,
        weightPct: view.navUsd > 0 ? (assetUsd / view.navUsd) * 100 : 0,
        maxWeightPct: null,
        marketSession: view.marketSession,
      },
    ],
  };
}

/**
 * The AI-vault part of GET /vaults/:id (archetype ai_liquid): the live engine view of the
 * pilot vault linked to that vaults row. Cached briefly: each read calls Pyth and Koios.
 */
@Injectable()
export class AiVaultViewService {
  private readonly cache = new Map<string, { at: number; block: AiVaultBlock }>();

  constructor(
    @InjectRepository(PilotVault) private readonly pilot: Repository<PilotVault>,
    private readonly vault: PilotVaultService,
    private readonly governance: PilotGovernanceService
  ) {}

  /** Pilot vault ref of a vaults row, or null when the row is not an AI vault. */
  async refByVaultId(vaultId: string): Promise<PilotVaultRef | null> {
    const row = await this.pilot.findOne({ where: { vault_id: vaultId } });
    return row ? toRef(row) : null;
  }

  async block(vaultId: string): Promise<AiVaultBlock | null> {
    const hit = this.cache.get(vaultId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.block;
    const ref = await this.refByVaultId(vaultId);
    if (!ref) return null;
    const m = await this.governance.getMandate(ref).catch(() => null);
    const mandate = m ? { version: m.version, aiEnabled: m.aiEnabled, execution: m.execution } : null;
    try {
      const block = toAiVaultBlock(ref, await this.vault.viewAny(ref), mandate);
      this.cache.set(vaultId, { at: Date.now(), block });
      return block;
    } catch (err) {
      // No live price (Pyth outage, closed market) must not break the vault page, and the in-kind
      // exit needs none: it stays offered when the chain can be read.
      const core = ref.kind === 'basket' ? await this.vault.readCore(ref).catch(() => null) : null;
      return {
        kind: ref.kind,
        slug: ref.slug,
        template: ref.template,
        strategy: ref.strategy,
        status: ref.status,
        navUsd: 0,
        vtPriceUsd: 0,
        vtSupply: '0',
        usdcxHeld: '0',
        stablePct: 0,
        marketOpen: false,
        pausedUntil: 0,
        feeBps: 0,
        canRedeemInKind: core?.approver !== undefined,
        priceTimestampMs: 0,
        assets: [],
        mandate,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
