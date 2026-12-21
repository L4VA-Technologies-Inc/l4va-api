import { Injectable } from '@nestjs/common';

import { BASKET_MIN_LOVELACE } from '../basket/basket-templates';
import { BasketView } from '../basket/basket-vault.service';
import { USDCX_DECIMALS } from '../pilot.constants';
import type { PilotVaultRef } from '../registry/pilot-vault.ref';
import { PilotVaultService, VaultView } from '../vault/pilot-vault.service';

import { isPaused } from './pilot-admin-tx.service';
import { PilotHoldersService } from './pilot-holders.service';

import { VaultSnapshot } from '@/modules/ai-governance/ai-governance.types';

export const PILOT_KIND = 'catalyst-pilot';

export const pythFeedKey = (feedId: number | bigint): string => `pyth:${feedId}`;

/** The pilot vault as the AI governance core sees it. */
@Injectable()
export class PilotSnapshotService {
  constructor(
    private readonly vault: PilotVaultService,
    private readonly holders: PilotHoldersService
  ) {}

  async snapshot(v: PilotVaultRef): Promise<{ snapshot: VaultSnapshot; view: VaultView | BasketView }> {
    if (v.kind === 'basket') return this.basketSnapshot(v);
    const view = await this.vault.view(v);
    const st = view.state;
    const stableUsd = Number(view.usdcxHeld) / 10 ** USDCX_DECIMALS;
    const ozPerUnit = Number(st.unitNum) / Number(st.unitDen);
    const supply = st.vtSupply;
    const own = await this.holders.ownVt(v, st.vtName).catch(() => null);
    const outsideVtPct = own === null || supply <= 0n ? null : (Number(supply - own) / Number(supply)) * 100;
    const r = st.rebalance;
    return {
      view,
      snapshot: {
        navUsd: view.navUsd,
        stableUsd,
        assetUsd: view.navUsd - stableUsd,
        assetPrice: view.priceUsd,
        lotUsd: ozPerUnit * view.priceUsd,
        priceFeed: pythFeedKey(st.priceFeed),
        paused: isPaused(st),
        // Trades only in the regular session (thin markets outside it).
        marketOpen: (view.marketSession ?? '').toLowerCase() === 'regular',
        outsideVtPct,
        lastTradeAtMs: st.lastRebalanceMs > 0n ? Number(st.lastRebalanceMs) : null,
        feeBps: Number(st.feeBps),
        extra: {
          vault: v.name,
          asset: v.asset.label,
          feedUnit: v.asset.feedUnit,
          strategy: v.strategy,
          stable: 'USDCx',
          rwaUnits: Number(view.rwaUnits),
          feedUnitsPerRwaUnit: ozPerUnit,
          vtSupply: supply.toString(),
          ownVt: own === null ? null : own.toString(),
          contractLimits: {
            maxTradePct: Number(r.maxTradeBps) / 100,
            maxSlippagePct: Number(r.maxSlippageBps) / 100,
            minGapHours: Number(r.minGapMs) / 3_600_000,
            minReservePct: Number(r.minReserveBps) / 100,
          },
        },
      },
    };
  }

  /** Basket vault: every asset with its share of NAV; trades go asset by asset. */
  private async basketSnapshot(v: PilotVaultRef): Promise<{ snapshot: VaultSnapshot; view: BasketView }> {
    const view = (await this.vault.viewAny(v)) as BasketView;
    const st = view.state;
    const stableUsd = Number(view.usdcxHeld) / 10 ** USDCX_DECIMALS;
    const supply = st.vtSupply;
    const own = await this.holders.ownVt(v, st.config.vtName).catch(() => null);
    const outsideVtPct = own === null || supply <= 0n ? null : (Number(supply - own) / Number(supply)) * 100;
    const r = st.rebalance;
    const assets = view.assets.map((a, i) => {
      const c = st.config.assets[i];
      // USD value of one base unit (1 lovelace / one token unit).
      const lotUsd = (Number(c.unitNum) / Number(c.unitDen)) * a.priceUsd;
      return {
        key: a.id,
        label: a.label,
        usd: a.valueUsd,
        price: a.priceUsd,
        lotUsd,
        minUsd: c.policy === '' ? Number(BASKET_MIN_LOVELACE) * lotUsd : undefined,
        priceFeed: pythFeedKey(c.feed),
      };
    });
    return {
      view,
      snapshot: {
        navUsd: view.navUsd,
        stableUsd,
        assetUsd: view.navUsd - stableUsd,
        assetPrice: 0,
        lotUsd: Math.min(...assets.map(a => a.lotUsd)),
        priceFeed: assets[0]?.priceFeed ?? '',
        paused: Number(st.pausedUntil) > Date.now(),
        marketOpen: view.marketOpen,
        outsideVtPct,
        lastTradeAtMs: st.lastRebalanceMs > 0n ? Number(st.lastRebalanceMs) : null,
        feeBps: Number(st.feeBps),
        assets,
        extra: {
          vault: v.name,
          basket: v.label,
          strategy: v.strategy,
          stable: 'USDCx',
          weights: Object.fromEntries(
            view.assets.map(a => [a.id, { pct: Math.round(a.weightPct * 100) / 100, capPct: a.maxWeightPct }])
          ),
          vtSupply: supply.toString(),
          ownVt: own === null ? null : own.toString(),
          contractLimits: {
            maxTradePct: Number(r.maxTradeBps) / 100,
            maxSlippagePct: Number(r.maxSlippageBps) / 100,
            minGapHours: Number(r.minGapMs) / 3_600_000,
            minReservePct: Number(r.minReserveBps) / 100,
          },
        },
      },
    };
  }
}
