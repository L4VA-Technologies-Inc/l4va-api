export enum ProposalStatus {
  /** Proposal is created but governance fee payment is pending */
  UNPAID = 'unpaid',
  /** Proposal is created but not yet active */
  UPCOMING = 'upcoming',
  /** Proposal is currently active and open for voting */
  ACTIVE = 'active',
  /** Proposal has met the required votes and is approved for execution */
  PASSED = 'passed',
  /** Proposal has not met the required votes and is rejected */
  REJECTED = 'rejected',
  /** Proposal has been executed (all actions completed) */
  EXECUTED = 'executed',
}

/**
 * Types of proposals that can be created
 */
export enum ProposalType {
  STAKING = 'staking',
  DISTRIBUTION = 'distribution',
  TERMINATION = 'termination',
  BURNING = 'burning',
  BUY_SELL = 'buy_sell', // Deprecated
  MARKETPLACE_ACTION = 'marketplace_action',
  EXPANSION = 'expansion',
  ACQUIRE_EXPANSION = 'acquire_expansion',
  ASSET_WHITELIST_UPDATE = 'asset_whitelist_update',
  /** Index-weighted EVM vaults: replace the target basket and trade to it. */
  INDEX_REWEIGHT = 'index_reweight',
  /** Robinhood index vaults: end a recurring acquire-expansion series. */
  STOP_RECURRING_EXPANSION = 'stop_recurring_expansion',
  /** Cardano: close the vault's running (plain) expansion early. */
  CANCEL_EXPANSION = 'cancel_expansion',
  /** Cardano: move the vault's liquidity from VyFi pools to Minswap V2 (via the treasury). */
  LP_MIGRATION = 'lp_migration',
  /**
   * AI vaults (archetype ai_liquid), see AI_PROPOSAL_TYPES. Counted and executed by the pilot
   * engine (extra fields in ai_proposal), never by the regular governance jobs.
   */
  AI_REBALANCE = 'ai_rebalance',
  MANDATE_CHANGE = 'mandate_change',
  PAUSE = 'pause',
  UNPAUSE = 'unpause',
  SET_FEE = 'set_fee',
}

/**
 * Proposals of AI vaults. They share the proposal / vote tables but have their own rules (veto,
 * weight by stake key, on-chain execution), so every regular job must leave them alone:
 * see REGULAR_PROPOSALS in database/proposal.filters.ts.
 */
export const AI_PROPOSAL_TYPES: readonly ProposalType[] = [
  ProposalType.AI_REBALANCE,
  ProposalType.MANDATE_CHANGE,
  ProposalType.PAUSE,
  ProposalType.UNPAUSE,
  ProposalType.SET_FEE,
];

export enum MarketplaceAction {
  SELL = 'sell', // Renamed from LIST to align with ExecType.SELL
  UPDATE_LISTING = 'update_listing',
  UNLIST = 'unlist',
  BUY = 'buy',
  OFFER = 'offer',
  CANCEL_OFFER = 'cancel_offer',
}
