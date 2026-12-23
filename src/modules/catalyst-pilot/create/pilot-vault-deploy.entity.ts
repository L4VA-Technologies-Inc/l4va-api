import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export type PilotVaultDeployStatus = 'running' | 'failed' | 'done';

/** One vault being created from the admin form: what was asked, how far it got. */
@Entity('catalyst_pilot_vault_deploy')
export class PilotVaultDeploy {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** CreateVaultInput, as checked. */
  @Column({ type: 'jsonb' })
  input: Record<string, unknown>;

  /** Deploy manifest: every finished step (BasketManifest). */
  @Column({ type: 'jsonb' })
  manifest: Record<string, unknown>;

  @Column({ type: 'varchar', default: 'running' })
  status: PilotVaultDeployStatus;

  @Column({ type: 'text', nullable: true })
  error: string | null;

  /** Slug of the registered vault, once done. */
  @Column({ type: 'varchar', nullable: true })
  slug: string | null;

  /** Wallet (stake address) that asked for it, or "service". */
  @Column({ type: 'varchar' })
  created_by: string;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at: Date;

  /** Also the heartbeat of a running deploy. */
  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at: Date;
}
