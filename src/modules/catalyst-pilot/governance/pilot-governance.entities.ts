import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

import type { MandateInput } from '@/modules/ai-governance/ai-governance.service';

/**
 * Market actions the pilot vault executes on chain: `Admin` (pause, fee) or the v4
 * `Rebalance` (RWA <-> USDCx with the counterparty, priced by Pyth).
 * `units` is a whole number of RWA units, as a string (bigint-safe JSON).
 */
export type PilotMarketAction =
  | { type: 'pause'; hours?: number }
  | { type: 'unpause' }
  | { type: 'set_fee'; feeBps: number }
  | {
      type: 'rebalance';
      side: 'buy' | 'sell';
      units: string;
      ruleId?: string;
      estimatedUsd?: number;
      /** Basket vaults: position of the traded asset in the basket and its key (e.g. "gold"). */
      asset?: number;
      assetKey?: string;
    };

/** Governance action: holders approve a new mandate (the envelope the AI works in). Off chain. */
export type PilotMandateAction = { type: 'mandate'; mandate: MandateInput };

export type PilotAction = PilotMarketAction | PilotMandateAction;

export type PilotActionType = PilotAction['type'];

/** Actions a mandate can permit (the mandate change itself is always a holder vote). */
export const PILOT_ACTIONS: PilotMarketAction['type'][] = ['pause', 'unpause', 'set_fee', 'rebalance'];

/** vote: quorum + majority "yes"; veto: passes unless "no" reaches the mandate's veto threshold. */
export type PilotProposalMode = 'vote' | 'veto';

/**
 * submitted = passed and sent, waiting to be seen on chain; executed = on chain;
 * expired = passed, but the trigger no longer held (or the trade broke a limit) when due.
 */
export type PilotProposalStatus = 'active' | 'passed' | 'rejected' | 'submitted' | 'executed' | 'failed' | 'expired';

@Entity('catalyst_pilot_proposal')
export class PilotProposal {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'varchar' })
  vault_script_hash: string;

  @Column({ type: 'jsonb' })
  action: PilotAction;

  @Column({ type: 'text' })
  rationale: string;

  /** Market and vault inputs the AI saw (NAV, prices, reserve). */
  @Column({ type: 'jsonb' })
  inputs: Record<string, unknown>;

  @Column({ type: 'varchar', default: 'ai' })
  source: 'ai' | 'admin';

  @Index()
  @Column({ type: 'varchar', default: 'active' })
  status: PilotProposalStatus;

  @Column({ type: 'timestamptz' })
  voting_ends_at: Date;

  /** Outside VT supply when the proposal opened (quorum base): supply minus our own wallets. */
  @Column({ type: 'numeric' })
  supply_at_open: string;

  /** VT held by our own stake keys at open (excluded from voting and quorum). */
  @Column({ type: 'numeric', default: 0 })
  own_vt_at_open: string;

  /** VT per stake key when the proposal opened; a vote counts at most this (null = legacy). */
  @Column({ type: 'jsonb', nullable: true })
  holder_snapshot: Record<string, string> | null;

  @Column({ type: 'varchar', default: 'vote' })
  mode: PilotProposalMode;

  /** Mandate version the proposal was made under (ai_mandate.version). */
  @Column({ type: 'int', nullable: true })
  mandate_version: number | null;

  /** AI decision that opened it (ai_decision_log.id). */
  @Column({ type: 'uuid', nullable: true })
  decision_id: string | null;

  /** Rule that fired, with what was observed. */
  @Column({ type: 'jsonb', nullable: true })
  trigger: Record<string, unknown> | null;

  @Column({ type: 'numeric', default: 0 })
  yes_weight: string;

  @Column({ type: 'numeric', default: 0 })
  no_weight: string;

  @Column({ type: 'varchar', nullable: true })
  execution_tx: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  executed_at: Date | null;

  /** Upper validity bound of the sent tx: unseen after it = dropped, safe to resend. */
  @Column({ type: 'timestamptz', nullable: true })
  execution_valid_to: Date | null;

  @Column({ type: 'int', default: 0 })
  execution_attempts: number;

  @Column({ type: 'text', nullable: true })
  error: string | null;

  @CreateDateColumn()
  created_at: Date;
}

@Entity('catalyst_pilot_vote')
@Index(['proposal_id', 'stake_address'], { unique: true })
export class PilotVote {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  proposal_id: string;

  @Column({ type: 'varchar' })
  stake_address: string;

  @Column({ type: 'varchar' })
  user_id: string;

  @Column({ type: 'boolean' })
  support: boolean;

  /** VT held by the stake key when voting, base units. */
  @Column({ type: 'numeric' })
  weight: string;

  @CreateDateColumn()
  created_at: Date;
}
