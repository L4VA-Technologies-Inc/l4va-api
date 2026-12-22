import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export type PilotVaultStatus = 'active' | 'hidden' | 'retired';

/**
 * One deployed instance of a curated vault template (liquid_vault.ak, own seed ->
 * own script hash / VT policy / treasury). Rows are added by an admin after the
 * deploy script ran; the API checks the on-chain datum against the asset registry.
 */
@Entity('catalyst_pilot_vault')
export class PilotVault {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** URL key, e.g. "gold-rotation". */
  @Column({ type: 'varchar', unique: true })
  slug: string;

  @Column({ type: 'varchar' })
  name: string;

  /** Key of RWA_ASSETS (vault-templates.ts). */
  @Column({ type: 'varchar' })
  asset_id: string;

  /** Key of VAULT_TEMPLATES. */
  @Column({ type: 'varchar' })
  template: string;

  /** 'rotation' | 'macro_rotation'. */
  @Column({ type: 'varchar', default: 'rotation' })
  strategy: string;

  /** Validator hash = VT policy id. */
  @Column({ type: 'varchar', unique: true })
  script_hash: string;

  @Column({ type: 'varchar' })
  script_address: string;

  /** UTxO with the validator as reference script, "txHash#index". */
  @Column({ type: 'varchar' })
  ref_script: string;

  /** active: listed and tradable; hidden: tradable by link, not listed; retired: read only. */
  @Column({ type: 'varchar', default: 'active' })
  status: PilotVaultStatus;

  /** Display order in the list (lower first). */
  @Column({ type: 'int', default: 100 })
  sort: number;

  /** The vaults row that is this vault's public identity (/vaults/:id, lists, governance). */
  @Column({ type: 'uuid', nullable: true, unique: true })
  vault_id: string | null;

  /** Deploy manifest as printed by deploy-pilot-vault.ts (seed, init tx, ...). */
  @Column({ type: 'jsonb', nullable: true })
  manifest: Record<string, unknown> | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at: Date;
}
