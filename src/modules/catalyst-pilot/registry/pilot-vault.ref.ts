import { BASKET_TEMPLATE, BasketPreset, basketAssetPresets, vaultBasket } from '../basket/basket-templates';
import { RwaAssetPreset, VAULT_TEMPLATES, VaultStrategyId, rwaAsset } from '../vault/vault-templates';

import { PilotVault, PilotVaultStatus } from './pilot-vault.entity';

export type BasketScriptKey = 'mint' | 'treasury' | 'trade' | 'rebalance' | 'admin';

/** What every service needs to know about one vault instance. */
export interface PilotVaultRef {
  id: string;
  slug: string;
  name: string;
  /** single: one asset + USDCx (liquid_vault / ada_vault); basket: several assets + USDCx (basket_vault, V6). */
  kind: 'single' | 'basket';
  /** RWA_ASSETS id (single) or BASKETS id (basket). */
  assetId: string;
  /** Single: the vault asset. Basket: its first asset (display fallback only; use `assets`). */
  asset: RwaAssetPreset;
  /** Every asset the vault holds, in datum order. */
  assets: RwaAssetPreset[];
  /** What the vault holds, for people: the asset's label or the basket's. */
  label: string;
  basket?: BasketPreset;
  template: string;
  strategy: VaultStrategyId;
  /** VT policy id (single: the validator hash; basket: the mint policy). */
  scriptHash: string;
  /** Treasury address. */
  scriptAddress: string;
  /** Reference script UTxO of the validator (single) or of the mint policy (basket). */
  refScript: string;
  /** The vaults row (public identity: /vaults/:id, lists, governance); null until synced. */
  vaultId: string | null;
  /** Basket only: script hashes and reference script UTxOs, from the deploy manifest. */
  basketScripts?: Record<BasketScriptKey, string>;
  basketRefs?: Record<BasketScriptKey, string>;
  status: PilotVaultStatus;
}

export function toRef(row: PilotVault): PilotVaultRef {
  const common = {
    id: row.id,
    slug: row.slug,
    name: row.name,
    assetId: row.asset_id,
    template: row.template,
    strategy: row.strategy as VaultStrategyId,
    scriptHash: row.script_hash,
    scriptAddress: row.script_address,
    refScript: row.ref_script,
    status: row.status,
    vaultId: row.vault_id ?? null,
  };
  if (row.template === BASKET_TEMPLATE) {
    const basket = vaultBasket(row.asset_id, row.manifest);
    const assets = basketAssetPresets(basket);
    const m = (row.manifest ?? {}) as {
      scripts?: Record<BasketScriptKey, string>;
      refs?: Record<BasketScriptKey, string>;
    };
    return {
      ...common,
      kind: 'basket',
      asset: assets[0],
      assets,
      label: basket.label,
      basket,
      basketScripts: m.scripts,
      basketRefs: m.refs,
    };
  }
  const asset = rwaAsset(row.asset_id);
  return { ...common, kind: 'single', asset, assets: [asset], label: asset.label };
}

/** Public shape (no bigint). */
export function publicRef(v: PilotVaultRef): Record<string, unknown> {
  return {
    id: v.id,
    slug: v.slug,
    name: v.name,
    kind: v.kind,
    assetId: v.assetId,
    assetLabel: v.label,
    feedId: v.asset.feedId,
    feedUnit: v.kind === 'basket' ? 'basket' : v.asset.feedUnit,
    assets: v.assets.map(a => ({ id: a.id, label: a.label, feedId: a.feedId, feedUnit: a.feedUnit })),
    strategy: v.strategy,
    template: v.template,
    /** ADA vault (ada_vault.ak): asset amounts (rwaUnits, rebalance units) are lovelace. */
    holdsAda: v.kind === 'single' && VAULT_TEMPLATES[v.asset.template].holdsAda,
    scriptHash: v.scriptHash,
    scriptAddress: v.scriptAddress,
    status: v.status,
    /** The regular vault page is /vaults/:vaultId (null until the vaults row exists). */
    vaultId: v.vaultId,
  };
}
