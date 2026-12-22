/**
 * Vault-agnostic AI governance.
 *
 * The AI only PROPOSES. Voting and execution stay in the governance system of
 * the vault (pilot tables for the Catalyst vault; later the regular proposal
 * flow for L4VA vaults). Each vault type plugs in through a `VaultAdapter`.
 */

/** buy = the vault acquires its asset (spends stable); sell = the opposite. */
export type RuleSide = 'buy' | 'sell';

/** Keep the stable share of NAV between min and max; trade back to target. */
export interface BandRule {
  id: string;
  type: 'band';
  minStablePct: number;
  maxStablePct: number;
  targetStablePct: number;
}

/** Asset price moved by `changePct` (signed) within `windowHours`. */
export interface MoveRule {
  id: string;
  type: 'move';
  windowHours: number;
  /** Negative = fires on a drop of at least |changePct|; positive = on a rise. */
  changePct: number;
  side: RuleSide;
  /** Trade size, percent of NAV (capped by limits.maxTradePct). */
  tradePct: number;
}

/** Asset price crossed a level. */
export interface LevelRule {
  id: string;
  type: 'level';
  below?: number;
  above?: number;
  side: RuleSide;
  tradePct: number;
}

/** One macro input of a regime rule (a market-data feed, e.g. "pyth:2307" = US dollar index). */
export interface MacroSignal {
  feed: string;
  label: string;
  /** +1: a rise of this signal favours holding the asset; -1: a rise works against it. */
  direction: 1 | -1;
}

/** A score threshold and the asset share of NAV it calls for. */
export interface Regime {
  name: string;
  /** Applies when the score is >= minScore (highest matching threshold wins). */
  minScore: number;
  targetAssetPct: number;
  /**
   * Basket vaults: target share of NAV per asset key (snapshot.assets[].key), percent; the rest
   * is the stable coin. When set, the rule trades the asset furthest from its target.
   */
  targetWeights?: Record<string, number>;
}

/**
 * Macro regime: each signal votes +1 / -1 / 0 from its change over `windowHours`
 * (|change| < deadbandPct = 0), times its direction. The summed score picks a regime;
 * the vault trades toward its target asset share when off by more than tolerancePct.
 * Any missing or stale signal = no action (never a guess).
 */
export interface RegimeRule {
  id: string;
  type: 'regime';
  windowHours: number;
  deadbandPct: number;
  signals: MacroSignal[];
  regimes: Regime[];
  tolerancePct: number;
}

export type MandateRule = BandRule | MoveRule | LevelRule | RegimeRule;
export type MandateRuleType = MandateRule['type'];

export interface MandateLimits {
  /** Max value of one trade, percent of NAV. */
  maxTradePct: number;
  /** Min time between two executed trades, hours. */
  minGapHours: number;
  /** After a purchase the stable share of NAV stays at or above this, percent. */
  minStablePct: number;
  /** The same rule does not fire again within this many hours. */
  ruleCooldownHours: number;
  /** AI runs only once outside holders own at least this share of supply, percent. */
  minOutsideVtPct: number;
  minFeeBps: number;
  maxFeeBps: number;
}

/** One asset of a basket vault, in USD terms. */
export interface SnapshotAsset {
  /** Stable key used by mandates (e.g. "gold", "ada"). */
  key: string;
  label: string;
  usd: number;
  /** Mid price, USD per feed unit. */
  price: number;
  /** USD value of the smallest tradable amount. */
  lotUsd: number;
  /** USD value the vault must keep of this asset (e.g. the ADA floor); a sale never goes below it. */
  minUsd?: number;
  /** Market-data key of the asset price, e.g. "pyth:346". */
  priceFeed: string;
}

/** What the vault looks like right now, in USD terms the engine understands. */
export interface VaultSnapshot {
  navUsd: number;
  /** Stable-coin part of NAV (USDCx for the pilot). */
  stableUsd: number;
  /** Non-stable asset part of NAV (silver for the pilot). */
  assetUsd: number;
  /** Mid price of the asset, USD per unit of price (USD/oz). */
  assetPrice: number;
  /** USD value of the smallest tradable lot (one silver NFT). */
  lotUsd: number;
  /** Market-data key of the asset price, e.g. "pyth:345". */
  priceFeed: string;
  paused: boolean;
  marketOpen: boolean;
  /** Share of supply held outside our own wallets, percent; null = unknown. */
  outsideVtPct: number | null;
  /** When the last trade executed, POSIX ms; null = never. */
  lastTradeAtMs: number | null;
  feeBps?: number;
  /** Basket vaults: every asset (assetUsd / assetPrice / lotUsd then describe the basket as a whole). */
  assets?: SnapshotAsset[];
  /** Adapter-specific facts shown to the AI and stored with the decision. */
  extra?: Record<string, unknown>;
}

export interface MarketView {
  price: number;
  /** Percent change of the price over the window, null = not enough history. */
  changePct(windowHours: number): number | null;
  /** Percent change of another feed (macro signal) over the window; null = missing or stale. */
  feedChangePct?(feed: string, windowHours: number): number | null;
  /** Basket vaults: price and changes per asset (price / changePct above mean nothing for a basket). */
  assets?: { key: string; price: number; changePct(windowHours: number): number | null }[];
}

export interface Trigger {
  ruleId: string;
  type: MandateRuleType;
  side: RuleSide;
  /** Basket vaults: key of the asset to trade (snapshot.assets[].key). */
  asset?: string;
  /** Plain-language reason, shown to holders. */
  reason: string;
  /** Largest trade the limits allow for this trigger, USD. */
  maxTradeUsd: number;
  observed: Record<string, number | null>;
}

export interface Evaluation {
  triggers: Trigger[];
  /** Set when a global guard blocks every rule (paused, market closed, ...). */
  blocked?: string;
  /** Rules that matched but could not be sized or are cooling down. */
  skipped: { ruleId: string; reason: string }[];
}

/** An action the adapter offers the AI. */
export interface ActionSpec {
  type: string;
  description: string;
}

/** What the AI answers (before the adapter validates it). */
export interface AiAction {
  type: string;
  side?: RuleSide;
  /** Basket vaults: asset key, always taken from the trigger (never chosen by the model). */
  asset?: string;
  amountUsd?: number;
  feeBps?: number;
  hours?: number;
  ruleId?: string;
}

export interface MandateView {
  version: number;
  objectives: string;
  rules: MandateRule[];
  limits: MandateLimits;
  permittedActions: string[];
  votingHours: number;
  quorumPct: number;
  aiEnabled: boolean;
  /** vote = holders approve every action; auto = actions run after a veto window (holders approve the mandate). */
  execution: MandateExecution;
  vetoHours: number;
  vetoPct: number;
}

/** What a vault's regime rule says right now, for the UI (no trade is opened by reading it). */
export interface RegimeStatus {
  windowHours: number;
  /** Set when a signal is missing or stale; the fields below are then null / empty. */
  missing: string | null;
  name: string | null;
  score: number | null;
  targetAssetPct: number | null;
  /** Basket vaults: target percent of NAV per asset key. */
  targetWeights: Record<string, number> | null;
  /** vote: 1 pushes toward the highest regime, -1 toward the lowest, 0 = too small a move. */
  signals: { label: string; changePct: number; vote: number }[];
}

export type MandateExecution = 'vote' | 'auto';

export interface ProposeContext {
  mandateVersion: number;
  decisionId: string;
  trigger?: Trigger;
  snapshot: VaultSnapshot;
}

/**
 * One per vault type. The adapter turns the AI's generic action into the
 * vault's own proposal; its governance votes and executes it.
 */
export interface VaultAdapter<Concrete = unknown> {
  readonly kind: string;
  snapshot(ref: string): Promise<VaultSnapshot>;
  actionCatalog(ref: string, mandate: MandateView): ActionSpec[];
  /** Concrete, contract-valid action, or throws with a reason holders can read. */
  validate(ref: string, action: AiAction, mandate: MandateView, snapshot: VaultSnapshot): Promise<Concrete>;
  /** Opens a proposal in the vault's governance; returns its id. */
  propose(ref: string, action: Concrete, rationale: string, ctx: ProposeContext): Promise<string>;
  hasOpenProposal(ref: string): Promise<boolean>;
}

export const DEFAULT_LIMITS: MandateLimits = {
  maxTradePct: 25,
  minGapHours: 24,
  minStablePct: 10,
  ruleCooldownHours: 24,
  minOutsideVtPct: 20,
  minFeeBps: 30,
  maxFeeBps: 500,
};
