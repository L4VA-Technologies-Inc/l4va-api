import { BadRequestException, Injectable } from '@nestjs/common';
import { DataSource, EntityManager, In, SelectQueryBuilder } from 'typeorm';

import type { PilotVaultRef } from '../registry/pilot-vault.ref';

import { AiProposal } from './ai-proposal.entity';
import { PROPOSAL_TYPE, PUBLIC_STATUS, pilotProposalTitle } from './ai-proposal.format';
import type { PilotProposal, PilotProposalStatus, PilotVote } from './pilot-governance.types';

import { Proposal } from '@/database/proposal.entity';
import { Snapshot } from '@/database/snapshot.entity';
import { Vote } from '@/database/vote.entity';
import { VoteType } from '@/types/vote.types';

export interface AiProposalFilter {
  scriptHash: string;
  status?: PilotProposalStatus[];
  /** Voting ended at or before. */
  endedBy?: Date;
  createdAfter?: Date;
}

export type NewAiProposal = Pick<
  PilotProposal,
  | 'action'
  | 'rationale'
  | 'source'
  | 'inputs'
  | 'supply_at_open'
  | 'own_vt_at_open'
  | 'holder_snapshot'
  | 'mandate_version'
  | 'decision_id'
  | 'trigger'
  | 'mode'
  | 'voting_ends_at'
>;

export type AiProposalPatch = Partial<
  Pick<
    PilotProposal,
    | 'status'
    | 'executed_at'
    | 'voting_ends_at'
    | 'yes_weight'
    | 'no_weight'
    | 'execution_tx'
    | 'execution_valid_to'
    | 'execution_attempts'
    | 'error'
  >
>;

/** The joined rows as the engine's proposal. Pure. */
export function toPilotProposal(a: AiProposal): PilotProposal {
  const p = a.proposal;
  return {
    id: a.proposal_id,
    vault_script_hash: a.vault_script_hash,
    action: a.action,
    rationale: p.description,
    inputs: a.inputs,
    source: a.source,
    status: a.status,
    voting_ends_at: p.endDate,
    supply_at_open: a.supply_at_open,
    own_vt_at_open: a.own_vt_at_open,
    holder_snapshot: p.snapshot?.addressBalances ?? null,
    mode: a.mode,
    mandate_version: a.mandate_version,
    decision_id: a.decision_id,
    trigger: a.trigger,
    yes_weight: a.yes_weight,
    no_weight: a.no_weight,
    execution_tx: a.execution_tx,
    executed_at: p.executionDate ?? null,
    execution_valid_to: a.execution_valid_to,
    execution_attempts: a.execution_attempts,
    error: a.error,
    created_at: p.createdAt,
  };
}

/** Which row each changed field belongs to; the public status always follows the engine's. Pure. */
export function splitPatch(patch: AiProposalPatch): { proposal: Partial<Proposal>; ai: Partial<AiProposal> } {
  const { executed_at, voting_ends_at, ...ai } = patch;
  return {
    ai,
    proposal: {
      ...(patch.status ? { status: PUBLIC_STATUS[patch.status] } : {}),
      ...(executed_at !== undefined ? { executionDate: executed_at } : {}),
      ...(voting_ends_at !== undefined ? { endDate: voting_ends_at } : {}),
    },
  };
}

const isUniqueViolation = (err: unknown): boolean =>
  (err as { driverError?: { code?: string } })?.driverError?.code === '23505';

/**
 * AI vault proposals and votes in the shared tables: proposal, vote and snapshot (balances by
 * stake key) as for any vault, plus ai_proposal for the engine's own fields.
 */
@Injectable()
export class AiProposalStore {
  constructor(private readonly dataSource: DataSource) {}

  async get(id: string, em: EntityManager = this.dataSource.manager): Promise<PilotProposal | null> {
    const row = await this.query(em).where('a.proposal_id = :id', { id }).getOne();
    return row ? toPilotProposal(row) : null;
  }

  /** Newest first. */
  async find(filter: AiProposalFilter, page: { skip?: number; take?: number } = {}): Promise<PilotProposal[]> {
    // Every join is to one row, so plain limit / offset is exact.
    const rows = await this.filtered(filter)
      .orderBy('p.createdAt', 'DESC')
      .offset(page.skip)
      .limit(page.take)
      .getMany();
    return rows.map(toPilotProposal);
  }

  count(filter: AiProposalFilter): Promise<number> {
    return this.filtered(filter).getCount();
  }

  /** Votes on these proposals, oldest first; only `stake`'s when given. */
  async votes(proposalIds: string[], stake?: string): Promise<PilotVote[]> {
    if (!proposalIds.length) return [];
    const rows = await this.dataSource.getRepository(Vote).find({
      where: { proposalId: In(proposalIds), ...(stake ? { voterAddress: stake } : {}) },
      order: { timestamp: 'ASC' },
    });
    return rows.map(v => ({
      id: v.id,
      proposal_id: v.proposalId,
      stake_address: v.voterAddress,
      support: v.vote === VoteType.YES,
      weight: v.voteWeight,
      created_at: v.timestamp,
    }));
  }

  create(v: PilotVaultRef, vtName: string, input: NewAiProposal): Promise<PilotProposal> {
    if (!v.vaultId) throw new BadRequestException('the vault has no vaults row yet, try again in a minute');
    const { rationale, voting_ends_at, holder_snapshot, ...ai } = input;
    return this.dataSource.transaction(async em => {
      const snapshot = await em.save(
        Snapshot,
        em.create(Snapshot, {
          vaultId: v.vaultId,
          assetId: `${v.scriptHash}${vtName}`,
          addressBalances: holder_snapshot ?? {},
        })
      );
      const proposal = await em.save(
        Proposal,
        em.create(Proposal, {
          vaultId: v.vaultId,
          snapshotId: snapshot.id,
          creatorId: null,
          title: pilotProposalTitle(input.action, v),
          description: rationale,
          proposalType: PROPOSAL_TYPE[input.action.type],
          status: PUBLIC_STATUS.active,
          startDate: new Date(),
          endDate: voting_ends_at,
        })
      );
      await em.insert(AiProposal, {
        ...ai,
        proposal_id: proposal.id,
        vault_script_hash: v.scriptHash,
        status: 'active',
      } as never);
      return this.get(proposal.id, em);
    });
  }

  async update(id: string, patch: AiProposalPatch): Promise<void> {
    const { proposal, ai } = splitPatch(patch);
    await this.dataSource.transaction(async em => {
      if (Object.keys(ai).length) await em.update(AiProposal, { proposal_id: id }, ai as never);
      if (Object.keys(proposal).length) await em.update(Proposal, { id }, proposal as never);
    });
  }

  /** Stores the vote and adds its weight to the total, both or neither. */
  castVote(
    id: string,
    vote: { userId: string; stakeAddress: string; support: boolean; weight: string }
  ): Promise<PilotProposal> {
    return this.dataSource
      .transaction(async em => {
        const { snapshotId } = await em.findOneOrFail(Proposal, {
          where: { id },
          select: { id: true, snapshotId: true },
          loadEagerRelations: false,
        });
        await em.insert(Vote, {
          proposalId: id,
          snapshotId,
          voterId: vote.userId,
          voterAddress: vote.stakeAddress,
          voteWeight: vote.weight,
          vote: vote.support ? VoteType.YES : VoteType.NO,
        });
        await em.increment(AiProposal, { proposal_id: id }, vote.support ? 'yes_weight' : 'no_weight', vote.weight);
        return this.get(id, em);
      })
      .catch(err => {
        if (isUniqueViolation(err)) throw new BadRequestException('this wallet already voted');
        throw err;
      });
  }

  async setVoteWeight(voteId: string, weight: string): Promise<void> {
    await this.dataSource.getRepository(Vote).update(voteId, { voteWeight: weight });
  }

  private query(em: EntityManager): SelectQueryBuilder<AiProposal> {
    return em
      .createQueryBuilder(AiProposal, 'a')
      .innerJoinAndSelect('a.proposal', 'p')
      .leftJoinAndSelect('p.snapshot', 's');
  }

  private filtered(f: AiProposalFilter): SelectQueryBuilder<AiProposal> {
    const q = this.query(this.dataSource.manager).where('a.vault_script_hash = :hash', { hash: f.scriptHash });
    if (f.status) q.andWhere('a.status IN (:...status)', { status: f.status });
    if (f.endedBy) q.andWhere('p.endDate <= :endedBy', { endedBy: f.endedBy });
    if (f.createdAfter) q.andWhere('p.createdAt > :createdAfter', { createdAfter: f.createdAfter });
    return q;
  }
}
