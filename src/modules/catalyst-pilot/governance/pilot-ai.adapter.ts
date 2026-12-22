import { Injectable, OnModuleInit } from '@nestjs/common';

import { pilotEnabled } from '../pilot-enabled';
import { PilotVaultRegistryService } from '../registry/pilot-vault-registry.service';
import { PilotVaultService } from '../vault/pilot-vault.service';

import { MAX_FEE_BPS, MAX_PAUSE_MS } from './pilot-admin-tx.service';
import { PilotMarketAction as PilotAction } from './pilot-governance.entities';
import { PilotGovernanceService } from './pilot-governance.service';
import { PILOT_KIND, PilotSnapshotService } from './pilot-snapshot.service';

import { AiGovernanceService } from '@/modules/ai-governance/ai-governance.service';
import {
  ActionSpec,
  AiAction,
  MandateView,
  ProposeContext,
  VaultAdapter,
  VaultSnapshot,
} from '@/modules/ai-governance/ai-governance.types';

const MAX_PAUSE_HOURS = Number(MAX_PAUSE_MS / 3_600_000n);

/**
 * Pure part of validation: turns the AI's generic answer into a pilot action
 * or throws with a reason holders can read. Contract limits for trades are
 * checked afterwards against the live treasury (previewRebalance).
 */
export function toPilotAction(a: AiAction, mandate: MandateView, s: VaultSnapshot): PilotAction {
  switch (a.type) {
    case 'pause': {
      if (s.paused) throw new Error('already paused');
      const hours = a.hours ?? 72;
      if (!Number.isInteger(hours) || hours < 1 || hours > MAX_PAUSE_HOURS)
        throw new Error(`pause must be 1-${MAX_PAUSE_HOURS} h`);
      return { type: 'pause', hours };
    }
    case 'unpause':
      if (!s.paused) throw new Error('not paused');
      return { type: 'unpause' };
    case 'set_fee': {
      const fee = Number(a.feeBps);
      const max = Math.min(mandate.limits.maxFeeBps, MAX_FEE_BPS);
      if (!Number.isInteger(fee) || fee < mandate.limits.minFeeBps || fee > max) {
        throw new Error(`fee ${a.feeBps} bps outside the mandate limits`);
      }
      if (fee === s.feeBps) throw new Error('fee unchanged');
      return { type: 'set_fee', feeBps: fee };
    }
    case 'rebalance': {
      if (a.side !== 'buy' && a.side !== 'sell') throw new Error('rebalance needs a side');
      const usd = Number(a.amountUsd);
      if (!(usd > 0)) throw new Error('rebalance needs a positive size');
      // Basket vaults: the asset comes from the trigger (set by the core, never by the model).
      let index: number | undefined;
      let lotUsd = s.lotUsd;
      if (s.assets) {
        index = s.assets.findIndex(x => x.key === a.asset);
        if (index < 0) throw new Error(`basket rebalance names no basket asset (${a.asset ?? 'none'})`);
        lotUsd = s.assets[index].lotUsd;
      }
      if (!(lotUsd > 0)) throw new Error('no price for the vault asset');
      // Assets move in whole base units: round down so the size never exceeds what the AI chose.
      const units = Math.floor(usd / lotUsd + 1e-9);
      if (units < 1)
        throw new Error(`size ${usd.toFixed(2)} USD is below one vault asset unit (${lotUsd.toFixed(2)} USD)`);
      return {
        type: 'rebalance',
        side: a.side,
        units: String(units),
        ruleId: a.ruleId,
        estimatedUsd: Math.round(units * lotUsd * 100) / 100,
        ...(index === undefined ? {} : { asset: index, assetKey: a.asset }),
      };
    }
    default:
      throw new Error(`unknown action ${a.type}`);
  }
}

/** Catalyst pilot vault in the AI governance core. */
@Injectable()
export class PilotAiAdapter implements VaultAdapter<PilotAction>, OnModuleInit {
  readonly kind = PILOT_KIND;

  constructor(
    private readonly ai: AiGovernanceService,
    private readonly snapshots: PilotSnapshotService,
    private readonly registry: PilotVaultRegistryService,
    private readonly vault: PilotVaultService,
    private readonly governance: PilotGovernanceService
  ) {}

  onModuleInit(): void {
    // Not registered = the AI schedule skips every pilot mandate.
    if (pilotEnabled()) this.ai.register(this);
  }

  /** Asset label per vault, remembered by snapshot(): the core asks for it before the catalog. */
  private readonly labels = new Map<string, string>();
  /** Basket vaults seen by snapshot(). */
  private readonly baskets = new Set<string>();

  async snapshot(ref: string): Promise<VaultSnapshot> {
    const v = await this.registry.byScriptHash(ref);
    this.labels.set(ref, v.label);
    if (v.kind === 'basket') this.baskets.add(ref);
    return (await this.snapshots.snapshot(v)).snapshot;
  }

  actionCatalog(ref: string): ActionSpec[] {
    const a = this.labels.get(ref) ?? 'the vault asset';
    if (this.baskets.has(ref)) {
      return [
        {
          type: 'rebalance',
          description:
            `Swap one asset of the ${a} basket and USDCx with the counterparty at the Pyth mid price. The asset is ` +
            'the one named by the trigger. side "buy" = the vault buys it with USDCx, "sell" = sells it for USDCx. ' +
            'amount_usd = trade size, at most the trigger maxTradeUsd.',
        },
      ];
    }
    return [
      {
        type: 'rebalance',
        description:
          `Swap ${a} and USDCx with the counterparty at the Pyth mid price. side "buy" = the vault buys ${a} ` +
          `with USDCx, "sell" = sells ${a} for USDCx. amount_usd = trade size; it is rounded down to whole ` +
          'token units. Only in answer to a trigger, at most its maxTradeUsd.',
      },
      {
        type: 'pause',
        description: 'Pause buy, redeem and rebalance for `hours` (1-168), e.g. in a disorderly market.',
      },
      { type: 'unpause', description: 'End an active pause early.' },
      { type: 'set_fee', description: 'Change the buy/redeem fee to `fee_bps`, within the mandate fee limits.' },
    ];
  }

  async validate(ref: string, a: AiAction, mandate: MandateView, s: VaultSnapshot): Promise<PilotAction> {
    const action = toPilotAction(a, mandate, s);
    if (action.type === 'rebalance') {
      // Exactly what the contract will check, on the live treasury.
      await this.vault.previewRebalance(
        await this.registry.byScriptHash(ref),
        action.side,
        BigInt(action.units),
        0n,
        action.asset
      );
    }
    return action;
  }

  async propose(ref: string, action: PilotAction, rationale: string, ctx: ProposeContext): Promise<string> {
    const v = await this.registry.byScriptHash(ref);
    return (await this.governance.openAiProposal(v, action, rationale, ctx)).id;
  }

  hasOpenProposal(ref: string): Promise<boolean> {
    return this.governance.hasOpen({ scriptHash: ref });
  }
}
