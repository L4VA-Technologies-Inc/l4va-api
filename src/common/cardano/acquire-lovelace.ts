/** A Cardano output cannot hold less than about 1 ADA, so a stored amount below this is not lovelace. */
const MIN_LOVELACE = 1_000_000;

/**
 * Lovelace sent by a Cardano acquire transaction, whichever unit its row uses.
 *
 * `transaction.amount` holds whole ADA in rows from before the July 2026 switch (3cc947c4) and lovelace in
 * later ones. Always read the amount of a Cardano acquire through this function. Not for EVM rows (wei).
 * An old row of 1,000,000 ADA or more cannot be told apart and is read as lovelace.
 */
export function acquireLovelace(tx: { amount?: number | string | null }): number {
  const amount = Number(tx.amount) || 0;
  return amount > 0 && amount < MIN_LOVELACE ? Math.round(amount * 1_000_000) : amount;
}

/** The same rule in SQL, for sums. `column` must be a trusted column reference. */
export const acquireLovelaceSql = (column: string): string =>
  `CASE WHEN ${column} < ${MIN_LOVELACE} THEN ${column} * 1000000 ELSE ${column} END`;
