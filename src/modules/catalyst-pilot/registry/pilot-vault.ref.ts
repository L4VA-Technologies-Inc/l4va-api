import { RwaAssetPreset, VAULT_TEMPLATES, VaultStrategyId, rwaAsset } from '../vault/vault-templates';

import { PilotVault, PilotVaultStatus } from './pilot-vault.entity';

/** What every service needs to know about one vault instance. */
export interface PilotVaultRef {
  id: string;
  slug: string;
  name: string;
  assetId: string;
  asset: RwaAssetPreset;
  template: string;
  strategy: VaultStrategyId;
  scriptHash: string;
  scriptAddress: string;
  refScript: string;
  status: PilotVaultStatus;
}

export function toRef(row: PilotVault): PilotVaultRef {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    assetId: row.asset_id,
    asset: rwaAsset(row.asset_id),
    template: row.template,
    strategy: row.strategy as VaultStrategyId,
    scriptHash: row.script_hash,
    scriptAddress: row.script_address,
    refScript: row.ref_script,
    status: row.status,
  };
}

/** Public shape (no bigint). */
export function publicRef(v: PilotVaultRef): Record<string, unknown> {
  return {
    id: v.id,
    slug: v.slug,
    name: v.name,
    assetId: v.assetId,
    assetLabel: v.asset.label,
    feedId: v.asset.feedId,
    feedUnit: v.asset.feedUnit,
    strategy: v.strategy,
    template: v.template,
    /** ADA vault (ada_vault.ak): asset amounts (rwaUnits, rebalance units) are lovelace. */
    holdsAda: VAULT_TEMPLATES[v.asset.template].holdsAda,
    scriptHash: v.scriptHash,
    scriptAddress: v.scriptAddress,
    status: v.status,
  };
}
