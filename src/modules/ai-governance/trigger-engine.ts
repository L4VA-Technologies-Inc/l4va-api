import {
  Evaluation,
  MandateView,
  MarketView,
  Regime,
  RegimeRule,
  RegimeStatus,
  RuleSide,
  Trigger,
  VaultSnapshot,
} from './ai-governance.types';

export interface EngineState {
  /** Last time each rule opened a proposal, POSIX ms. */
  lastTriggerAtMs: Record<string, number>;
  nowMs: number;
}

const HOUR = 3_600_000;
const round2 = (x: number): number => Math.round(x * 100) / 100;

/**
 * Pure rule evaluation: no I/O, no LLM. The same input always gives the same
 * triggers, so holders (and tests) can check why a proposal was opened.
 */
export function evaluate(
  mandate: Pick<MandateView, 'rules' | 'limits'>,
  s: VaultSnapshot,
  market: MarketView,
  state: EngineState
): Evaluation {
  const l = mandate.limits;
  const skipped: Evaluation['skipped'] = [];
  const blocked = globalGuard(s, l, state.nowMs);
  if (blocked) return { triggers: [], blocked, skipped };

  const stablePct = s.navUsd > 0 ? (s.stableUsd / s.navUsd) * 100 : 0;
  const triggers: Trigger[] = [];

  for (const rule of mandate.rules) {
    let fired: {
      side: RuleSide;
      asset?: string;
      desiredUsd: number;
      reason: string;
      observed: Trigger['observed'];
    } | null = null;

    // Basket vaults trade one asset at a time: only regime rules with target weights apply.
    if (s.assets && !(rule.type === 'regime' && rule.regimes.every(x => x.targetWeights))) {
      skipped.push({ ruleId: rule.id, reason: 'basket vaults use regime rules with target weights only' });
      continue;
    }

    switch (rule.type) {
      case 'band':
        if (stablePct > rule.maxStablePct) {
          fired = {
            side: 'buy',
            desiredUsd: ((stablePct - rule.targetStablePct) / 100) * s.navUsd,
            reason: `USDCx is ${round2(stablePct)}% of NAV, above the ${rule.maxStablePct}% band; back to ${rule.targetStablePct}%`,
            observed: { stablePct: round2(stablePct) },
          };
        } else if (stablePct < rule.minStablePct) {
          fired = {
            side: 'sell',
            desiredUsd: ((rule.targetStablePct - stablePct) / 100) * s.navUsd,
            reason: `USDCx is ${round2(stablePct)}% of NAV, below the ${rule.minStablePct}% band; back to ${rule.targetStablePct}%`,
            observed: { stablePct: round2(stablePct) },
          };
        }
        break;
      case 'move': {
        const change = market.changePct(rule.windowHours);
        if (change === null) {
          skipped.push({ ruleId: rule.id, reason: `not enough price history for ${rule.windowHours} h` });
          break;
        }
        const hit = rule.changePct < 0 ? change <= rule.changePct : change >= rule.changePct;
        if (hit) {
          fired = {
            side: rule.side,
            desiredUsd: (rule.tradePct / 100) * s.navUsd,
            reason: `Price moved ${round2(change)}% in ${rule.windowHours} h (rule: ${rule.changePct}%)`,
            observed: { changePct: round2(change), price: market.price },
          };
        }
        break;
      }
      case 'regime': {
        const r = regimeOf(rule, market);
        if ('missing' in r) {
          skipped.push({ ruleId: rule.id, reason: r.missing });
          break;
        }
        if (s.assets && r.regime.targetWeights) {
          fired = basketMove(rule, r, s);
          break;
        }
        const assetPct = s.navUsd > 0 ? (s.assetUsd / s.navUsd) * 100 : 0;
        const diff = r.regime.targetAssetPct - assetPct;
        if (Math.abs(diff) > rule.tolerancePct) {
          fired = {
            side: diff > 0 ? 'buy' : 'sell',
            desiredUsd: (Math.abs(diff) / 100) * s.navUsd,
            reason:
              `Macro score ${r.score} (${r.votes.map(v => `${v.label} ${round2(v.change)}%`).join(', ')} over ` +
              `${rule.windowHours} h) = ${r.regime.name}: target ${r.regime.targetAssetPct}% asset, now ${round2(assetPct)}%`,
            observed: {
              score: r.score,
              assetPct: round2(assetPct),
              targetAssetPct: r.regime.targetAssetPct,
              ...Object.fromEntries(r.votes.map(v => [`${v.label}ChangePct`, round2(v.change)])),
            },
          };
        }
        break;
      }
      case 'level': {
        const p = market.price;
        const below = rule.below !== undefined && rule.below !== null && p <= rule.below;
        const above = rule.above !== undefined && rule.above !== null && p >= rule.above;
        if (below || above) {
          fired = {
            side: rule.side,
            desiredUsd: (rule.tradePct / 100) * s.navUsd,
            reason: below
              ? `Price ${round2(p)} is at or below ${rule.below}`
              : `Price ${round2(p)} is at or above ${rule.above}`,
            observed: { price: p },
          };
        }
        break;
      }
    }
    if (!fired) continue;

    const last = state.lastTriggerAtMs[rule.id];
    if (last !== undefined && state.nowMs - last < l.ruleCooldownHours * HOUR) {
      skipped.push({ ruleId: rule.id, reason: 'rule is cooling down' });
      continue;
    }

    const cap = sizeCap(fired.side, s, l, fired.asset);
    const maxTradeUsd = Math.min(fired.desiredUsd, cap);
    const lotUsd = s.assets?.find(a => a.key === fired.asset)?.lotUsd ?? s.lotUsd;
    if (maxTradeUsd < lotUsd) {
      skipped.push({
        ruleId: rule.id,
        reason: `allowed size ${round2(maxTradeUsd)} USD is below one lot (${round2(lotUsd)} USD)`,
      });
      continue;
    }
    triggers.push({ ruleId: rule.id, type: rule.type, ...fired, maxTradeUsd: round2(maxTradeUsd) });
  }
  return { triggers, skipped };
}

/** A trigger the AI already turned down: same rule, side and asset. */
export type DeclinedTrigger = Pick<Trigger, 'ruleId' | 'side' | 'asset'>;

/** True when every trigger was already turned down, so asking the AI again would add nothing yet. */
export function allDeclined(triggers: DeclinedTrigger[], declined: DeclinedTrigger[]): boolean {
  return (
    triggers.length > 0 &&
    triggers.every(t => declined.some(d => d.ruleId === t.ruleId && d.side === t.side && d.asset === t.asset))
  );
}

/** Score and regime of a regime rule, or why it can not be evaluated (pure). */
export function regimeOf(
  rule: RegimeRule,
  market: Pick<MarketView, 'feedChangePct'>
): { score: number; regime: Regime; votes: { label: string; change: number; vote: number }[] } | { missing: string } {
  const votes: { label: string; change: number; vote: number }[] = [];
  for (const sig of rule.signals) {
    const change = market.feedChangePct?.(sig.feed, rule.windowHours) ?? null;
    if (change === null || !Number.isFinite(change)) {
      return { missing: `macro signal ${sig.label} (${sig.feed}) is missing or stale: no action` };
    }
    const vote = Math.abs(change) < rule.deadbandPct ? 0 : Math.sign(change) * sig.direction;
    votes.push({ label: sig.label, change, vote });
  }
  const score = votes.reduce((a, v) => a + v.vote, 0);
  const regime = [...rule.regimes].sort((a, b) => b.minScore - a.minScore).find(x => score >= x.minScore);
  if (!regime) return { missing: `no regime defined for score ${score}` };
  return { score, regime, votes };
}

/** Regime rule -> what the UI shows (pure). */
export function regimeStatus(rule: RegimeRule, market: Pick<MarketView, 'feedChangePct'>): RegimeStatus {
  const r = regimeOf(rule, market);
  if ('missing' in r) {
    return {
      windowHours: rule.windowHours,
      missing: r.missing,
      name: null,
      score: null,
      targetAssetPct: null,
      targetWeights: null,
      signals: [],
    };
  }
  return {
    windowHours: rule.windowHours,
    missing: null,
    name: r.regime.name,
    score: r.score,
    targetAssetPct: r.regime.targetAssetPct,
    targetWeights: r.regime.targetWeights ?? null,
    signals: r.votes.map(v => ({ label: v.label, changePct: round2(v.change), vote: v.vote })),
  };
}

function globalGuard(s: VaultSnapshot, l: MandateView['limits'], nowMs: number): string | undefined {
  if (s.paused) return 'vault is paused';
  if (!s.marketOpen) return 'market is closed';
  if (s.outsideVtPct === null) return 'outside holder share is unknown';
  if (s.outsideVtPct < l.minOutsideVtPct) {
    return `outside holders own ${round2(s.outsideVtPct)}% of supply, below ${l.minOutsideVtPct}%`;
  }
  if (s.lastTradeAtMs !== null && nowMs - s.lastTradeAtMs < l.minGapHours * HOUR) {
    return `last trade less than ${l.minGapHours} h ago`;
  }
  return undefined;
}

/**
 * Basket regime: trade the asset furthest from its target share, when off by more than the
 * tolerance. One asset per step; the next evaluation picks the next one.
 */
function basketMove(
  rule: RegimeRule,
  r: { score: number; regime: Regime; votes: { label: string; change: number; vote: number }[] },
  s: VaultSnapshot
): { side: RuleSide; asset: string; desiredUsd: number; reason: string; observed: Trigger['observed'] } | null {
  const weights = r.regime.targetWeights ?? {};
  let best: { key: string; label: string; pct: number; target: number; diff: number } | null = null;
  for (const a of s.assets ?? []) {
    const target = weights[a.key] ?? 0;
    const pct = s.navUsd > 0 ? (a.usd / s.navUsd) * 100 : 0;
    const diff = target - pct;
    if (Math.abs(diff) > rule.tolerancePct && (!best || Math.abs(diff) > Math.abs(best.diff))) {
      best = { key: a.key, label: a.label, pct, target, diff };
    }
  }
  if (!best) return null;
  return {
    side: best.diff > 0 ? 'buy' : 'sell',
    asset: best.key,
    desiredUsd: (Math.abs(best.diff) / 100) * s.navUsd,
    reason:
      `Score ${r.score} (${r.votes.map(v => `${v.label} ${round2(v.change)}%`).join(', ')} over ` +
      `${rule.windowHours} h) = ${r.regime.name}: target ${best.target}% ${best.label}, now ${round2(best.pct)}%`,
    observed: {
      score: r.score,
      assetPct: round2(best.pct),
      targetAssetPct: best.target,
      ...Object.fromEntries(r.votes.map(v => [`${v.label}ChangePct`, round2(v.change)])),
    },
  };
}

/** Largest trade the limits allow, USD. Basket vaults: for the given asset. */
export function sizeCap(side: RuleSide, s: VaultSnapshot, l: MandateView['limits'], asset?: string): number {
  const byNav = (l.maxTradePct / 100) * s.navUsd;
  if (side === 'buy') {
    // Spending stable must leave stable >= minStablePct of NAV (NAV ~ unchanged at mid).
    return Math.max(0, Math.min(byNav, s.stableUsd - (l.minStablePct / 100) * s.navUsd));
  }
  const a = asset ? s.assets?.find(x => x.key === asset) : undefined;
  if (a) return Math.max(0, Math.min(byNav, a.usd - Math.max(a.lotUsd, a.minUsd ?? 0)));
  // Keep at least one lot of the asset.
  return Math.max(0, Math.min(byNav, s.assetUsd - s.lotUsd));
}

/** Checks a rule set before it is saved. Returns the first problem or null. */
export function validateRules(rules: MandateView['rules']): string | null {
  const ids = new Set<string>();
  for (const r of rules) {
    if (!r.id || !/^[a-z0-9_-]{1,40}$/i.test(r.id)) return `rule id "${r.id}" must be 1-40 letters, digits, - or _`;
    if (ids.has(r.id)) return `duplicate rule id "${r.id}"`;
    ids.add(r.id);
    const pct = (x: unknown): boolean => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 100;
    switch (r.type) {
      case 'band':
        if (![r.minStablePct, r.maxStablePct, r.targetStablePct].every(pct)) return `${r.id}: percents must be 0-100`;
        if (!(r.minStablePct <= r.targetStablePct && r.targetStablePct <= r.maxStablePct)) {
          return `${r.id}: need min <= target <= max`;
        }
        break;
      case 'move':
        if (!(r.windowHours >= 1 && r.windowHours <= 24 * 90)) return `${r.id}: window must be 1 h to 90 days`;
        if (!(Number.isFinite(r.changePct) && r.changePct !== 0 && Math.abs(r.changePct) <= 90)) {
          return `${r.id}: change must be non-zero, within +/-90%`;
        }
        if (!['buy', 'sell'].includes(r.side) || !pct(r.tradePct) || r.tradePct === 0)
          return `${r.id}: bad side or size`;
        break;
      case 'level':
        if (r.below === undefined && r.above === undefined) return `${r.id}: set below or above`;
        if ([r.below, r.above].some(v => v !== undefined && v !== null && !(v > 0)))
          return `${r.id}: levels must be > 0`;
        if (!['buy', 'sell'].includes(r.side) || !pct(r.tradePct) || r.tradePct === 0)
          return `${r.id}: bad side or size`;
        break;
      case 'regime': {
        if (!(r.windowHours >= 24 && r.windowHours <= 24 * 90)) return `${r.id}: window must be 1 to 90 days`;
        if (!(r.deadbandPct >= 0 && r.deadbandPct <= 20)) return `${r.id}: deadband must be 0-20%`;
        if (!(r.tolerancePct > 0 && r.tolerancePct <= 50)) return `${r.id}: tolerance must be in (0, 50]%`;
        if (!Array.isArray(r.signals) || r.signals.length < 1 || r.signals.length > 8) return `${r.id}: 1-8 signals`;
        for (const sig of r.signals) {
          if (!/^pyth:\d+$/.test(sig.feed ?? '')) return `${r.id}: signal feed must look like pyth:<id>`;
          if (sig.direction !== 1 && sig.direction !== -1) return `${r.id}: signal direction must be 1 or -1`;
          if (!sig.label?.trim()) return `${r.id}: signal needs a label`;
        }
        if (!Array.isArray(r.regimes) || r.regimes.length < 2) return `${r.id}: at least two regimes`;
        if (!r.regimes.every(x => pct(x.targetAssetPct) && Number.isInteger(x.minScore) && x.name?.trim()))
          return `${r.id}: regimes need a name, integer minScore and target 0-100%`;
        const weighted = r.regimes.filter(x => x.targetWeights).length;
        if (weighted && weighted !== r.regimes.length) return `${r.id}: set target weights on every regime or none`;
        for (const x of r.regimes) {
          if (!x.targetWeights) continue;
          const ws = Object.values(x.targetWeights);
          if (!ws.length || !ws.every(pct)) return `${r.id}: target weights must be 0-100%`;
          if (ws.reduce((a, b) => a + b, 0) > 100) return `${r.id}: target weights of ${x.name} add up to over 100%`;
        }
        // The lowest regime must cover every possible score, so a score never falls through.
        if (Math.min(...r.regimes.map(x => x.minScore)) > -r.signals.length) {
          return `${r.id}: the lowest regime must start at score ${-r.signals.length} or below`;
        }
        break;
      }
      default:
        return `unknown rule type ${(r as { type: string }).type}`;
    }
  }
  return null;
}
