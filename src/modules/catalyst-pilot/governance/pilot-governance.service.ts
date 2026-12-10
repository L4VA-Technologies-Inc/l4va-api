import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThanOrEqual, Repository } from 'typeorm';

import { PilotConfigService } from '../pilot-config.service';
import { VaultState } from '../vault/liquid-vault.codec';
import { PilotVaultService } from '../vault/pilot-vault.service';

import { MAX_FEE_BPS, MIN_FEE_BPS, PilotAdminTxService } from './pilot-admin-tx.service';
import { PILOT_ACTIONS, PilotAction, PilotProposal, PilotVote } from './pilot-governance.entities';
import { PilotHoldersService } from './pilot-holders.service';
import { PILOT_KIND, PilotSnapshotService } from './pilot-snapshot.service';

import { User } from '@/database/user.entity';
import { AiGovernanceService, MandateInput, RunResult } from '@/modules/ai-governance/ai-governance.service';
import { MandateLimits, MandateView, ProposeContext } from '@/modules/ai-governance/ai-governance.types';

/** Sends of one passed proposal before giving up (each expired unseen). */
const MAX_EXECUTION_ATTEMPTS = 3;

/** Outcome of a closed vote (pure, unit tested). */
export function tally(
  p: Pick<PilotProposal, 'yes_weight' | 'no_weight' | 'supply_at_open'>,
  quorumPct: number
): {
  passed: boolean;
  quorumMet: boolean;
} {
  const yes = BigInt(p.yes_weight);
  const no = BigInt(p.no_weight);
  const supply = BigInt(p.supply_at_open);
  // quorum: (yes + no) / supply >= quorumPct / 100, in integers (pct with 2 decimals)
  const quorumMet = supply > 0n && (yes + no) * 10_000n >= supply * BigInt(Math.round(quorumPct * 100));
  return { quorumMet, passed: quorumMet && yes > no };
}

/** Mandate limits must stay inside what the contract datum allows (else proposals fail on chain). */
export function contractLimitProblem(l: MandateLimits, state: VaultState | null): string | null {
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
    private readonly cfg: PilotConfigService,
    private readonly vault: PilotVaultService,
    private readonly snapshots: PilotSnapshotService,
    private readonly holders: PilotHoldersService,
    private readonly ai: AiGovernanceService,
    private readonly adminTx: PilotAdminTxService,
    @InjectRepository(PilotProposal) private readonly proposals: Repository<PilotProposal>,
    @InjectRepository(PilotVote) private readonly votes: Repository<PilotVote>,
    @InjectRepository(User) private readonly users: Repository<User>
  ) {}

  // --- mandate -------------------------------------------------------------

  getMandate(): Promise<MandateView | null> {
    return this.ai.mandate(PILOT_KIND, this.cfg.vaultScriptHash);
  }

  mandateVersions(): ReturnType<AiGovernanceService['versions']> {
    return this.ai.versions(PILOT_KIND, this.cfg.vaultScriptHash);
  }

  async saveMandate(input: MandateInput, userId: string | null): Promise<MandateView> {
    const state = await this.vault.readState().catch(() => null);
    return this.ai.saveMandate(PILOT_KIND, this.cfg.vaultScriptHash, input, userId, PILOT_ACTIONS, l =>
      contractLimitProblem(l, state)
    );
  }

  // --- proposals -----------------------------------------------------------

  /** Manual AI run (admin): may propose a pause or fee change even without a trigger. */
  aiPropose(): Promise<RunResult> {
    return this.ai.run(PILOT_KIND, this.cfg.vaultScriptHash, 'manual');
  }

  async adminPropose(action: PilotAction, rationale: string): Promise<PilotProposal> {
    const mandate = await this.requireMandate();
    if (!mandate.permittedActions.includes(action.type)) {
      throw new BadRequestException('action not permitted by the mandate');
    }
    if (action.type === 'rebalance') {
      await this.vault.previewRebalance(action.side, BigInt(action.units)).catch(err => {
        throw new BadRequestException(err instanceof Error ? err.message : String(err));
      });
    }
    // Must work without a price (weekends, Pyth outage): e.g. an emergency pause.
    const inputs = await this.inputs();
    return this.open(action, rationale, 'admin', inputs, mandate);
  }

  /** Called by the AI adapter once the core has validated the action. */
  async openAiProposal(action: PilotAction, rationale: string, ctx: ProposeContext): Promise<PilotProposal> {
    const mandate = await this.requireMandate();
    return this.open(action, rationale, 'ai', { ...ctx.snapshot, extra: ctx.snapshot.extra }, mandate, ctx);
  }

  hasOpen(): Promise<boolean> {
    return this.proposals.exist({ where: { vault_script_hash: this.cfg.vaultScriptHash, status: 'active' } });
  }

  list(): Promise<PilotProposal[]> {
    return this.proposals.find({
      where: { vault_script_hash: this.cfg.vaultScriptHash },
      order: { created_at: 'DESC' },
      take: 50,
    });
  }

  async vote(userId: string, proposalId: string, support: boolean): Promise<PilotProposal> {
    const p = await this.proposals.findOne({ where: { id: proposalId } });
    if (!p) throw new NotFoundException('proposal not found');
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

    const weight = await this.vtBalance(user.stake_address);
    if (weight <= 0n) throw new ForbiddenException('only vault token holders can vote');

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
    if (!this.cfg.vaultScriptHash || this.finalizing) return;
    this.finalizing = true;
    try {
      await this.confirmSubmitted();
      const mandate = await this.getMandate();
      const due = await this.proposals.find({
        where: {
          status: 'active',
          voting_ends_at: LessThanOrEqual(new Date()),
          vault_script_hash: this.cfg.vaultScriptHash,
        },
      });
      for (const due_p of due) {
        const p = await this.recount(due_p);
        const { passed } = tally(p, mandate?.quorumPct ?? 10);
        if (!passed) {
          await this.proposals.update(p.id, { status: 'rejected' });
          continue;
        }
        await this.send(p);
      }
    } finally {
      this.finalizing = false;
    }
  }

  /** submitted -> executed once on chain; expired unseen -> resend (if still valid) or failed. */
  private async confirmSubmitted(): Promise<void> {
    const sent = await this.proposals.find({
      where: { status: 'submitted', vault_script_hash: this.cfg.vaultScriptHash },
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
          await this.send(p);
        }
      }
    }
  }

  /** Re-checks a passed proposal and sends its tx (status submitted). */
  private async send(p: PilotProposal): Promise<void> {
    const stale = await this.staleReason(p.action);
    if (stale) {
      await this.proposals.update(p.id, { status: 'expired', error: stale.slice(0, 2000) });
      return;
    }
    try {
      const sent = await this.adminTx.execute(p.action);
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
  private async staleReason(action: PilotAction): Promise<string | null> {
    if (action.type !== 'rebalance') return null;
    try {
      if (action.ruleId) {
        const { snapshot } = await this.snapshots.snapshot();
        const reason = await this.ai.ruleStillHolds(PILOT_KIND, this.cfg.vaultScriptHash, action.ruleId, {
          ...snapshot,
          // Ownership changes after the vote do not undo it.
          outsideVtPct: 100,
        });
        if (reason) return `condition no longer holds: ${reason}`;
      }
      await this.vault.previewRebalance(action.side, BigInt(action.units));
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  private async open(
    action: PilotAction,
    rationale: string,
    source: 'ai' | 'admin',
    inputs: Record<string, unknown>,
    mandate: MandateView,
    ctx?: ProposeContext
  ): Promise<PilotProposal> {
    if (await this.hasOpen()) throw new BadRequestException('a proposal is already open');
    const state = await this.vault.readState();
    const own = await this.holders.ownVt(state.vtName);
    const outside = state.vtSupply - own;
    if (outside <= 0n) throw new BadRequestException('no VT is held outside our own wallets yet: nobody can vote');
    return this.proposals.save({
      vault_script_hash: this.cfg.vaultScriptHash,
      action,
      rationale,
      source,
      inputs: jsonSafe(inputs),
      supply_at_open: outside.toString(),
      own_vt_at_open: own.toString(),
      mandate_version: mandate.version,
      decision_id: ctx?.decisionId ?? null,
      trigger: ctx?.trigger ? jsonSafe(ctx.trigger) : null,
      voting_ends_at: new Date(Date.now() + mandate.votingHours * 3_600_000),
      status: 'active',
    });
  }

  /** What the vault looked like when the proposal opened; works without a price. */
  private async inputs(): Promise<Record<string, unknown>> {
    try {
      return (await this.snapshots.snapshot()).snapshot as unknown as Record<string, unknown>;
    } catch {
      const st = await this.vault.readState();
      return { feeBps: Number(st.feeBps), pausedUntil: st.pausedUntil.toString(), note: 'no price available' };
    }
  }

  /**
   * Counts each vote at min(weight when cast, balance now): VT moved to another wallet
   * after voting stops counting for the first wallet (no double voting by transfer).
   */
  private async recount(p: PilotProposal): Promise<PilotProposal> {
    const cast = await this.votes.find({ where: { proposal_id: p.id } });
    let yes = 0n;
    let no = 0n;
    for (const v of cast) {
      const now = await this.vtBalance(v.stake_address);
      const w = BigInt(v.weight) < now ? BigInt(v.weight) : now;
      if (w.toString() !== v.weight) await this.votes.update(v.id, { weight: w.toString() });
      if (v.support) yes += w;
      else no += w;
    }
    await this.proposals.update(p.id, { yes_weight: yes.toString(), no_weight: no.toString() });
    return { ...p, yes_weight: yes.toString(), no_weight: no.toString() };
  }

  private async requireMandate(): Promise<MandateView> {
    const m = await this.getMandate();
    if (!m) throw new BadRequestException('set the vault mandate first');
    return m;
  }

  private async vtBalance(stakeAddress: string): Promise<bigint> {
    const state = await this.vault.readState();
    return this.holders.vtBalance([stakeAddress], state.vtName);
  }
}

/** bigint -> string for jsonb columns. */
function jsonSafe<T>(v: T): Record<string, unknown> {
  return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));
}
