import { VaultArchetype } from '@/types/index-vault.types';
import { ChainType } from '@/types/vault.types';

export type SpecChain = ChainType.cardano | ChainType.robinhood;
export type SpecNetwork = 'preprod' | 'mainnet';

export type VaultFieldType = 'string' | 'number' | 'integer' | 'boolean' | 'enum' | 'enumArray';

/** Machine-readable counterpart of `requiredWhen`, evaluated by the launch validator. */
/** Archetypes the vault creation flow can make. AI vaults (ai_liquid) come from the pilot deploy script only. */
export type CreatableArchetype = Exclude<VaultArchetype, VaultArchetype.ai_liquid>;

export interface FieldCondition {
  field: string;
  equals: string | number | boolean;
}

export interface VaultFieldSpec {
  type: VaultFieldType;
  /** Create-vault wizard step the field belongs to. */
  step: 1 | 2 | 3 | 4;
  description: string;
  /** `false` means the model must never emit this field (images, whitelists, ids). */
  aiEditable: boolean;
  required?: boolean;
  /** Human-readable condition rendered into the prompt when the field is conditionally required. */
  requiredWhen?: string;
  /** Field is required only when every condition holds (AND). Machine-readable `requiredWhen`. */
  requiredIf?: readonly FieldCondition[];
  /** Field is not part of this vault at all when any condition holds (OR) — never reported missing. */
  notApplicableIf?: readonly FieldCondition[];
  unit?: string;
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  values?: readonly string[];
  default?: string | number | boolean | null;
  /** Name the UI shows for this field. The assistant maps what the user says onto it. */
  label?: string;
  /** One-line explanation shown as the UI tooltip; the assistant reads the same text. */
  hint?: string;
  /**
   * Feature switched off on this chain (by the spec or by config). The field is fixed at
   * `default`, hidden in the UI, never required and never editable by the assistant.
   */
  disabled?: boolean;
}

export type VaultFieldOverride = Partial<VaultFieldSpec>;

/**
 * Config-driven spec overrides, per chain, from system settings (`vault_spec_overrides`, editable
 * without a deploy). `all` applies to every chain before the chain's own entry. Example:
 *   { "robinhood": { "minAcquireThreshold": { "min": 0.05, "required": true } },
 *     "all": { "allowAcquireExpansion": { "disabled": true, "default": false } } }
 */
export type VaultSpecOverrides = Partial<Record<SpecChain | 'all', Record<string, VaultFieldOverride>>>;

export interface ChainProfile {
  currency: string;
  assetIdentifier: string;
  fields?: Record<string, VaultFieldOverride>;
  rules?: string[];
}

/**
 * What changes when the vault is of a given archetype. An index-weighted vault
 * raises native only and buys a basket, so several fields it shares with a
 * standard vault are fixed rather than chosen.
 */
export interface ArchetypeProfile {
  /** One line naming the product, rendered into the prompt's context block. */
  summary: string;
  fields?: Record<string, VaultFieldOverride>;
  rules?: string[];
}

export interface VaultCreationSpec {
  /** Bump whenever fields or bounds change so clients can detect a stale cache. */
  version: string;
  rules: string[];
  fields: Record<string, VaultFieldSpec>;
  networkOverrides: Record<SpecNetwork, Record<string, VaultFieldOverride>>;
  chainProfiles: Record<SpecChain, ChainProfile>;
  archetypeProfiles: Record<CreatableArchetype, ArchetypeProfile>;
}

export interface ResolvedVaultCreationSpec {
  version: string;
  chain: SpecChain;
  network: SpecNetwork;
  /** The only vault type this chain currently offers; the assistant never picks it. */
  archetype: VaultArchetype;
  archetypeSummary: string;
  currency: string;
  assetIdentifier: string;
  rules: string[];
  fields: Record<string, VaultFieldSpec>;
}
