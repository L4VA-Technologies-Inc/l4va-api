import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export enum ExpansionScheduleStatus {
  active = 'active',
  paused = 'paused',
  finished = 'finished',
  cancelled = 'cancelled',
}

/**
 * Recurring acquire expansion of a Robinhood index vault. Approved once by an ACQUIRE_EXPANSION
 * proposal with `recurring` set; that proposal's `acquireExpansion` metadata (duration, max ETH,
 * NAV pricing) applies to every round. The first round opens when the proposal executes;
 * RecurringExpansionService opens the next ones every `interval_hours` while the vault is locked.
 */
@Entity('vault_expansion_schedules')
@Index('IDX_vault_expansion_schedules_vault_active', ['vaultId'], {
  unique: true,
  where: `"status" IN ('active', 'paused')`,
})
export class VaultExpansionSchedule {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'vault_id', type: 'uuid' })
  vaultId: string;

  /** The ACQUIRE_EXPANSION proposal that approved the series. */
  @Column({ name: 'proposal_id', type: 'uuid' })
  proposalId: string;

  @Column({ type: 'enum', enum: ExpansionScheduleStatus, default: ExpansionScheduleStatus.active })
  status: ExpansionScheduleStatus;

  /** Time between round starts, in hours. */
  @Column({ name: 'interval_hours', type: 'int' })
  intervalHours: number;

  /** Rounds in the series, the first included; null = until stopped. */
  @Column({ name: 'max_rounds', type: 'int', nullable: true })
  maxRounds: number | null;

  @Column({ name: 'rounds_opened', type: 'int', default: 0 })
  roundsOpened: number;

  @Column({ name: 'next_run_at', type: 'timestamptz', nullable: true })
  nextRunAt: Date | null;

  @Column({ name: 'last_cycle_id', type: 'varchar', length: 78, nullable: true })
  lastCycleId: string | null;

  /** Why the last attempt to open a round did not go through; cleared on success. */
  @Column({ name: 'last_error', type: 'text', nullable: true })
  lastError: string | null;

  /** The STOP_RECURRING_EXPANSION proposal that ended the series, when one did. */
  @Column({ name: 'stopped_by_proposal_id', type: 'uuid', nullable: true })
  stoppedByProposalId: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
