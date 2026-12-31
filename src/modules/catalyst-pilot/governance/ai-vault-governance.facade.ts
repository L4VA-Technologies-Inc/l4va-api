import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { pilotEnabled } from '../pilot-enabled';
import { PilotVault } from '../registry/pilot-vault.entity';
import { PilotVaultRef, toRef } from '../registry/pilot-vault.ref';
import { PilotVaultService } from '../vault/pilot-vault.service';

import { PROPOSAL_TYPE, PUBLIC_STATUS, pilotProposalTitle } from './ai-proposal.format';
import { AiProposalStore } from './ai-proposal.store';
import { PilotGovernanceService } from './pilot-governance.service';
import type { PilotProposal } from './pilot-governance.types';
import { PilotHoldersService } from './pilot-holders.service';

import { User } from '@/database/user.entity';
import { VoteType } from '@/types/vote.types';

/**
 * Governance facade for AI vaults (archetype ai_liquid): the regular governance endpoints serve
 * their proposals in the regular shapes, so the vault page, proposal view and voting work as for
 * any vault. Veto mode, own-wallet exclusion and execution stay in the pilot engine.
 */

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
    proposalType: PROPOSAL_TYPE[p.action.type],
    creatorId: p.source,
    status: PUBLIC_STATUS[p.status],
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
    private readonly proposals: AiProposalStore,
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
    const filter = { scriptHash: v.scriptHash };
    const [rows, total] = await Promise.all([
      this.proposals.find(filter, { skip: (page - 1) * limit, take: limit }),
      this.proposals.count(filter),
    ]);
    const stake = await this.stakeOf(userId);
    const mine = stake
      ? await this.proposals.votes(
          rows.map(r => r.id),
          stake
        )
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
    const p = await this.proposals.get(proposalId);
    if (!p) return null;
    const row = await this.vaults.findOne({ where: { script_hash: p.vault_script_hash } });
    if (!row) return null;
    const v = toRef(row);
    const stake = await this.stakeOf(userId);
    const cast = await this.proposals.votes([p.id]);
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
    if (!(await this.proposals.get(proposalId))) return null;
    if (vote === VoteType.ABSTAIN) throw new BadRequestException('AI vault proposals take yes or no');
    const p = await this.governance.vote(userId, proposalId, vote === VoteType.YES);
    const stake = await this.stakeOf(userId);
    const [cast] = stake ? await this.proposals.votes([p.id], stake) : [];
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
