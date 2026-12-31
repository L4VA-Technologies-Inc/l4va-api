import { describe, expect, it, jest } from '@jest/globals';

import { GovernanceExecutionService } from './governance-execution.service';
import { GovernanceRefundService } from './governance-refund.service';
import { GovernanceService } from './governance.service';
import { ProposalHealthService } from './proposal-health.service';
import { ProposalSchedulerService } from './proposal-scheduler.service';

import { REGULAR_PROPOSALS } from '@/database/proposal.filters';
import { AI_PROPOSAL_TYPES, ProposalType } from '@/types/proposal.types';

/**
 * AI vault proposals share the proposal table but follow other rules (a veto passes with no votes),
 * so no regular job may load them: each query must carry REGULAR_PROPOSALS.
 */
function setup(proto: object) {
  const wheres: unknown[] = [];
  const record =
    (result: unknown) =>
    async (o: { where: unknown }): Promise<unknown> => {
      wheres.push(o.where);
      return result;
    };
  const qb: Record<string, unknown> = {};
  for (const m of ['leftJoinAndSelect', 'where', 'select']) qb[m] = () => qb;
  const conditions: unknown[] = [];
  qb.andWhere = (c: unknown) => {
    conditions.push(c);
    return qb;
  };
  qb.getOne = async () => {
    wheres.push(conditions.includes(REGULAR_PROPOSALS) ? REGULAR_PROPOSALS : { conditions });
    return null;
  };
  const service = Object.create(proto) as Record<string, any>;
  service.logger = { log: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
  service.proposalRepository = {
    find: record([]),
    findOne: record(null),
    count: record(0),
    findAndCount: record([[], 0]),
    createQueryBuilder: () => qb,
  };
  return { service, wheres };
}

async function expectRegularOnly(proto: object, queries: number, run: (s: Record<string, any>) => Promise<unknown>) {
  const { service, wheres } = setup(proto);
  await run(service);
  expect(service.logger.error).not.toHaveBeenCalled();
  expect(wheres).toHaveLength(queries);
  for (const w of wheres) expect(w).toMatchObject({ proposalType: REGULAR_PROPOSALS.proposalType });
}

const noop = async (): Promise<void> => undefined;

describe('regular governance jobs leave AI vault proposals alone', () => {
  it('the filter covers every AI proposal type and no regular one', () => {
    expect([...AI_PROPOSAL_TYPES].sort()).toEqual(['ai_rebalance', 'mandate_change', 'pause', 'set_fee', 'unpause']);
    expect(AI_PROPOSAL_TYPES).not.toContain(ProposalType.DISTRIBUTION);
    const not = REGULAR_PROPOSALS.proposalType;
    expect(not.type).toBe('not');
    expect(not.child).toMatchObject({ type: 'in', value: [...AI_PROPOSAL_TYPES] });
  });

  it('scheduler: restore and overdue activation', async () => {
    const p = ProposalSchedulerService.prototype;
    await expectRegularOnly(p, 1, s => s.restoreSchedules(noop, noop));
    await expectRegularOnly(p, 1, s => s.processOverdueActivations(noop, () => undefined));
  });

  it('health: expired votes and job counts', async () => {
    const p = ProposalHealthService.prototype;
    await expectRegularOnly(p, 1, s => {
      s.schedulerService = { processOverdueActivations: noop };
      return s.fallbackProcessProposals();
    });
    await expectRegularOnly(p, 2, s => {
      s.schedulerService = { getJobHealth: () => ({ activationJobs: 0, executionJobs: 0 }) };
      s.eventEmitter = { emit: jest.fn() };
      return s.monitorJobHealth();
    });
  });

  it('execution: startup, reminders, counting, activation, retries and execution by id', async () => {
    const p = GovernanceExecutionService.prototype;
    await expectRegularOnly(p, 1, s => {
      s.schedulerService = { processOverdueActivations: noop, restoreSchedules: noop };
      return s.onModuleInit();
    });
    await expectRegularOnly(p, 1, s => {
      Object.defineProperty(s, 'VOTE_REMINDER_WINDOW_MS', { value: 1000 });
      return s.notifyVoteTimeRunningOut();
    });
    for (const method of [
      'sendVoteReminderIfNeeded',
      'processProposal',
      'activateProposal',
      'retryPassedProposalLocked',
      'executePassedProposalLocked',
    ]) {
      await expectRegularOnly(p, 1, s => s[method]('p1'));
    }
    await expectRegularOnly(p, 1, s => s.retryPassedProposals());
  });

  it('refunds: sweep and by id', async () => {
    const p = GovernanceRefundService.prototype;
    await expectRegularOnly(p, 1, s => s.retryPendingRefunds());
    await expectRegularOnly(p, 1, s => s.refundProposalCreationFeeIfNeeded('p1'));
  });

  it('user endpoints answer "not found" when the AI vault switch is off', async () => {
    const p = GovernanceService.prototype;
    await expectRegularOnly(p, 1, s => expect(s.getProposal('p1', 'u1')).rejects.toThrow('Proposal not found'));
    await expectRegularOnly(p, 1, s => expect(s.vote('p1', { vote: 'yes' }, 'u1')).rejects.toThrow('not found'));
    await expectRegularOnly(p, 1, s => expect(s.deleteProposal('p1', 'u1')).rejects.toThrow('not found'));
    await expectRegularOnly(p, 1, s => expect(s.submitProposalFeePayment('p1', {}, 'u1')).rejects.toThrow('not found'));
  });
});
