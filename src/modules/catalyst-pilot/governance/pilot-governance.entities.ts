import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** Actions the pilot vault admin path can execute on chain (liquid_vault.ak `Admin`). */
export type PilotAction = { type: 'pause'; hours?: number } | { type: 'unpause' } | { type: 'set_fee'; feeBps: number };

export type PilotActionType = PilotAction['type'];

export interface StrategyLimits {
  /** Upper bound the AI may propose for the fee (<= 500, the contract cap). */
  maxFeeBps: number;
  minFeeBps: number;
  /** Below this USDCx share of NAV, redeems may run dry: AI should consider raising the fee. */
  minUsdcxReservePct: number;
  /** A silver move larger than this (since the last proposal) is a reason to pause. */
  pauseOnMovePct: number;
}

/** Vault strategy mandate: what the AI may propose. One row per pilot vault script hash. */
@Entity('catalyst_pilot_strategy')
export class PilotStrategy {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index({ unique: true })
  @Column({ type: 'varchar' })
  vault_script_hash: string;

  @Column({ type: 'text' })
  objectives: string;

  @Column({ type: 'jsonb' })
  limits: StrategyLimits;

  @Column({ type: 'jsonb' })
  permitted_actions: PilotActionType[];

  /** Voting period for AI proposals, hours. */
  @Column({ type: 'int', default: 24 })
  voting_hours: number;

  /** Share of VT supply that must vote for a result to count, percent. */
  @Column({ type: 'numeric', default: 10 })
  quorum_pct: string;

  @UpdateDateColumn()
  updated_at: Date;
}

export type PilotProposalStatus = 'active' | 'passed' | 'rejected' | 'executed' | 'failed';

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

  /** VT supply when the proposal opened (quorum base), base units. */
  @Column({ type: 'numeric' })
  supply_at_open: string;

  @Column({ type: 'numeric', default: 0 })
  yes_weight: string;

  @Column({ type: 'numeric', default: 0 })
  no_weight: string;

  @Column({ type: 'varchar', nullable: true })
  execution_tx: string | null;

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
