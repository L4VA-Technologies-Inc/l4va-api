import { Column, Entity, Index, JoinColumn, OneToOne, PrimaryColumn } from 'typeorm';

import type { PilotAction, PilotProposalMode, PilotProposalStatus } from './pilot-governance.types';

import { Proposal } from '@/database/proposal.entity';

/**
 * What an AI vault proposal has on top of the regular `proposal` row (same id). Title, text, dates,
 * the public status, the holder snapshot and the votes live in proposal / snapshot / vote.
 * Read and write it only through AiProposalStore, which keeps both rows in step.
 */
@Entity('ai_proposal')
export class AiProposal {
  @PrimaryColumn({ name: 'proposal_id', type: 'uuid' })
  proposal_id: string;

  @OneToOne(() => Proposal, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'proposal_id' })
  proposal: Proposal;

  /** Key of the vault in the AI engine (ai_mandate, ai_decision_log use it too). */
  @Index('IDX_ai_proposal_vault_script_hash')
  @Column({ name: 'vault_script_hash', type: 'varchar' })
  vault_script_hash: string;

  /** Engine status; proposal.status holds its public counterpart (PUBLIC_STATUS). */
  @Index('IDX_ai_proposal_status')
  @Column({ name: 'status', type: 'varchar', default: 'active' })
  status: PilotProposalStatus;

  @Column({ name: 'mode', type: 'varchar', default: 'vote' })
  mode: PilotProposalMode;

  @Column({ name: 'source', type: 'varchar', default: 'ai' })
  source: 'ai' | 'admin';

  @Column({ name: 'action', type: 'jsonb' })
  action: PilotAction;

  /** Market and vault inputs the AI saw (NAV, prices, reserve). */
  @Column({ name: 'inputs', type: 'jsonb' })
  inputs: Record<string, unknown>;

  /** Rule that fired, with what was observed. */
  @Column({ name: 'trigger', type: 'jsonb', nullable: true })
  trigger: Record<string, unknown> | null;

  /** AI decision that opened it (ai_decision_log.id). */
  @Column({ name: 'decision_id', type: 'uuid', nullable: true })
  decision_id: string | null;

  /** Mandate version the proposal was made under (ai_mandate.version). */
  @Column({ name: 'mandate_version', type: 'int', nullable: true })
  mandate_version: number | null;

  /** Outside VT supply when the proposal opened (quorum base): supply minus our own wallets. */
  @Column({ name: 'supply_at_open', type: 'numeric' })
  supply_at_open: string;

  /** VT held by our own stake keys at open (excluded from voting and quorum). */
  @Column({ name: 'own_vt_at_open', type: 'numeric', default: 0 })
  own_vt_at_open: string;

  @Column({ name: 'yes_weight', type: 'numeric', default: 0 })
  yes_weight: string;

  @Column({ name: 'no_weight', type: 'numeric', default: 0 })
  no_weight: string;

  @Column({ name: 'execution_tx', type: 'varchar', nullable: true })
  execution_tx: string | null;

  /** Upper validity bound of the sent tx: unseen after it = dropped, safe to resend. */
  @Column({ name: 'execution_valid_to', type: 'timestamptz', nullable: true })
  execution_valid_to: Date | null;

  @Column({ name: 'execution_attempts', type: 'int', default: 0 })
  execution_attempts: number;

  @Column({ name: 'error', type: 'text', nullable: true })
  error: string | null;
}
