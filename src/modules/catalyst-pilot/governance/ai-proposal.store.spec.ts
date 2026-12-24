import { describe, expect, it } from '@jest/globals';

import type { AiProposal } from './ai-proposal.entity';
import { splitPatch, toPilotProposal } from './ai-proposal.store';

import { ProposalStatus } from '@/types/proposal.types';

describe('AI proposal rows', () => {
  it('sends each changed field to its row and keeps the public status in step', () => {
    const at = new Date();
    expect(splitPatch({ status: 'submitted', execution_tx: 'aa', error: null })).toEqual({
      ai: { status: 'submitted', execution_tx: 'aa', error: null },
      proposal: { status: ProposalStatus.PASSED },
    });
    expect(splitPatch({ status: 'executed', executed_at: at })).toEqual({
      ai: { status: 'executed' },
      proposal: { status: ProposalStatus.EXECUTED, executionDate: at },
    });
    for (const status of ['failed', 'expired', 'rejected'] as const) {
      expect(splitPatch({ status }).proposal.status).toBe(ProposalStatus.REJECTED);
    }
    expect(splitPatch({ yes_weight: '1', no_weight: '0' }).proposal).toEqual({});
  });

  it('joins the rows back into the shape the engine and the pilot endpoints use', () => {
    const end = new Date('2027-01-01T00:00:00Z');
    const p = toPilotProposal({
      proposal_id: 'p1',
      vault_script_hash: 'ab',
      status: 'active',
      yes_weight: '5',
      proposal: { description: 'why', endDate: end, createdAt: end, snapshot: { addressBalances: { stake_a: '5' } } },
    } as unknown as AiProposal);
    expect(p).toMatchObject({
      id: 'p1',
      rationale: 'why',
      voting_ends_at: end,
      holder_snapshot: { stake_a: '5' },
      executed_at: null,
      yes_weight: '5',
    });
  });
});
