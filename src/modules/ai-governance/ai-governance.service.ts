import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, MoreThan, Not, Repository } from 'typeorm';

import { AiDeciderService } from './ai-decider.service';
import { AiDecisionLog, AiMandate, DecisionOutcome } from './ai-governance.entities';
import {
  DEFAULT_LIMITS,
  MandateLimits,
  MandateExecution,
  MandateRule,
  MandateView,
  MoveRule,
  RegimeRule,
  VaultAdapter,
  VaultSnapshot,
} from './ai-governance.types';
import { MarketDataService } from './market-data.service';
import { allDeclined, DeclinedTrigger, evaluate, validateRules } from './trigger-engine';

/** After the AI turns a trigger down, scheduled runs do not ask about it again for this long. */
const DECLINE_COOLDOWN_HOURS = 6;

export interface MandateInput {
  objectives: string;
  rules?: MandateRule[];
  limits?: Partial<MandateLimits>;
  permittedActions: string[];
  votingHours?: number;
  quorumPct?: number;
  aiEnabled?: boolean;
  execution?: MandateExecution;
  vetoHours?: number;
  vetoPct?: number;
}

export interface RunResult {
  outcome: DecisionOutcome;
  reason: string;
  decisionId?: string;
  proposalId?: string;
}

/**
 * Vault-agnostic AI governance: mandates (versioned), rule evaluation, the AI
 * call and the decision log. Adapters register themselves at startup.
 */
@Injectable()
export class AiGovernanceService {
  private readonly logger = new Logger(AiGovernanceService.name);
  private readonly adapters = new Map<string, VaultAdapter>();
  private running = false;

  constructor(
    private readonly decider: AiDeciderService,
    private readonly market: MarketDataService,
    @InjectRepository(AiMandate) private readonly mandates: Repository<AiMandate>,
    @InjectRepository(AiDecisionLog) private readonly decisions: Repository<AiDecisionLog>
  ) {}

  register(adapter: VaultAdapter): void {
    this.adapters.set(adapter.kind, adapter);
  }

  // --- mandate -------------------------------------------------------------

  async mandate(kind: string, ref: string): Promise<MandateView | null> {
    const row = await this.mandates.findOne({
      where: { vault_kind: kind, vault_ref: ref },
      order: { version: 'DESC' },
    });
    return row ? toView(row) : null;
  }

  async requireMandate(kind: string, ref: string): Promise<MandateView> {
    const m = await this.mandate(kind, ref);
    if (!m) throw new BadRequestException('set the vault mandate first');
    return m;
  }

  async versions(kind: string, ref: string): Promise<(MandateView & { createdAt: Date; createdBy: string | null })[]> {
    const rows = await this.mandates.find({
      where: { vault_kind: kind, vault_ref: ref },
      order: { version: 'DESC' },
      take: 50,
    });
    return rows.map(r => ({ ...toView(r), createdAt: r.created_at, createdBy: r.created_by }));
  }

  /**
   * Saves a new mandate version. `allowedActions` = what the adapter supports;
   * `limitCheck` lets the adapter enforce its own hard caps (e.g. the contract's).
   */
  /**
   * Validates a mandate against the current one without saving it (used before a mandate
   * change is put to a holder vote). Returns the row it would save.
   */
  async checkMandate(
    kind: string,
    ref: string,
    input: MandateInput,
    allowedActions: string[],
    limitCheck?: (l: MandateLimits) => string | null
  ): Promise<Omit<AiMandate, 'id' | 'created_at' | 'created_by'>> {
    if (!input?.objectives?.trim()) throw new BadRequestException('objectives required');
    const actions = input.permittedActions ?? [];
    if (!actions.length || actions.some(a => !allowedActions.includes(a))) {
      throw new BadRequestException(`permitted actions must be a subset of ${allowedActions.join(', ')}`);
    }
    const current = await this.mandate(kind, ref);
    const limits: MandateLimits = { ...DEFAULT_LIMITS, ...(current?.limits ?? {}), ...(input.limits ?? {}) };
    const problem = checkLimits(limits) ?? limitCheck?.(limits) ?? validateRules(input.rules ?? []);
    if (problem) throw new BadRequestException(problem);
    const votingHours = input.votingHours ?? current?.votingHours ?? 6;
    const quorumPct = input.quorumPct ?? current?.quorumPct ?? 10;
    if (!(Number.isInteger(votingHours) && votingHours >= 1 && votingHours <= 24 * 14)) {
      throw new BadRequestException('voting hours must be 1-336');
    }
    if (!(quorumPct > 0 && quorumPct <= 100)) throw new BadRequestException('quorum must be 0-100%');
    const execution = input.execution ?? current?.execution ?? 'vote';
    if (execution !== 'vote' && execution !== 'auto') throw new BadRequestException('execution must be vote or auto');
    const vetoHours = input.vetoHours ?? current?.vetoHours ?? 2;
    const vetoPct = input.vetoPct ?? current?.vetoPct ?? 10;
    if (!(Number.isInteger(vetoHours) && vetoHours >= 0 && vetoHours <= 72)) {
      throw new BadRequestException('veto window must be 0-72 hours');
    }
    if (!(vetoPct > 0 && vetoPct <= 100)) throw new BadRequestException('veto threshold must be 0-100%');

    return {
      vault_kind: kind,
      vault_ref: ref,
      version: (current?.version ?? 0) + 1,
      objectives: input.objectives.trim(),
      rules: input.rules ?? [],
      limits,
      permitted_actions: actions,
      voting_hours: votingHours,
      quorum_pct: String(quorumPct),
      ai_enabled: input.aiEnabled ?? current?.aiEnabled ?? false,
      execution,
      veto_hours: vetoHours,
      veto_pct: String(vetoPct),
    };
  }

  /**
   * Saves a new mandate version. `allowedActions` = what the adapter supports;
   * `limitCheck` lets the adapter enforce its own hard caps (e.g. the contract's).
   */
  async saveMandate(
    kind: string,
    ref: string,
    input: MandateInput,
    by: string | null,
    allowedActions: string[],
    limitCheck?: (l: MandateLimits) => string | null
  ): Promise<MandateView> {
    const row = await this.checkMandate(kind, ref, input, allowedActions, limitCheck);
    return toView(await this.mandates.save({ ...row, created_by: by }));
  }

  // --- decisions -----------------------------------------------------------

  decisionLog(kind: string, ref: string, take = 50): Promise<AiDecisionLog[]> {
    return this.decisions.find({
      where: { vault_kind: kind, vault_ref: ref },
      order: { created_at: 'DESC' },
      take: Math.min(Math.max(take, 1), 200),
    });
  }

  /**
   * One pass: snapshot -> rules -> AI -> adapter validation -> proposal.
   * Scheduled runs only call the AI when a rule fired; manual runs always do
   * (so an admin can ask for a pause or fee review).
   */
  async run(kind: string, ref: string, source: 'schedule' | 'manual'): Promise<RunResult> {
    const adapter = this.adapters.get(kind);
    if (!adapter) throw new NotFoundException(`no AI adapter for ${kind}`);
    const mandate = await this.requireMandate(kind, ref);
    if (source === 'schedule' && !mandate.aiEnabled) return { outcome: 'blocked', reason: 'AI is off for this vault' };
    if (await adapter.hasOpenProposal(ref)) return { outcome: 'blocked', reason: 'a proposal is already open' };

    const snapshot = await adapter.snapshot(ref);
    const now = Date.now();
    const windows = mandate.rules.filter((r): r is MoveRule => r.type === 'move').map(r => r.windowHours);
    const market = await this.market.view(
      snapshot.priceFeed,
      snapshot.assetPrice,
      [24, 168, ...windows],
      now,
      macroInputs(mandate.rules)
    );
    if (snapshot.assets) {
      market.assets = await Promise.all(
        snapshot.assets.map(async a => {
          const { price, changePct } = await this.market.view(a.priceFeed, a.price, [24, 168], now);
          return { key: a.key, price, changePct };
        })
      );
    }
    const evaluation = evaluate(mandate, snapshot, market, {
      lastTriggerAtMs: await this.lastTriggers(kind, ref),
      nowMs: now,
    });

    const log = (
      outcome: DecisionOutcome,
      reason: string,
      extra: Partial<AiDecisionLog> = {}
    ): Promise<AiDecisionLog> =>
      this.decisions.save({
        vault_kind: kind,
        vault_ref: ref,
        mandate_version: mandate.version,
        source,
        triggers: { triggers: evaluation.triggers, skipped: evaluation.skipped, blocked: evaluation.blocked ?? null },
        snapshot,
        outcome,
        reason,
        ...extra,
      });

    if (source === 'schedule' && (evaluation.blocked || evaluation.triggers.length === 0)) {
      // Quiet run: nothing to log (every 15 minutes would flood the audit trail).
      return { outcome: evaluation.blocked ? 'blocked' : 'none', reason: evaluation.blocked ?? 'no rule fired' };
    }
    if (
      source === 'schedule' &&
      allDeclined(evaluation.triggers, await this.recentlyDeclined(kind, ref, mandate.version, now))
    ) {
      return {
        outcome: 'blocked',
        reason: `the AI turned this trigger down less than ${DECLINE_COOLDOWN_HOURS} h ago`,
      };
    }
    // Trade rules respect the global guards; a manual run may still propose pause/fee.
    const triggers = evaluation.blocked ? [] : evaluation.triggers;

    let answer: Awaited<ReturnType<AiDeciderService['decide']>>;
    try {
      answer = await this.decider.decide({
        mandate,
        snapshot,
        market,
        triggers,
        catalog: adapter.actionCatalog(ref, mandate).filter(a => mandate.permittedActions.includes(a.type)),
      });
    } catch (err) {
      const reason = `AI call failed: ${err instanceof Error ? err.message : String(err)}`;
      this.logger.warn(`${kind}/${ref}: ${reason}`);
      const d = await log('error', reason);
      return { outcome: 'error', reason, decisionId: d.id };
    }

    if (!answer.action) {
      const d = await log('none', answer.rationale, { model_output: answer.raw });
      return { outcome: 'none', reason: answer.rationale, decisionId: d.id };
    }
    if (!mandate.permittedActions.includes(answer.action.type)) {
      const reason = `${answer.action.type} is not permitted by the mandate`;
      const d = await log('rejected', reason, { model_output: answer.raw });
      return { outcome: 'rejected', reason, decisionId: d.id };
    }
    const trigger = triggers.find(t => t.ruleId === answer.action?.ruleId);
    if (answer.action.type === 'rebalance' && !trigger) {
      const reason = 'a trade needs a rule that fired';
      const d = await log('rejected', reason, { model_output: answer.raw });
      return { outcome: 'rejected', reason, decisionId: d.id };
    }
    if (trigger && answer.action.side && answer.action.side !== trigger.side) {
      const reason = `the AI chose ${answer.action.side} but rule ${trigger.ruleId} calls for ${trigger.side}`;
      const d = await log('rejected', reason, { model_output: answer.raw });
      return { outcome: 'rejected', reason, decisionId: d.id };
    }
    if (trigger && (answer.action.amountUsd ?? 0) > trigger.maxTradeUsd) {
      answer.action.amountUsd = trigger.maxTradeUsd;
    }
    // Basket vaults: the asset comes from the rule, never from the model.
    if (trigger) answer.action.asset = trigger.asset;

    let concrete: unknown;
    try {
      concrete = await adapter.validate(ref, answer.action, mandate, snapshot);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const d = await log('rejected', reason, { model_output: answer.raw, rule_id: trigger?.ruleId ?? null });
      return { outcome: 'rejected', reason, decisionId: d.id };
    }

    const d = await log('proposed', answer.rationale, { model_output: answer.raw, rule_id: trigger?.ruleId ?? null });
    try {
      const proposalId = await adapter.propose(ref, concrete, answer.rationale, {
        mandateVersion: mandate.version,
        decisionId: d.id,
        trigger,
        snapshot,
      });
      await this.decisions.update(d.id, { proposal_id: proposalId });
      return { outcome: 'proposed', reason: answer.rationale, decisionId: d.id, proposalId };
    } catch (err) {
      const reason = `could not open the proposal: ${err instanceof Error ? err.message : String(err)}`;
      await this.decisions.update(d.id, { outcome: 'error', reason });
      return { outcome: 'error', reason, decisionId: d.id };
    }
  }

  /** Every 15 minutes: run each vault whose mandate has the AI switched on. */
  @Cron('0 */15 * * * *', { name: 'ai-governance-schedule' })
  async schedule(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const latest = await this.mandates
        .createQueryBuilder('m')
        .distinctOn(['m.vault_kind', 'm.vault_ref'])
        .orderBy('m.vault_kind')
        .addOrderBy('m.vault_ref')
        .addOrderBy('m.version', 'DESC')
        .getMany();
      for (const m of latest.filter(x => x.ai_enabled && this.adapters.has(x.vault_kind))) {
        try {
          const r = await this.run(m.vault_kind, m.vault_ref, 'schedule');
          if (r.outcome !== 'none' && r.outcome !== 'blocked') {
            this.logger.log(`${m.vault_kind}/${m.vault_ref}: ${r.outcome} - ${r.reason}`);
          }
        } catch (err) {
          this.logger.error(`${m.vault_kind}/${m.vault_ref}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** Re-evaluates one rule now (before executing a passed trade). */
  async ruleStillHolds(kind: string, ref: string, ruleId: string, snapshot: VaultSnapshot): Promise<string | null> {
    const mandate = await this.requireMandate(kind, ref);
    const rule = mandate.rules.find(r => r.id === ruleId);
    if (!rule) return `rule ${ruleId} is no longer in the mandate`;
    const windows = rule.type === 'move' ? [rule.windowHours] : [];
    const market = await this.market.view(
      snapshot.priceFeed,
      snapshot.assetPrice,
      windows,
      Date.now(),
      macroInputs([rule])
    );
    // Cooldown and gap guards are about opening proposals, not executing them.
    const e = evaluate(
      { rules: [rule], limits: { ...mandate.limits, minGapHours: 0 } },
      { ...snapshot, lastTradeAtMs: null },
      market,
      { lastTriggerAtMs: {}, nowMs: Date.now() }
    );
    if (e.blocked) return e.blocked;
    return e.triggers.length ? null : (e.skipped[0]?.reason ?? `rule ${ruleId} no longer fires`);
  }

  /** Triggers answered with "none" or an invalid action lately, under the same mandate version. */
  private async recentlyDeclined(
    kind: string,
    ref: string,
    mandateVersion: number,
    nowMs: number
  ): Promise<DeclinedTrigger[]> {
    const rows = await this.decisions.find({
      where: {
        vault_kind: kind,
        vault_ref: ref,
        mandate_version: mandateVersion,
        outcome: In(['none', 'rejected']),
        created_at: MoreThan(new Date(nowMs - DECLINE_COOLDOWN_HOURS * 3_600_000)),
      },
    });
    return rows.flatMap(r => (r.triggers as { triggers?: DeclinedTrigger[] } | null)?.triggers ?? []);
  }

  private async lastTriggers(kind: string, ref: string): Promise<Record<string, number>> {
    const rows = await this.decisions.find({
      where: { vault_kind: kind, vault_ref: ref, outcome: 'proposed', rule_id: Not(IsNull()) },
      order: { created_at: 'DESC' },
      take: 200,
    });
    const out: Record<string, number> = {};
    for (const r of rows) if (r.rule_id && !(r.rule_id in out)) out[r.rule_id] = r.created_at.getTime();
    return out;
  }
}

function toView(r: AiMandate): MandateView {
  return {
    version: r.version,
    objectives: r.objectives,
    rules: r.rules ?? [],
    limits: { ...DEFAULT_LIMITS, ...r.limits },
    permittedActions: r.permitted_actions,
    votingHours: r.voting_hours,
    quorumPct: Number(r.quorum_pct),
    aiEnabled: r.ai_enabled,
    execution: (r.execution === 'auto' ? 'auto' : 'vote') as MandateExecution,
    vetoHours: r.veto_hours ?? 2,
    vetoPct: Number(r.veto_pct ?? 10),
  };
}

function checkLimits(l: MandateLimits): string | null {
  const pct = (x: number): boolean => Number.isFinite(x) && x >= 0 && x <= 100;
  if (!pct(l.maxTradePct) || l.maxTradePct === 0) return 'max trade must be 0-100% of NAV';
  if (!pct(l.minStablePct)) return 'min reserve must be 0-100%';
  if (!pct(l.minOutsideVtPct)) return 'outside holder share must be 0-100%';
  if (!(l.minGapHours >= 0) || !(l.ruleCooldownHours >= 0)) return 'gaps must be >= 0 hours';
  if (!(Number.isInteger(l.minFeeBps) && Number.isInteger(l.maxFeeBps) && l.minFeeBps <= l.maxFeeBps)) {
    return 'fee limits must be integers with min <= max';
  }
  return null;
}

/** Feeds and windows the regime rules read (macro signals). */
export function macroInputs(rules: MandateRule[]): { feed: string; windowHours: number }[] {
  return rules
    .filter((r): r is RegimeRule => r.type === 'regime')
    .flatMap(r => r.signals.map(sig => ({ feed: sig.feed, windowHours: r.windowHours })));
}
