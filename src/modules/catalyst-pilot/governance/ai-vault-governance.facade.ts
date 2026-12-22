import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';

import { pilotEnabled } from '../pilot-enabled';
import { PilotVault } from '../registry/pilot-vault.entity';
import { PilotVaultRef, toRef } from '../registry/pilot-vault.ref';
import { PilotVaultService } from '../vault/pilot-vault.service';

import { PilotProposal, PilotVote } from './pilot-governance.entities';
import type { PilotAction } from './pilot-governance.entities';
import { PilotGovernanceService } from './pilot-governance.service';
import { PilotHoldersService } from './pilot-holders.service';

import { User } from '@/database/user.entity';
import { ProposalStatus, ProposalType } from '@/types/proposal.types';
import { VoteType } from '@/types/vote.types';

/**
 * Governance facade for AI vaults (archetype ai_liquid), phase 1 of
 * catalyst-pilot/18-ai-vaults-as-regular-vaults.md: the regular governance endpoints serve the
 * pilot proposals in their own shapes, so the vault page, proposal view and voting work as for
 * any vault. Storage, veto mode, own-wallet exclusion and execution stay in the pilot engine.
 */

const STATUS: Record<PilotProposal['status'], ProposalStatus> = {
  active: ProposalStatus.ACTIVE,
  passed: ProposalStatus.PASSED,
  submitted: ProposalStatus.PASSED,
  executed: ProposalStatus.EXECUTED,
  rejected: ProposalStatus.REJECTED,
  failed: ProposalStatus.REJECTED,
  expired: ProposalStatus.REJECTED,
};

const TYPE: Record<PilotAction['type'], ProposalType> = {
  rebalance: ProposalType.AI_REBALANCE,
  mandate: ProposalType.MANDATE_CHANGE,
  pause: ProposalType.PAUSE,
  unpause: ProposalType.UNPAUSE,
  set_fee: ProposalType.SET_FEE,
};

const usd = (n: number): string => `$${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;

/** Amount of a vault asset in people units (ADA for lovelace, token units otherwise). */
function amount(units: string, v: PilotVaultRef, a: Extract<PilotAction, { type: 'rebalance' }>): string {
  const asset = a.asset !== undefined ? v.assets[a.asset] : v.asset;
  const isAda = asset?.mainnet?.policyId === '';
  if (isAda) return `${(Number(units) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 })} ADA`;
  return `${units} ${asset?.label ?? 'asset'} unit${units === '1' ? '' : 's'}`;
}

/** Proposal title, as the pilot UI words it. Pure. */
export function pilotProposalTitle(action: PilotAction, v: PilotVaultRef): string {
  switch (action.type) {
    case 'rebalance': {
      const what = amount(action.units, v, action);
      const est = action.estimatedUsd ? ` (~${usd(action.estimatedUsd)})` : '';
      return action.side === 'buy' ? `Buy ${what}${est} with USDCx` : `Sell ${what}${est} for USDCx`;
    }
    case 'mandate':
      return `Change the AI mandate (${action.mandate.rules?.length ?? 0} rule(s))`;
    case 'pause':
      return `Pause buying, redeeming and trading for ${action.hours ?? 72} h`;
    case 'unpause':
      return 'Resume buying and redeeming';
    case 'set_fee':
      return `Set the fee to ${(action.feeBps / 100).toFixed(2)}%`;
  }
}

/** Share of the outside supply at open, percent (2 decimals). */
const pct = (w: string, supply: string): number => {
  const s = BigInt(supply || '0');
  return s > 0n ? Number((BigInt(w || '0') * 10_000n) / s) / 100 : 0;
};

/** A pilot proposal in the shape of GET /governance/vaults/:id/proposals items. Pure. */
export function toProposalItem(p: PilotProposal, v: PilotVaultRef, selectedVote: VoteType | null) {
  const trigger = (p.trigger as { reason?: string } | null)?.reason;
  return {
    id: p.id,
    title: pilotProposalTitle(p.action, v),
    description: [trigger ? `Rule triggered: ${trigger}` : null, p.rationale].filter(Boolean).join('\n\n'),
    proposalType: TYPE[p.action.type],
    creatorId: p.source,
    status: STATUS[p.status],
    createdAt: p.created_at,
    endDate: p.voting_ends_at.toISOString(),
    abstain: false,
    selectedVote,
    executionError: ['failed', 'expired', 'rejected'].includes(p.status) && p.error ? p.error : undefined,
    votes: { yes: pct(p.yes_weight, p.supply_at_open), no: pct(p.no_weight, p.supply_at_open), abstain: 0 },
    /** AI vault specifics: veto vs vote mode, who proposed, the on-chain execution. */
    aiProposal: {
      mode: p.mode,
      source: p.source,
      action: p.action,
      pilotStatus: p.status,
      mandateVersion: p.mandate_version,
      executionTx: p.execution_tx,
      executedAt: p.executed_at,
      inputs: p.inputs,
    },
  };
}

@Injectable()
export class AiVaultGovernanceFacade {
  constructor(
    @InjectRepository(PilotVault) private readonly vaults: Repository<PilotVault>,
    @InjectRepository(PilotProposal) private readonly proposals: Repository<PilotProposal>,
    @InjectRepository(PilotVote) private readonly votes: Repository<PilotVote>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly governance: PilotGovernanceService,
    private readonly holders: PilotHoldersService,
    private readonly vault: PilotVaultService
  ) {}

  /** Pilot vault behind a vaults row, or null for a regular vault. */
  async refByVaultId(vaultId: string): Promise<PilotVaultRef | null> {
    if (!pilotEnabled()) return null;
    const row = await this.vaults.findOne({ where: { vault_id: vaultId } });
    return row ? toRef(row) : null;
  }

  private async stakeOf(userId?: string): Promise<string | null> {
    if (!userId) return null;
    const user = await this.users.findOne({ where: { id: userId }, select: ['id', 'stake_address'] });
    return user?.stake_address ?? null;
  }

  async list(v: PilotVaultRef, page = 1, limit = 10, userId?: string) {
    const [rows, total] = await this.proposals.findAndCount({
      where: { vault_script_hash: v.scriptHash },
      order: { created_at: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    const stake = await this.stakeOf(userId);
    const mine =
      stake && rows.length
        ? await this.votes.find({ where: { proposal_id: In(rows.map(r => r.id)), stake_address: stake } })
        : [];
    const voted = new Map(mine.map(m => [m.proposal_id, m.support ? VoteType.YES : VoteType.NO]));
    return {
      items: rows.map(p => toProposalItem(p, v, voted.get(p.id) ?? null)),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /** GET /governance/proposals/:id for a pilot proposal; null when the id is not one. */
  async detail(proposalId: string, userId?: string) {
    if (!pilotEnabled()) return null;
    const p = await this.proposals.findOne({ where: { id: proposalId } });
    if (!p) return null;
    const row = await this.vaults.findOne({ where: { script_hash: p.vault_script_hash } });
    if (!row) return null;
    const v = toRef(row);
    const stake = await this.stakeOf(userId);
    const cast = await this.votes.find({ where: { proposal_id: p.id }, order: { created_at: 'ASC' } });
    const mine = stake ? cast.find(c => c.stake_address === stake) : undefined;
    const item = toProposalItem(p, v, mine ? (mine.support ? VoteType.YES : VoteType.NO) : null);
    const open = p.status === 'active' && p.voting_ends_at.getTime() > Date.now();
    const power = open && stake && !mine && !this.holders.isOwn(stake) ? await this.power(v, stake) : 0n;
    const supply = BigInt(p.supply_at_open || '0');
    const votedWeight = BigInt(p.yes_weight || '0') + BigInt(p.no_weight || '0');
    return {
      proposal: {
        ...item,
        startDate: p.created_at,
        executionDate: p.executed_at ?? undefined,
        snapshotId: null,
        vaultId: row.vault_id,
        metadata: { aiProposal: item.aiProposal },
        vault: { id: row.vault_id, name: row.name, chainType: 'cardano', contractAddress: row.script_address },
      },
      votes: cast.map(c => ({
        id: c.id,
        voterAddress: c.stake_address,
        voteWeight: c.weight,
        vote: c.support ? VoteType.YES : VoteType.NO,
        timestamp: c.created_at,
      })),
      totals: {
        yes: p.yes_weight,
        no: p.no_weight,
        abstain: '0',
        votedPercentage: supply > 0n ? Number((votedWeight * 10_000n) / supply) / 100 : 0,
      },
      canVote: power > 0n,
      selectedVote: item.selectedVote,
      proposer: { id: p.source, address: p.source === 'ai' ? 'Vault AI' : 'Vault admin' },
    };
  }

  /** POST /governance/proposals/:id/vote for a pilot proposal; null when the id is not one. */
  async vote(proposalId: string, vote: VoteType, userId: string) {
    if (!pilotEnabled()) return null;
    if (!(await this.proposals.exist({ where: { id: proposalId } }))) return null;
    if (vote === VoteType.ABSTAIN) throw new BadRequestException('AI vault proposals take yes or no');
    const p = await this.governance.vote(userId, proposalId, vote === VoteType.YES);
    const stake = await this.stakeOf(userId);
    const cast = await this.votes.findOne({ where: { proposal_id: p.id, stake_address: stake ?? '' } });
    return {
      success: true,
      message: 'Vote recorded successfully',
      vote: {
        id: cast?.id ?? '',
        proposalId: p.id,
        voterId: userId,
        voterAddress: stake ?? '',
        voteWeight: cast?.weight ?? '0',
        vote,
        timestamp: new Date(),
      },
    };
  }

  /** VT the user's stake key holds now (0 for team wallets, which never vote). */
  async votingPower(v: PilotVaultRef, userId: string): Promise<string> {
    const stake = await this.stakeOf(userId);
    if (!stake || this.holders.isOwn(stake)) return '0';
    return (await this.power(v, stake)).toString();
  }

  private async power(v: PilotVaultRef, stake: string): Promise<bigint> {
    const vtName = (await this.vault.readCore(v)).vtName;
    return this.holders.vtBalance(v, [stake], vtName);
  }
}
