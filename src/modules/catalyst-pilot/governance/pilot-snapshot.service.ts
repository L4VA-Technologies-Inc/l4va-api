import { Injectable } from '@nestjs/common';

import { PilotConfigService } from '../pilot-config.service';
import { USDCX_DECIMALS } from '../pilot.constants';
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
    private readonly cfg: PilotConfigService,
    private readonly vault: PilotVaultService,
    private readonly holders: PilotHoldersService
  ) {}

  get ref(): string {
    return this.cfg.vaultScriptHash;
  }

  async snapshot(): Promise<{ snapshot: VaultSnapshot; view: VaultView }> {
    const view = await this.vault.view();
    const st = view.state;
    const stableUsd = Number(view.usdcxHeld) / 10 ** USDCX_DECIMALS;
    const ozPerUnit = Number(st.ozNum) / Number(st.ozDen);
    const supply = st.vtSupply;
    const own = await this.holders.ownVt(st.vtName).catch(() => null);
    const outsideVtPct = own === null || supply <= 0n ? null : (Number(supply - own) / Number(supply)) * 100;
    const r = st.rebalance;
    return {
      view,
      snapshot: {
        navUsd: view.navUsd,
        stableUsd,
        assetUsd: view.navUsd - stableUsd,
        assetPrice: view.xagUsd,
        lotUsd: ozPerUnit * view.xagUsd,
        priceFeed: pythFeedKey(st.xagFeed),
        paused: isPaused(st),
        // Trades only in the regular session (thin markets outside it).
        marketOpen: (view.marketSession ?? '').toLowerCase() === 'regular',
        outsideVtPct,
        lastTradeAtMs: st.lastRebalanceMs > 0n ? Number(st.lastRebalanceMs) : null,
        feeBps: Number(st.feeBps),
        extra: {
          asset: 'silver (XAG)',
          stable: 'USDCx',
          silverUnits: Number(view.silverUnits),
          ouncesPerUnit: ozPerUnit,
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
