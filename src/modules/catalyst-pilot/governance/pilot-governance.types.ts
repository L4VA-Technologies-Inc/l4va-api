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

/**
 * An AI vault proposal as the engine sees it: the proposal, ai_proposal and snapshot rows joined
 * by AiProposalStore. Also the JSON of the pilot endpoints, so the field names stay as they were.
 */
export interface PilotProposal {
  id: string;
  vault_script_hash: string;
  action: PilotAction;
  rationale: string;
  inputs: Record<string, unknown>;
  source: 'ai' | 'admin';
  status: PilotProposalStatus;
  voting_ends_at: Date;
  supply_at_open: string;
  own_vt_at_open: string;
  /** VT per stake key when the proposal opened; a vote counts at most this. */
  holder_snapshot: Record<string, string> | null;
  mode: PilotProposalMode;
  mandate_version: number | null;
  decision_id: string | null;
  trigger: Record<string, unknown> | null;
  yes_weight: string;
  no_weight: string;
  execution_tx: string | null;
  executed_at: Date | null;
  execution_valid_to: Date | null;
  execution_attempts: number;
  error: string | null;
  created_at: Date;
}

/** One vote on an AI vault proposal: VT of the voter's stake key, base units. */
export interface PilotVote {
  id: string;
  proposal_id: string;
  stake_address: string;
  support: boolean;
  weight: string;
  created_at: Date;
}
