/** LP_MIGRATION proposal request (proposal.metadata.lpMigration). Amounts are base units as strings. */
export interface LpMigrationConfig {
  /** VyFi pools to leave: all LP of each pool held by the vault/treasury is removed. */
  vyfiRemovals: { tokenAUnit: string; tokenBUnit: string; lpUnit: string }[];
  /**
   * Existing Minswap V2 pools to deposit into, in this order. Without a cap a side uses the whole
   * treasury balance of that token; only the part that matches the pool ratio is deposited.
   */
  minswapDeposits: { tokenAUnit: string; tokenBUnit: string; maxAmountA?: string; maxAmountB?: string }[];
  /** Minimum-output tolerance for both DEX orders, in basis points. */
  slippageBps: number;
}

export type LpMigrationStep = 'extract' | 'remove' | 'deposit' | 'sync' | 'done';

/** Execution progress (proposal.metadata.lpMigrationState); a re-run resumes from it. */
export interface LpMigrationState {
  step: LpMigrationStep;
  extractTransactionId?: string;
  extractTxHash?: string;
  /** By VyFi LP unit. */
  removals: Record<
    string,
    {
      txHash: string;
      outputIndex: number;
      lpAmount: string;
      minTokenA: string;
      minTokenB: string;
      status: 'submitted' | 'filled';
    }
  >;
  /** By "tokenAUnit|tokenBUnit" as requested. */
  deposits: Record<
    string,
    {
      txHash: string;
      outputIndex: number;
      lpUnit: string;
      amountA: string;
      amountB: string;
      minimumLp: string;
      lpBefore: string;
      lpReceived?: string;
      status: 'submitted' | 'filled';
    }
  >;
  lastError?: string;
  updatedAt?: string;
}
