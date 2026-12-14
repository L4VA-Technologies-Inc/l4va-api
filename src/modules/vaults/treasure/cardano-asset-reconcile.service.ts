import { BlockFrostAPI } from '@blockfrost/blockfrost-js';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { Asset } from '@/database/asset.entity';
import { Vault } from '@/database/vault.entity';

const RECEIPT_SUFFIX = '72656365697074'; // "receipt" in hex: contribution receipts, never tracked as assets

type ReconcileIssue =
  | 'LOCKED_MISSING_IN_VAULT' // DB says LOCKED, the vault script holds less
  | 'EXTRACTED_MISSING_IN_TREASURY' // DB says EXTRACTED, the treasury holds less
  | 'IN_VAULT_UNTRACKED' // vault script holds more than DB has as LOCKED
  | 'IN_TREASURY_UNTRACKED'; // treasury holds more than DB has as EXTRACTED

/**
 * READ-ONLY check that Cardano vault asset statuses in the DB match the chain.
 *
 * Per vault and token unit (policy_id + asset_id) it compares the DB quantity with status LOCKED against the
 * vault script address, and the quantity with status EXTRACTED against the vault's treasury address.
 * Mismatches are only logged (WARN); nothing is written to the DB.
 */
@Injectable()
export class CardanoAssetReconcileService {
  private readonly logger = new Logger(CardanoAssetReconcileService.name);
  private readonly blockfrost: BlockFrostAPI;
  private readonly isMainnet: boolean;
  private running = false;

  constructor(
    @InjectRepository(Vault)
    private readonly vaultRepository: Repository<Vault>,
    @InjectRepository(Asset)
    private readonly assetRepository: Repository<Asset>,
    private readonly configService: ConfigService
  ) {
    this.blockfrost = new BlockFrostAPI({
      projectId: this.configService.get<string>('BLOCKFROST_API_KEY'),
    });
    this.isMainnet = this.configService.get<string>('CARDANO_NETWORK') === 'mainnet';
  }

  @Cron('17 */6 * * *')
  async reconcileCron(): Promise<void> {
    if (!this.isMainnet || this.running) return;
    this.running = true;
    try {
      await this.reconcile();
    } catch (error) {
      this.logger.error(`Cardano asset reconcile failed: ${error.message}`, error.stack);
    } finally {
      this.running = false;
    }
  }

  async reconcile(vaultId?: string): Promise<number> {
    const vaults: {
      id: string;
      name: string;
      vault_status: string;
      contract_address: string;
      treasury_address: string | null;
    }[] = await this.vaultRepository.query(
      `SELECT v.id, v.name, v.vault_status, v.contract_address, tw.treasury_address
         FROM vaults v
         LEFT JOIN vault_treasury_wallets tw ON tw.vault_id = v.id
        WHERE v.contract_address LIKE 'addr1%'
          AND ($1::uuid IS NULL OR v.id = $1::uuid)`,
      [vaultId || null]
    );
    if (vaults.length === 0) return 0;

    const assets: {
      id: string;
      vault_id: string;
      policy_id: string;
      asset_id: string;
      status: string;
      quantity: number;
      name: string | null;
    }[] = await this.assetRepository.query(
      `SELECT id, vault_id, policy_id, asset_id, status, quantity::float8 AS quantity, name
         FROM assets
        WHERE vault_id = ANY($1::uuid[])
          AND deleted = false
          AND type IN ('nft', 'ft')`,
      [vaults.map(v => v.id)]
    );

    let findings = 0;
    let vaultsWithFindings = 0;

    for (const v of vaults) {
      let vaultChain: Map<string, number>;
      let treasuryChain: Map<string, number>;
      try {
        vaultChain = await this.addressBalance(v.contract_address);
        treasuryChain = v.treasury_address ? await this.addressBalance(v.treasury_address) : new Map();
      } catch (error) {
        this.logger.warn(`Reconcile: skipping vault ${v.id}, balance fetch failed: ${error.message}`);
        continue;
      }

      // unit -> status -> quantity
      const byUnit = new Map<string, { qty: Record<string, number>; ids: string[]; name: string }>();
      for (const a of assets.filter(x => x.vault_id === v.id)) {
        const unit = a.policy_id + a.asset_id;
        const e = byUnit.get(unit) || { qty: {}, ids: [], name: a.name || a.asset_id };
        e.qty[a.status] = (e.qty[a.status] || 0) + Number(a.quantity);
        e.ids.push(`${a.id}:${a.status}`);
        byUnit.set(unit, e);
      }

      const before = findings;
      const units = new Set([...byUnit.keys(), ...vaultChain.keys(), ...treasuryChain.keys()]);

      for (const unit of units) {
        if (unit === 'lovelace' || unit.endsWith(RECEIPT_SUFFIX)) continue;

        const e = byUnit.get(unit);
        const dbLocked = e?.qty.locked || 0;
        const dbExtracted = e?.qty.extracted || 0;
        const onVault = vaultChain.get(unit) || 0;
        const onTreasury = treasuryChain.get(unit) || 0;

        const report = (issue: ReconcileIssue, hint: string): void => {
          findings++;
          this.logger.warn(
            `[asset-reconcile] ${issue} vault=${v.id} (${v.name}, ${v.vault_status}) asset=${e?.name || unit} ` +
              `unit=${unit} db=${JSON.stringify(e?.qty || {})} chain={vault:${onVault},treasury:${onTreasury}} ` +
              `ids=[${e?.ids.join(', ') || '-'}] — ${hint}`
          );
        };

        if (dbLocked > onVault) {
          report(
            'LOCKED_MISSING_IN_VAULT',
            onTreasury > 0 ? 'found in treasury: should be EXTRACTED' : 'not in vault nor treasury'
          );
        }
        if (v.treasury_address && dbExtracted > onTreasury) {
          report(
            'EXTRACTED_MISSING_IN_TREASURY',
            onVault > 0 ? 'still in vault: should be LOCKED' : 'not in treasury nor vault'
          );
        }
        if (onVault > dbLocked) {
          report('IN_VAULT_UNTRACKED', e ? 'vault holds it but DB status is not LOCKED' : 'no DB asset row');
        }
        if (v.treasury_address && onTreasury > dbExtracted) {
          report('IN_TREASURY_UNTRACKED', e ? 'treasury holds it but DB status is not EXTRACTED' : 'no DB asset row');
        }
      }

      if (findings > before) vaultsWithFindings++;
    }

    this.logger.log(
      `[asset-reconcile] done: ${vaults.length} Cardano vault(s) checked, ` +
        `${findings} mismatch(es) in ${vaultsWithFindings} vault(s)`
    );
    return findings;
  }

  /** unit -> quantity held at the address; an address that never received anything (404) is empty. */
  private async addressBalance(address: string): Promise<Map<string, number>> {
    const balance = new Map<string, number>();
    try {
      const info = await this.blockfrost.addresses(address);
      for (const a of info.amount) {
        balance.set(a.unit, Number(a.quantity));
      }
    } catch (error) {
      if (error?.status_code !== 404) throw error;
    }
    return balance;
  }
}
