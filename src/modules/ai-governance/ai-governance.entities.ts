import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

import { MandateLimits, MandateRule } from './ai-governance.types';

/**
 * Vault mandate. Every change is a new row (version + 1); the highest version
 * is in force. Proposals store the version they were made under.
 */
@Entity('ai_mandate')
@Index(['vault_kind', 'vault_ref', 'version'], { unique: true })
export class AiMandate {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Adapter kind, e.g. "catalyst-pilot". */
  @Column({ type: 'varchar' })
  vault_kind: string;

  /** Vault id inside the kind (pilot: script hash). */
  @Column({ type: 'varchar' })
  vault_ref: string;

  @Column({ type: 'int' })
  version: number;

  @Column({ type: 'text' })
  objectives: string;

  @Column({ type: 'jsonb' })
  rules: MandateRule[];

  @Column({ type: 'jsonb' })
  limits: MandateLimits;

  @Column({ type: 'jsonb' })
  permitted_actions: string[];

  @Column({ type: 'int', default: 24 })
  voting_hours: number;

  @Column({ type: 'numeric', default: 10 })
  quorum_pct: string;

  /** Scheduled AI runs are on. Manual runs work either way. */
  @Column({ type: 'boolean', default: false })
  ai_enabled: boolean;

  /**
   * vote: every action needs a holder vote (quorum + majority).
   * auto: actions inside this mandate execute after a veto window unless holders block them.
   */
  @Column({ type: 'varchar', default: 'vote' })
  execution: string;

  /** auto: hours holders have to veto an action (0 = next governance run). */
  @Column({ type: 'int', default: 2 })
  veto_hours: number;

  /** auto: share of outside VT voting "no" that blocks an action, percent. */
  @Column({ type: 'numeric', default: 10 })
  veto_pct: string;

  @Column({ type: 'varchar', nullable: true })
  created_by: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at: Date;
}

export type DecisionOutcome = 'proposed' | 'none' | 'rejected' | 'blocked' | 'error';

/** One AI run: what it saw, what it answered, what happened. Kept for audit. */
@Entity('ai_decision_log')
@Index(['vault_kind', 'vault_ref', 'created_at'])
export class AiDecisionLog {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar' })
  vault_kind: string;

  @Column({ type: 'varchar' })
  vault_ref: string;

  @Column({ type: 'int' })
  mandate_version: number;

  @Column({ type: 'varchar' })
  source: 'schedule' | 'manual';

  @Column({ type: 'jsonb', nullable: true })
  triggers: unknown;

  @Column({ type: 'jsonb', nullable: true })
  snapshot: unknown;

  @Column({ type: 'jsonb', nullable: true })
  model_output: unknown;

  @Column({ type: 'varchar' })
  outcome: DecisionOutcome;

  /** Why: the AI's rationale, the validation error or the guard that blocked. */
  @Column({ type: 'text' })
  reason: string;

  @Column({ type: 'varchar', nullable: true })
  rule_id: string | null;

  @Column({ type: 'varchar', nullable: true })
  proposal_id: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at: Date;
}

/** Price samples for rule windows (our own history; Pyth Pro has no history API). */
@Entity('ai_market_price')
@Index(['feed', 'sampled_at'])
export class AiMarketPrice {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** e.g. "pyth:345" (XAG/USD). */
  @Column({ type: 'varchar' })
  feed: string;

  @Column({ type: 'numeric' })
  price: string;

  @Column({ type: 'numeric', nullable: true })
  confidence: string | null;

  @Column({ type: 'varchar', nullable: true })
  market_session: string | null;

  /** Time of the price itself (publisher time), not of the insert. */
  @Column({ type: 'timestamptz' })
  sampled_at: Date;
}
