import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThanOrEqual, Repository } from 'typeorm';

import { PilotConfigService } from '../pilot-config.service';
import { PilotVaultService, VaultView } from '../vault/pilot-vault.service';

import { MAX_FEE_BPS, MIN_FEE_BPS, PilotAdminTxService } from './pilot-admin-tx.service';
import { PilotAiService } from './pilot-ai.service';
import {
  PilotAction,
  PilotActionType,
  PilotProposal,
  PilotStrategy,
  PilotVote,
  StrategyLimits,
} from './pilot-governance.entities';

import { User } from '@/database/user.entity';

export interface StrategyInput {
  objectives: string;
  limits: StrategyLimits;
  permitted_actions: PilotActionType[];
  voting_hours?: number;
  quorum_pct?: number;
}

const ALL_ACTIONS: PilotActionType[] = ['pause', 'unpause', 'set_fee'];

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

/**
 * Pilot governance: mandate (strategy) -> AI or admin proposal -> VT holder vote
 * (off chain, weight = VT held by the voter's stake key) -> on-chain Admin tx.
 */
@Injectable()
export class PilotGovernanceService {
  private readonly logger = new Logger(PilotGovernanceService.name);
  private finalizing = false;

  constructor(
    private readonly cfg: PilotConfigService,
    private readonly vault: PilotVaultService,
    private readonly ai: PilotAiService,
    private readonly adminTx: PilotAdminTxService,
    @InjectRepository(PilotStrategy) private readonly strategies: Repository<PilotStrategy>,
    @InjectRepository(PilotProposal) private readonly proposals: Repository<PilotProposal>,
    @InjectRepository(PilotVote) private readonly votes: Repository<PilotVote>,
    @InjectRepository(User) private readonly users: Repository<User>
  ) {}

  // --- strategy ------------------------------------------------------------

  async getStrategy(): Promise<PilotStrategy | null> {
    return this.strategies.findOne({ where: { vault_script_hash: this.cfg.vaultScriptHash } });
  }

  async upsertStrategy(input: StrategyInput): Promise<PilotStrategy> {
    const l = input.limits;
    if (!input.objectives?.trim()) throw new BadRequestException('objectives required');
    if (!input.permitted_actions?.length || input.permitted_actions.some(a => !ALL_ACTIONS.includes(a))) {
      throw new BadRequestException(`permitted_actions must be a subset of ${ALL_ACTIONS.join(', ')}`);
    }
    if (!(l && l.minFeeBps >= MIN_FEE_BPS && l.maxFeeBps >= l.minFeeBps && l.maxFeeBps <= MAX_FEE_BPS)) {
      throw new BadRequestException(`fee limits must satisfy ${MIN_FEE_BPS} <= min <= max <= ${MAX_FEE_BPS}`);
    }
    const existing = await this.getStrategy();
    return this.strategies.save({
      ...(existing ?? {}),
      vault_script_hash: this.cfg.vaultScriptHash,
      objectives: input.objectives.trim(),
      limits: l,
      permitted_actions: input.permitted_actions,
      voting_hours: input.voting_hours ?? existing?.voting_hours ?? 24,
      quorum_pct: String(input.quorum_pct ?? existing?.quorum_pct ?? 10),
    });
  }

  // --- proposals -----------------------------------------------------------

  /** Runs the AI against the mandate; opens a proposal when it suggests an action. */
  async aiPropose(): Promise<{ proposal: PilotProposal | null; rationale: string }> {
    const strategy = await this.requireStrategy();
    const view = await this.vault.view();
    const last = await this.proposals.findOne({
      where: { vault_script_hash: this.cfg.vaultScriptHash },
      order: { created_at: 'DESC' },
    });
    const lastXag = Number((last?.inputs as { xagUsd?: number } | undefined)?.xagUsd);
    const move = lastXag > 0 ? ((view.xagUsd - lastXag) / lastXag) * 100 : null;

    const decision = await this.ai.decide(strategy, view, move);
    if (!decision.action) return { proposal: null, rationale: decision.rationale };
    return {
      proposal: await this.open(decision.action, decision.rationale, 'ai', view, strategy),
      rationale: decision.rationale,
    };
  }

  async adminPropose(action: PilotAction, rationale: string): Promise<PilotProposal> {
    const strategy = await this.requireStrategy();
    if (!strategy.permitted_actions.includes(action.type))
      throw new BadRequestException('action not permitted by the mandate');
    // Must work without a price (weekends, Pyth outage): e.g. an emergency pause.
    const view = await this.vault.view().catch(async () => null);
    return this.open(action, rationale, 'admin', view ?? (await this.stateOnlyView()), strategy);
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

  /** Closes ended votes and executes passed proposals. */
  @Cron('0 */5 * * * *', { name: 'catalyst-pilot-governance' })
  async finalize(): Promise<void> {
    if (!this.cfg.vaultScriptHash || this.finalizing) return;
    this.finalizing = true;
    try {
      const strategy = await this.getStrategy();
      const due = await this.proposals.find({
        where: {
          status: 'active',
          voting_ends_at: LessThanOrEqual(new Date()),
          vault_script_hash: this.cfg.vaultScriptHash,
        },
      });
      for (const due_p of due) {
        const p = await this.recount(due_p);
        const { passed } = tally(p, Number(strategy?.quorum_pct ?? 10));
        if (!passed) {
          await this.proposals.update(p.id, { status: 'rejected' });
          continue;
        }
        try {
          const tx = await this.adminTx.execute(p.action);
          await this.proposals.update(p.id, { status: 'executed', execution_tx: tx });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.logger.error(`Pilot proposal ${p.id} execution failed: ${message}`);
          await this.proposals.update(p.id, { status: 'failed', error: message.slice(0, 2000) });
        }
      }
    } finally {
      this.finalizing = false;
    }
  }

  // -------------------------------------------------------------------------

  private async open(
    action: PilotAction,
    rationale: string,
    source: 'ai' | 'admin',
    view: VaultView,
    strategy: PilotStrategy
  ): Promise<PilotProposal> {
    if (await this.proposals.exist({ where: { vault_script_hash: this.cfg.vaultScriptHash, status: 'active' } })) {
      throw new BadRequestException('a proposal is already open');
    }
    return this.proposals.save({
      vault_script_hash: this.cfg.vaultScriptHash,
      action,
      rationale,
      source,
      inputs: {
        navUsd: view.navUsd,
        xagUsd: view.xagUsd,
        usdcxHeld: view.usdcxHeld,
        feeBps: Number(view.state.feeBps),
        pausedUntil: view.state.pausedUntil.toString(),
        marketSession: view.marketSession,
        priceTimestampMs: view.priceTimestampMs,
      },
      supply_at_open: view.state.vtSupply.toString(),
      voting_ends_at: new Date(Date.now() + strategy.voting_hours * 3_600_000),
      status: 'active',
    });
  }

  private async stateOnlyView(): Promise<VaultView> {
    const state = await this.vault.readState();
    return {
      scriptHash: this.cfg.vaultScriptHash,
      state,
      silverUnits: '',
      usdcxHeld: '',
      xagUsd: 0,
      navUsd: 0,
      vtPriceUsd: 0,
      priceTimestampMs: 0,
    };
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

  private async requireStrategy(): Promise<PilotStrategy> {
    const s = await this.getStrategy();
    if (!s) throw new BadRequestException('set the vault strategy first');
    return s;
  }

  /** VT held across all addresses of the stake key (Koios account_assets). */
  private async vtBalance(stakeAddress: string): Promise<bigint> {
    const state = await this.vault.readState();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.cfg.koiosToken) headers.Authorization = `Bearer ${this.cfg.koiosToken}`;
    const res = await fetch(`${this.cfg.koiosUrl}/account_assets`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ _stake_addresses: [stakeAddress] }),
    });
    if (!res.ok) throw new BadRequestException(`balance lookup failed: ${res.status}`);
    const rows = (await res.json()) as { policy_id: string; asset_name: string; quantity: string }[];
    return rows
      .filter(r => r.policy_id === this.cfg.vaultScriptHash && r.asset_name === state.vtName)
      .reduce((a, r) => a + BigInt(r.quantity), 0n);
  }
}
