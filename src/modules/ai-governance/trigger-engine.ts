import { Evaluation, MandateView, MarketView, RuleSide, Trigger, VaultSnapshot } from './ai-governance.types';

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
    let fired: { side: RuleSide; desiredUsd: number; reason: string; observed: Trigger['observed'] } | null = null;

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

    const cap = sizeCap(fired.side, s, l);
    const maxTradeUsd = Math.min(fired.desiredUsd, cap);
    if (maxTradeUsd < s.lotUsd) {
      skipped.push({
        ruleId: rule.id,
        reason: `allowed size ${round2(maxTradeUsd)} USD is below one lot (${round2(s.lotUsd)} USD)`,
      });
      continue;
    }
    triggers.push({ ruleId: rule.id, type: rule.type, ...fired, maxTradeUsd: round2(maxTradeUsd) });
  }
  return { triggers, skipped };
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

/** Largest trade the limits allow, USD. */
export function sizeCap(side: RuleSide, s: VaultSnapshot, l: MandateView['limits']): number {
  const byNav = (l.maxTradePct / 100) * s.navUsd;
  if (side === 'buy') {
    // Spending stable must leave stable >= minStablePct of NAV (NAV ~ unchanged at mid).
    return Math.max(0, Math.min(byNav, s.stableUsd - (l.minStablePct / 100) * s.navUsd));
  }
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
      default:
        return `unknown rule type ${(r as { type: string }).type}`;
    }
  }
  return null;
}
