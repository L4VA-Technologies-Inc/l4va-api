import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, IsNull, Repository } from 'typeorm';

import { BASKET_TEMPLATE, vaultBasket } from '../basket/basket-templates';
import { pilotEnabled } from '../pilot-enabled';
import { PilotVaultService } from '../vault/pilot-vault.service';
import { rwaAsset } from '../vault/vault-templates';

import { PilotVault } from './pilot-vault.entity';
import { PilotVaultRef, toRef } from './pilot-vault.ref';

import { Vault } from '@/database/vault.entity';
import { VaultArchetype } from '@/types/index-vault.types';
import { ChainType, VaultPrivacy, VaultStatus, VaultType } from '@/types/vault.types';

/** VT decimals of every pilot vault (initial VT = NAV x 1e6). */
const VT_DECIMALS = 6;

/** Hex asset name -> text ticker (VT names are ASCII). */
export const vtTicker = (hex: string): string => Buffer.from(hex, 'hex').toString('utf8');

/**
 * The `vaults` row of a pilot vault: its public identity (/vaults/:id, lists, governance), as
 * planned in catalyst-pilot/18-ai-vaults-as-regular-vaults.md. The engine stays in
 * catalyst_pilot_vault (vault_id points here). Pure: no I/O.
 */
export function aiVaultFields(row: PilotVault, vtNameHex: string): Partial<Vault> {
  const isBasket = row.template === BASKET_TEMPLATE;
  const label = isBasket ? vaultBasket(row.asset_id, row.manifest).label : rwaAsset(row.asset_id).label;
  return {
    name: row.name,
    description: isBasket
      ? `AI-managed basket (${label}) and USDCx. Buy and redeem at NAV priced on chain by Pyth.`
      : `AI-managed ${label} and USDCx vault. Buy and redeem at NAV priced on chain by Pyth.`,
    type: isBasket ? VaultType.multi : VaultType.single,
    privacy: VaultPrivacy.public,
    chain_type: ChainType.cardano,
    vault_archetype: VaultArchetype.ai_liquid,
    vault_status: VaultStatus.live,
    policy_id: row.script_hash,
    script_hash: row.script_hash,
    contract_address: row.script_address,
    vault_token_ticker: vtTicker(vtNameHex),
    ft_token_decimals: VT_DECIMALS,
  };
}

/** NAV (USD) and VT supply (whole VT) -> the vaults columns lists and stats read. Pure. */
export function marketFields(navUsd: number, supply: number, adaUsd: number): Partial<Vault> {
  return {
    total_assets_cost_usd: navUsd,
    total_assets_cost_ada: navUsd / adaUsd,
    vt_price: supply > 0 ? navUsd / supply / adaUsd : 0,
    ft_token_supply: supply,
    last_valuation_update: new Date(),
  };
}

/**
 * Keeps one `vaults` row per pilot vault: created at registration (same DB transaction),
 * backfilled at boot for vaults registered before, and refreshed with NAV / VT price.
 */
@Injectable()
export class AiVaultSyncService implements OnApplicationBootstrap {
  private readonly logger = new Logger(AiVaultSyncService.name);

  constructor(
    @InjectRepository(PilotVault) private readonly pilot: Repository<PilotVault>,
    @InjectRepository(Vault) private readonly vaults: Repository<Vault>,
    private readonly vault: PilotVaultService
  ) {}

  /** Creates (or updates) the vaults row of `row` inside `em`; returns its id. */
  async ensureVaultRow(em: EntityManager, row: PilotVault, vtNameHex: string): Promise<string> {
    const fields = aiVaultFields(row, vtNameHex);
    if (row.vault_id) {
      await em.update(Vault, { id: row.vault_id }, fields);
      return row.vault_id;
    }
    const saved = await em.save(Vault, em.create(Vault, fields));
    await em.update(PilotVault, { id: row.id }, { vault_id: saved.id });
    row.vault_id = saved.id;
    return saved.id;
  }

  /** Pilot vaults registered before this existed get their vaults row. Idempotent. */
  async onApplicationBootstrap(): Promise<void> {
    if (!pilotEnabled() || process.env.CATALYST_AI_VAULT_SYNC === 'off') return;
    const missing = await this.pilot.find({ where: { vault_id: IsNull() } }).catch(() => []);
    for (const row of missing) {
      try {
        const vtName = (await this.vault.readCore(toRef(row))).vtName;
        await this.pilot.manager.transaction(em => this.ensureVaultRow(em, row, vtName));
        this.logger.log(`AI vault ${row.slug}: vaults row ${row.vault_id}`);
      } catch (err) {
        // Retired / unreadable treasuries stay without a row; the next boot retries.
        this.logger.warn(`AI vault ${row.slug}: no vaults row yet (${err instanceof Error ? err.message : err})`);
      }
    }
  }

  /**
   * NAV and VT price into the vaults row, for lists, sorting and stats. Cardano vaults keep
   * `vt_price` in ADA (the API multiplies by ADA/USD for display), so it is converted here.
   */
  async syncMarket(v: PilotVaultRef, adaUsd: number): Promise<void> {
    if (!v.vaultId || !(adaUsd > 0)) return;
    const view = await this.vault.viewAny(v);
    const supply = Number(view.state.vtSupply) / 10 ** VT_DECIMALS;
    await this.vaults.update({ id: v.vaultId }, marketFields(view.navUsd, supply, adaUsd));
  }
}
