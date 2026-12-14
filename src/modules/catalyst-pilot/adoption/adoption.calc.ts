import { IntegrationTarget, PILOT_RULES } from '../pilot.constants';

/**
 * Pure Catalyst adoption accounting (no I/O).
 *
 * A footprint tx is counted per integration when it runs one of our declared
 * scripts AND (oracle) consumes the Pyth price / (stablecoin) moves USDCx.
 * The fee counts only for external payers; fees from own wallets never count.
 */

export interface PilotTx {
  txHash: string;
  /** Unix seconds. */
  blockTime: number;
  epochNo: number;
  /** Network fee in lovelace. */
  feeLovelace: number;
  /** Stake keys (or payment credentials when no stake key) whose funds the tx spends. */
  payers: string[];
  runsDeclaredScript: boolean;
  /** Which declared script hashes (vaults) the tx ran: for the per-vault breakdown. */
  scriptHashes?: string[];
  consumesPyth: boolean;
  movesUsdcx: boolean;
}

export type Integration = 'oracle' | 'stablecoin';

export interface CountedTx {
  txHash: string;
  epochNo: number;
  day: string;
  feeAda: number;
  /** Fee share per external payer, ADA. */
  shares: Record<string, number>;
}

export interface EpochRow {
  epochNo: number;
  txCount: number;
  countedFeesAda: number;
  floorAda: number | null;
  floorMet: boolean | null;
}

export interface IntegrationReport {
  integration: Integration;
  txCount: number;
  /** Gross external fees before caps. */
  grossFeesAda: number;
  /** After daily cap and wallet concentration discount. */
  countedFeesAda: number;
  distinctWallets: number;
  largestWalletShare: number;
  cappedDays: string[];
  epochs: EpochRow[];
  floorMisses: number;
  /** clamp((min(fees, target) - floor) / (target - floor), 0, 1), 0 when wallets are below minimum. */
  fraction: number;
}

const LOVELACE = 1_000_000;

export function dayOf(blockTime: number): string {
  return new Date(blockTime * 1000).toISOString().slice(0, 10);
}

/** Keeps txs that qualify for the integration and splits each fee among external payers (AG §4.1). */
export function selectCounted(txs: PilotTx[], integration: Integration, ownWallets: Set<string>): CountedTx[] {
  const out: CountedTx[] = [];
  for (const tx of txs) {
    if (!tx.runsDeclaredScript) continue;
    if (integration === 'oracle' && !tx.consumesPyth) continue;
    if (integration === 'stablecoin' && !tx.movesUsdcx) continue;
    const payers = [...new Set(tx.payers)];
    if (payers.length === 0 || payers.some(p => ownWallets.has(p))) continue; // any own payer => not counted
    const feeAda = tx.feeLovelace / LOVELACE;
    const share = feeAda / payers.length;
    out.push({
      txHash: tx.txHash,
      epochNo: tx.epochNo,
      day: dayOf(tx.blockTime),
      feeAda,
      shares: Object.fromEntries(payers.map(p => [p, share])),
    });
  }
  return out;
}

export interface VaultAdoptionRow {
  scriptHash: string;
  integration: Integration;
  txCount: number;
  /** External fees before program caps (daily / wallet caps apply to the program total only). */
  grossFeesAda: number;
  distinctWallets: number;
}

/**
 * Per-vault view of the counted txs (informational: Catalyst counts the project total,
 * the caps are applied there). A tx that ran two declared scripts is listed under both.
 */
export function vaultBreakdown(txs: PilotTx[], scriptHashes: string[], ownWallets: Set<string>): VaultAdoptionRow[] {
  const rows: VaultAdoptionRow[] = [];
  for (const integration of ['oracle', 'stablecoin'] as Integration[]) {
    for (const hash of scriptHashes) {
      const mine = txs.filter(t => (t.scriptHashes ?? []).includes(hash));
      const counted = selectCounted(mine, integration, ownWallets);
      const wallets = new Set(counted.flatMap(c => Object.keys(c.shares)));
      rows.push({
        scriptHash: hash,
        integration,
        txCount: counted.length,
        grossFeesAda: Math.round(counted.reduce((a, c) => a + c.feeAda, 0) * 1e6) / 1e6,
        distinctWallets: wallets.size,
      });
    }
  }
  return rows;
}

/**
 * Daily cap (§6.3): no single day may contribute more than `cap` of the period total.
 * The total itself depends on the cap, so iterate to a fixed point.
 * Returns the allowed ADA per day.
 */
export function applyDailyCap(
  byDay: Record<string, number>,
  cap = PILOT_RULES.dailyShareCap
): {
  allowed: Record<string, number>;
  capped: string[];
} {
  // The cap is taken against the raw (uncapped) period total. A fixed point on the
  // capped total collapses to zero whenever fewer than 1/cap days are active.
  // Exact base is not spelled out in §6.3: confirm with Catalyst.
  const days = Object.keys(byDay);
  const limit = Object.values(byDay).reduce((a, b) => a + b, 0) * cap;
  const allowed: Record<string, number> = {};
  for (const d of days) allowed[d] = Math.min(byDay[d], limit);
  const capped = days.filter(d => allowed[d] < byDay[d] - 1e-9);
  return { allowed, capped };
}

/** Wallet concentration (§6.2): fees from one wallet above `cap` of total count at `factor`. */
export function applyWalletCap(
  byWallet: Record<string, number>,
  cap = PILOT_RULES.walletShareCap,
  factor = PILOT_RULES.walletExcessFactor
): { counted: number; largestShare: number } {
  const total = Object.values(byWallet).reduce((a, b) => a + b, 0);
  if (total === 0) return { counted: 0, largestShare: 0 };
  const limit = total * cap;
  let counted = 0;
  let largest = 0;
  for (const v of Object.values(byWallet)) {
    largest = Math.max(largest, v);
    counted += v <= limit ? v : limit + (v - limit) * factor;
  }
  return { counted, largestShare: largest / total };
}

/**
 * Epoch floors (§7.1): first N window epochs need target/12, last N need target/6.
 * `windowEpochs` is the ordered list of floored epochs (entry epoch excluded).
 */
export function floorFor(epochNo: number, windowEpochs: number[], target: number): number | null {
  const idx = windowEpochs.indexOf(epochNo);
  if (idx === -1) return null;
  const n = PILOT_RULES.floorEpochsEach;
  if (idx < n) return target * PILOT_RULES.earlyFloorFraction;
  if (idx >= windowEpochs.length - n) return target * PILOT_RULES.lateFloorFraction;
  // Middle epochs (only when extra epochs were earned): half pace, §7.3 — approximated by the early floor.
  return target * PILOT_RULES.earlyFloorFraction;
}

export function adoptionFraction(countedFees: number, t: IntegrationTarget, distinctWallets: number): number {
  if (distinctWallets < t.minWallets) return 0;
  const x = (Math.min(countedFees, t.target) - t.floor) / (t.target - t.floor);
  return Math.max(0, Math.min(1, x));
}

export function buildReport(params: {
  txs: PilotTx[];
  integration: Integration;
  ownWallets: Set<string>;
  target: IntegrationTarget;
  windowEpochs: number[];
}): IntegrationReport {
  const { txs, integration, ownWallets, target, windowEpochs } = params;
  const counted = selectCounted(txs, integration, ownWallets);

  const byDay: Record<string, number> = {};
  for (const c of counted) byDay[c.day] = (byDay[c.day] ?? 0) + c.feeAda;
  const { allowed, capped } = applyDailyCap(byDay);

  // Scale each tx (and its wallet shares) by its day's allowed ratio.
  const byWallet: Record<string, number> = {};
  const byEpoch: Record<number, { tx: number; fees: number }> = {};
  for (const c of counted) {
    const ratio = byDay[c.day] > 0 ? allowed[c.day] / byDay[c.day] : 0;
    for (const [w, s] of Object.entries(c.shares)) byWallet[w] = (byWallet[w] ?? 0) + s * ratio;
    const e = (byEpoch[c.epochNo] ??= { tx: 0, fees: 0 });
    e.tx += 1;
    e.fees += c.feeAda * ratio;
  }
  const { counted: countedFees, largestShare } = applyWalletCap(byWallet);
  // Distribute the wallet discount proportionally over epochs for the per-epoch table.
  const preWallet = Object.values(byWallet).reduce((a, b) => a + b, 0);
  const walletRatio = preWallet > 0 ? countedFees / preWallet : 0;

  const epochNos = [...new Set([...Object.keys(byEpoch).map(Number), ...windowEpochs])].sort((a, b) => a - b);
  const epochs: EpochRow[] = epochNos.map(epochNo => {
    const e = byEpoch[epochNo] ?? { tx: 0, fees: 0 };
    const countedEpoch = e.fees * walletRatio;
    const floor = floorFor(epochNo, windowEpochs, target.target);
    return {
      epochNo,
      txCount: e.tx,
      countedFeesAda: round6(countedEpoch),
      floorAda: floor === null ? null : round6(floor),
      floorMet: floor === null ? null : countedEpoch >= floor,
    };
  });
  const floorMisses = epochs.filter(e => e.floorMet === false).length;
  const distinctWallets = Object.keys(byWallet).length;

  return {
    integration,
    txCount: counted.length,
    grossFeesAda: round6(counted.reduce((a, c) => a + c.feeAda, 0)),
    countedFeesAda: round6(countedFees),
    distinctWallets,
    largestWalletShare: round6(largestShare),
    cappedDays: capped,
    epochs,
    floorMisses,
    fraction: round6(adoptionFraction(countedFees, target, distinctWallets)),
  };
}

/** Combined §8 fraction: per-integration fractions weighted by declared target share (§5.4). */
export function combinedFraction(reports: { fraction: number; target: number }[]): number {
  const total = reports.reduce((a, r) => a + r.target, 0);
  if (total === 0) return 0;
  return round6(reports.reduce((a, r) => a + r.fraction * (r.target / total), 0));
}

function round6(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}
