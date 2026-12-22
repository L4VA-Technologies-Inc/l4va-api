import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, LessThanOrEqual, Repository } from 'typeorm';

import { defaultBasketMandate } from '../basket/basket-templates';
import type { VaultCore } from '../basket/basket-vault.service';
import { pilotEnabled } from '../pilot-enabled';
import { PilotVaultRegistryService } from '../registry/pilot-vault-registry.service';
import type { PilotVaultRef } from '../registry/pilot-vault.ref';
import { PilotVaultService } from '../vault/pilot-vault.service';
import { defaultMandate } from '../vault/vault-templates';

import { MAX_FEE_BPS, MIN_FEE_BPS, PilotAdminTxService } from './pilot-admin-tx.service';
import {
  PILOT_ACTIONS,
  PilotAction,
  PilotMarketAction,
  PilotProposal,
  PilotProposalMode,
  PilotVote,
} from './pilot-governance.entities';
import { PilotHoldersService } from './pilot-holders.service';
import { PILOT_KIND, PilotSnapshotService } from './pilot-snapshot.service';

import { User } from '@/database/user.entity';
import { AiGovernanceService, MandateInput, RunResult } from '@/modules/ai-governance/ai-governance.service';
import { MandateLimits, MandateView, ProposeContext } from '@/modules/ai-governance/ai-governance.types';

/** pg advisory lock id of the finalize job: one API replica at a time. */
const FINALIZE_LOCK_ID = 0x4c34_5041; // "L4PA"

/** A vote counts at min(balance when cast, balance at close, balance when the proposal opened). */
export function voteWeight(cast: bigint, now: bigint, snapshot: Record<string, string> | null, stake: string): bigint {
  let w = cast < now ? cast : now;
  if (snapshot) {
    const atOpen = BigInt(snapshot[stake] ?? '0');
    if (atOpen < w) w = atOpen;
  }
  return w;
}

/** Sends of one passed proposal before giving up (each expired unseen). */
const MAX_EXECUTION_ATTEMPTS = 3;

/**
 * Outcome of a closed vote (pure, unit tested).
 * vote: quorum of outside VT took part and "yes" outweighs "no".
 * veto: passes unless "no" reaches `vetoPct` of outside VT and outweighs "yes".
 */
export function tally(
  p: Pick<PilotProposal, 'yes_weight' | 'no_weight' | 'supply_at_open'> & { mode?: PilotProposalMode },
  quorumPct: number,
  vetoPct = 10
): {
  passed: boolean;
  quorumMet: boolean;
  vetoed?: boolean;
} {
  const yes = BigInt(p.yes_weight);
  const no = BigInt(p.no_weight);
  const supply = BigInt(p.supply_at_open);
  const pct = (x: number): bigint => BigInt(Math.round(x * 100));
  if (p.mode === 'veto') {
    const vetoed = supply > 0n && no * 10_000n >= supply * pct(vetoPct) && no > yes;
    return { quorumMet: true, vetoed, passed: !vetoed };
  }
  // quorum: (yes + no) / supply >= quorumPct / 100, in integers (pct with 2 decimals)
  const quorumMet = supply > 0n && (yes + no) * 10_000n >= supply * pct(quorumPct);
  return { quorumMet, passed: quorumMet && yes > no };
}

/** Mandate limits must stay inside what the contract datum allows (else proposals fail on chain). */
export function contractLimitProblem(l: MandateLimits, state: Pick<VaultCore, 'rebalance'> | null): string | null {
  if (l.minFeeBps < MIN_FEE_BPS || l.maxFeeBps > MAX_FEE_BPS) {
    return `fee limits must be within ${MIN_FEE_BPS}-${MAX_FEE_BPS} bps (contract)`;
  }
  if (!state) return null;
  const r = state.rebalance;
  if (l.maxTradePct * 100 > Number(r.maxTradeBps)) {
    return `max trade ${l.maxTradePct}% is above the contract cap ${Number(r.maxTradeBps) / 100}%`;
  }
  if (l.minStablePct * 100 < Number(r.minReserveBps)) {
    return `USDCx reserve ${l.minStablePct}% is below the contract floor ${Number(r.minReserveBps) / 100}%`;
  }
  if (l.minGapHours * 3_600_000 < Number(r.minGapMs)) {
    return `gap ${l.minGapHours} h is shorter than the contract's ${Number(r.minGapMs) / 3_600_000} h`;
  }
  return null;
}

/**
 * Pilot governance: mandate (versioned, in ai_mandate) -> AI or admin proposal ->
 * vote by OUTSIDE VT holders (off chain, weight = VT held by the voter's stake key;
 * our own stake keys cannot vote and are not in the quorum base) -> on-chain tx.
 */
@Injectable()
export class PilotGovernanceService {
  private readonly logger = new Logger(PilotGovernanceService.name);
  private finalizing = false;

  constructor(
    private readonly registry: PilotVaultRegistryService,
    private readonly vault: PilotVaultService,
    private readonly snapshots: PilotSnapshotService,
    private readonly holders: PilotHoldersService,
    private readonly ai: AiGovernanceService,
    private readonly adminTx: PilotAdminTxService,
    @InjectRepository(PilotProposal) private readonly proposals: Repository<PilotProposal>,
    @InjectRepository(PilotVote) private readonly votes: Repository<PilotVote>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly dataSource: DataSource
  ) {}

  // --- mandate -------------------------------------------------------------

  getMandate(v: PilotVaultRef): Promise<MandateView | null> {
    return this.ai.mandate(PILOT_KIND, v.scriptHash);
  }

  mandateVersions(v: PilotVaultRef): ReturnType<AiGovernanceService['versions']> {
    return this.ai.versions(PILOT_KIND, v.scriptHash);
  }

  /**
   * Mandate change. Holders own the envelope: once outside holders exist, a new mandate is
   * put to a holder vote (quorum + majority) and applies only if it passes. Before that
   * (new vault, nobody outside to vote) it applies directly.
   */
  async saveMandate(
    v: PilotVaultRef,
    input: MandateInput,
    userId: string | null,
    rationale?: string
  ): Promise<{ mandate?: MandateView; proposal?: PilotProposal }> {
    const state = await this.vault.readCore(v).catch(() => null);
    const current = await this.getMandate(v);
    // Validate now, so a broken mandate never reaches a vote.
    await this.ai.checkMandate(PILOT_KIND, v.scriptHash, input, PILOT_ACTIONS, l => contractLimitProblem(l, state));
    const outside = state ? state.vtSupply - (await this.holders.ownVt(v, state.vtName)) : 0n;
    if (!current || outside <= 0n) return { mandate: await this.applyMandate(v, input, userId) };
    const action: PilotAction = { type: 'mandate', mandate: input };
    const why = rationale?.trim() || `Mandate change proposed by ${userId ?? 'admin'}`;
    return { proposal: await this.open(v, action, why, 'admin', await this.inputs(v), current) };
  }

  private applyMandate(v: PilotVaultRef, input: MandateInput, by: string | null): Promise<MandateView> {
    return this.vault.readCore(v).then(
      state =>
        this.ai.saveMandate(PILOT_KIND, v.scriptHash, input, by, PILOT_ACTIONS, l => contractLimitProblem(l, state)),
      () => this.ai.saveMandate(PILOT_KIND, v.scriptHash, input, by, PILOT_ACTIONS, l => contractLimitProblem(l, null))
    );
  }

  /** Saves the strategy's starting mandate (AI off) when the vault has none yet. */
  async ensureDefaultMandate(v: PilotVaultRef): Promise<MandateView | null> {
    if (await this.getMandate(v)) return null;
    const start =
      v.kind === 'basket' && v.basket ? defaultBasketMandate(v.basket) : defaultMandate(v.strategy, v.asset);
    return this.applyMandate(v, start, 'factory');
  }

  // --- proposals -----------------------------------------------------------

  /** Manual AI run (admin): may propose a pause or fee change even without a trigger. */
  aiPropose(v: PilotVaultRef): Promise<RunResult> {
    return this.ai.run(PILOT_KIND, v.scriptHash, 'manual');
  }

  async adminPropose(v: PilotVaultRef, action: PilotAction, rationale: string): Promise<PilotProposal> {
    if (action.type === 'mandate') {
      const r = await this.saveMandate(v, action.mandate, 'admin', rationale);
      if (!r.proposal) throw new BadRequestException('no outside holders yet: the mandate was applied directly');
      return r.proposal;
    }
    const mandate = await this.requireMandate(v);
    if (!mandate.permittedActions.includes(action.type)) {
      throw new BadRequestException('action not permitted by the mandate');
    }
    if (action.type === 'rebalance') {
      await this.vault.previewRebalance(v, action.side, BigInt(action.units), 0n, action.asset).catch(err => {
        throw new BadRequestException(err instanceof Error ? err.message : String(err));
      });
    }
    // Must work without a price (weekends, Pyth outage): e.g. an emergency pause.
    const inputs = await this.inputs(v);
    return this.open(v, action, rationale, 'admin', inputs, mandate);
  }

  /** Called by the AI adapter once the core has validated the action. */
  async openAiProposal(
    v: PilotVaultRef,
    action: PilotMarketAction,
    rationale: string,
    ctx: ProposeContext
  ): Promise<PilotProposal> {
    const mandate = await this.requireMandate(v);
    return this.open(v, action, rationale, 'ai', { ...ctx.snapshot, extra: ctx.snapshot.extra }, mandate, ctx);
  }

  hasOpen(v: Pick<PilotVaultRef, 'scriptHash'>): Promise<boolean> {
    return this.proposals.exist({ where: { vault_script_hash: v.scriptHash, status: 'active' } });
  }

  list(v: PilotVaultRef): Promise<PilotProposal[]> {
    return this.proposals.find({
      where: { vault_script_hash: v.scriptHash },
      order: { created_at: 'DESC' },
      take: 50,
    });
  }

  async vote(userId: string, proposalId: string, support: boolean): Promise<PilotProposal> {
    const p = await this.proposals.findOne({ where: { id: proposalId } });
    if (!p) throw new NotFoundException('proposal not found');
    const v = await this.registry.byScriptHash(p.vault_script_hash);
    if (p.status !== 'active' || p.voting_ends_at.getTime() <= Date.now()) {
      throw new BadRequestException('voting is closed');
    }
    const user = await this.users.findOne({ where: { id: userId } });
    if (!user?.stake_address) throw new ForbiddenException('connect a Cardano wallet to vote');
    if (this.holders.isOwn(user.stake_address)) {
      throw new ForbiddenException('team wallets do not vote on the pilot vault');
    }
    if (await this.votes.exist({ where: { proposal_id: p.id, stake_address: user.stake_address } })) {
      throw new BadRequestException('this wallet already voted');
    }

    const balance = await this.vtBalance(v, user.stake_address);
    const weight = voteWeight(balance, balance, p.holder_snapshot, user.stake_address);
    if (weight <= 0n) {
      throw new ForbiddenException(
        p.holder_snapshot && balance > 0n
          ? 'only VT held when the proposal opened can vote on it'
          : 'only vault token holders can vote'
      );
    }

    await this.votes.save({
      proposal_id: p.id,
      stake_address: user.stake_address,
      user_id: userId,
      support,
      weight: weight.toString(),
    });
    const column = support ? 'yes_weight' : 'no_weight';
    await this.proposals.increment({ id: p.id }, column, weight.toString() as never);
    return this.proposals.findOneOrFail({ where: { id: p.id } });
  }

  /**
   * Every 5 minutes: confirms sent txs (resending ones that expired unseen), then
   * closes ended votes and sends passed proposals (re-checking trades first).
   */
  @Cron('0 */5 * * * *', { name: 'catalyst-pilot-governance' })
  async finalize(): Promise<void> {
    if (!pilotEnabled() || this.finalizing) return;
    this.finalizing = true;
    // Several API replicas run this cron: a session advisory lock makes sure only one
    // of them confirms / sends at a time (else a passed proposal could be sent twice).
    const runner = this.dataSource.createQueryRunner();
    let locked = false;
    try {
      await runner.connect();
      const [row] = await runner.query('SELECT pg_try_advisory_lock($1) AS ok', [FINALIZE_LOCK_ID]);
      locked = row?.ok === true;
      if (!locked) return;
      for (const v of await this.registry.live()) {
        try {
          await this.finalizeVault(v);
        } catch (err) {
          this.logger.error(`Pilot ${v.slug} finalize failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } finally {
      if (locked) await runner.query('SELECT pg_advisory_unlock($1)', [FINALIZE_LOCK_ID]).catch(() => undefined);
      await runner.release().catch(() => undefined);
      this.finalizing = false;
    }
  }

  private async finalizeVault(v: PilotVaultRef): Promise<void> {
    await this.confirmSubmitted(v);
    const mandate = await this.getMandate(v);
    const due = await this.proposals.find({
      where: { status: 'active', voting_ends_at: LessThanOrEqual(new Date()), vault_script_hash: v.scriptHash },
    });
    for (const due_p of due) {
      const p = await this.recount(v, due_p);
      const { passed } = tally(p, mandate?.quorumPct ?? 10, mandate?.vetoPct ?? 10);
      if (!passed) {
        await this.proposals.update(p.id, { status: 'rejected' });
        continue;
      }
      await this.send(v, p);
    }
  }

  /** submitted -> executed once on chain; expired unseen -> resend (if still valid) or failed. */
  private async confirmSubmitted(v: PilotVaultRef): Promise<void> {
    const sent = await this.proposals.find({
      where: { status: 'submitted', vault_script_hash: v.scriptHash },
    });
    for (const p of sent) {
      if (!p.execution_tx) continue;
      const validTo = p.execution_valid_to?.getTime() ?? 0;
      const { status } = await this.vault
        .txStatus(p.execution_tx, validTo)
        .catch(() => ({ status: 'pending' as const }));
      if (status === 'confirmed') {
        await this.proposals.update(p.id, { status: 'executed', executed_at: new Date() });
      } else if (status === 'expired') {
        if (p.execution_attempts >= MAX_EXECUTION_ATTEMPTS) {
          await this.proposals.update(p.id, {
            status: 'failed',
            error: `transaction expired unconfirmed ${p.execution_attempts} times`,
          });
        } else {
          this.logger.warn(`Pilot proposal ${p.id}: tx ${p.execution_tx} expired unseen, resending`);
          await this.send(v, p);
        }
      }
    }
  }

  /** Re-checks a passed proposal and sends its tx (status submitted). */
  private async send(v: PilotVaultRef, p: PilotProposal): Promise<void> {
    if (v.status === 'retired') {
      await this.proposals.update(p.id, { status: 'expired', error: 'vault retired' });
      return;
    }
    const stale = await this.staleReason(v, p.action, p.mandate_version);
    if (stale) {
      await this.proposals.update(p.id, { status: 'expired', error: stale.slice(0, 2000) });
      return;
    }
    if (p.action.type === 'mandate') {
      // Off chain: the approved mandate becomes the new version.
      try {
        const m = await this.applyMandate(v, p.action.mandate, `vote:${p.id}`);
        await this.proposals.update(p.id, {
          status: 'executed',
          executed_at: new Date(),
          error: `mandate v${m.version}`,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await this.proposals.update(p.id, { status: 'failed', error: message.slice(0, 2000) });
      }
      return;
    }
    try {
      const sent = await this.adminTx.execute(v, p.action as PilotMarketAction);
      await this.proposals.update(p.id, {
        status: 'submitted',
        execution_tx: sent.txHash,
        execution_valid_to: new Date(sent.validToMs),
        execution_attempts: p.execution_attempts + 1,
        error: null,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Pilot proposal ${p.id} execution failed: ${message}`);
      await this.proposals.update(p.id, { status: 'failed', error: message.slice(0, 2000) });
    }
  }

  // -------------------------------------------------------------------------

  /** A passed trade runs only if its rule still fires and the contract limits still hold. */
  private async staleReason(
    v: PilotVaultRef,
    action: PilotAction,
    mandateVersion: number | null
  ): Promise<string | null> {
    // The mandate is what holders voted under: if it changed since, the vote no longer applies.
    const mandate = await this.getMandate(v);
    if (!mandate) return 'the vault mandate was removed';
    if (mandateVersion !== null && mandate.version !== mandateVersion) {
      return `mandate changed since the proposal opened (v${mandateVersion} -> v${mandate.version})`;
    }
    if (action.type === 'mandate') return null;
    if (!mandate.permittedActions.includes(action.type)) return 'action no longer permitted by the mandate';
    if (action.type !== 'rebalance') return null;
    try {
      if (action.ruleId) {
        const { snapshot } = await this.snapshots.snapshot(v);
        const reason = await this.ai.ruleStillHolds(PILOT_KIND, v.scriptHash, action.ruleId, {
          ...snapshot,
          // Ownership changes after the vote do not undo it.
          outsideVtPct: 100,
        });
        if (reason) return `condition no longer holds: ${reason}`;
      }
      await this.vault.previewRebalance(v, action.side, BigInt(action.units), 0n, action.asset);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  private async open(
    v: PilotVaultRef,
    action: PilotAction,
    rationale: string,
    source: 'ai' | 'admin',
    inputs: Record<string, unknown>,
    mandate: MandateView,
    ctx?: ProposeContext
  ): Promise<PilotProposal> {
    if (v.status === 'retired') throw new BadRequestException('this vault is retired');
    if (await this.hasOpen(v)) throw new BadRequestException('a proposal is already open');
    const state = await this.vault.readCore(v);
    const own = await this.holders.ownVt(v, state.vtName);
    const outside = state.vtSupply - own;
    // Mandate changes always need a holder vote; actions inside an `auto` mandate only a veto window.
    const mode: PilotProposalMode = action.type !== 'mandate' && mandate.execution === 'auto' ? 'veto' : 'vote';
    const windowHours = mode === 'veto' ? mandate.vetoHours : mandate.votingHours;
    if (mode === 'vote' && outside <= 0n) {
      throw new BadRequestException('no VT is held outside our own wallets yet: nobody can vote');
    }
    const holderSnapshot = await this.holders.holderSnapshot(v, state.vtName);
    return this.proposals.save({
      vault_script_hash: v.scriptHash,
      action,
      rationale,
      source,
      inputs: jsonSafe(inputs),
      supply_at_open: outside.toString(),
      holder_snapshot: holderSnapshot,
      own_vt_at_open: own.toString(),
      mandate_version: mandate.version,
      decision_id: ctx?.decisionId ?? null,
      trigger: ctx?.trigger ? jsonSafe(ctx.trigger) : null,
      mode,
      voting_ends_at: new Date(Date.now() + windowHours * 3_600_000),
      status: 'active',
    });
  }

  /** What the vault looked like when the proposal opened; works without a price. */
  private async inputs(v: PilotVaultRef): Promise<Record<string, unknown>> {
    try {
      return (await this.snapshots.snapshot(v)).snapshot as unknown as Record<string, unknown>;
    } catch {
      const st = await this.vault.readCore(v);
      return { feeBps: Number(st.feeBps), pausedUntil: st.pausedUntil.toString(), note: 'no price available' };
    }
  }

  /**
   * Counts each vote at min(weight when cast, balance now): VT moved to another wallet
   * after voting stops counting for the first wallet (no double voting by transfer).
   */
  private async recount(v: PilotVaultRef, p: PilotProposal): Promise<PilotProposal> {
    const cast = await this.votes.find({ where: { proposal_id: p.id } });
    let yes = 0n;
    let no = 0n;
    for (const vote of cast) {
      const now = await this.vtBalance(v, vote.stake_address);
      const w = voteWeight(BigInt(vote.weight), now, p.holder_snapshot, vote.stake_address);
      if (w.toString() !== vote.weight) await this.votes.update(vote.id, { weight: w.toString() });
      if (vote.support) yes += w;
      else no += w;
    }
    await this.proposals.update(p.id, { yes_weight: yes.toString(), no_weight: no.toString() });
    return { ...p, yes_weight: yes.toString(), no_weight: no.toString() };
  }

  private async requireMandate(v: PilotVaultRef): Promise<MandateView> {
    const m = await this.getMandate(v);
    if (!m) throw new BadRequestException('set the vault mandate first');
    return m;
  }

  private async vtBalance(v: PilotVaultRef, stakeAddress: string): Promise<bigint> {
    const state = await this.vault.readCore(v);
    return this.holders.vtBalance(v, [stakeAddress], state.vtName);
  }
}

/** bigint -> string for jsonb columns. */
function jsonSafe<T>(v: T): Record<string, unknown> {
  return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));
}
