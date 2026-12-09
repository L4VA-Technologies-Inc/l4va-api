import { describe, expect, it, jest } from '@jest/globals';

import { GovernanceExecutionService } from './governance-execution.service';

import { ProposalType } from '@/types/proposal.types';
import { VaultStatus } from '@/types/vault.types';

const HOUR = 3_600_000;
const YEAR = 365 * 24 * HOUR;

function makeService(vault: any, runningExpansionId: string | null = 'exp-1') {
  // Skip the large constructor: only the repositories this handler touches matter.
  const service = Object.create(GovernanceExecutionService.prototype) as any;
  service.logger = { log: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
  service.vaultRepository = {
    findOne: jest.fn(async () => vault),
    update: jest.fn(async () => undefined),
  };
  service.proposalRepository = {
    findOne: jest.fn(async () => (runningExpansionId ? { id: runningExpansionId } : null)),
  };
  service.storeExecutionError = jest.fn(async () => undefined);
  return service;
}

function cancelProposal(expansionProposalId = 'exp-1') {
  return {
    id: 'cancel-1',
    vaultId: 'v1',
    proposalType: ProposalType.CANCEL_EXPANSION,
    metadata: { cancelExpansion: { expansionProposalId } },
  } as any;
}

describe('GovernanceExecutionService: cancel expansion (Cardano)', () => {
  it('shortens a running expansion so its window ends now', async () => {
    const start = new Date(Date.now() - 10 * HOUR);
    const service = makeService({
      id: 'v1',
      vault_status: VaultStatus.expansion,
      expansion_phase_start: start,
      expansion_duration: YEAR,
    });

    const before = Date.now();
    await expect(service.executeCancelExpansionProposal(cancelProposal())).resolves.toBe(true);
    const after = Date.now();

    expect(service.vaultRepository.update).toHaveBeenCalledTimes(1);
    const [where, patch] = service.vaultRepository.update.mock.calls[0];
    expect(where).toEqual({ id: 'v1' });
    const end = start.getTime() + patch.expansion_duration;
    expect(end).toBeGreaterThanOrEqual(before);
    expect(end).toBeLessThanOrEqual(after);
  });

  it('does nothing when the vault already left expansion', async () => {
    const service = makeService({ id: 'v1', vault_status: VaultStatus.locked, expansion_phase_start: null });
    await expect(service.executeCancelExpansionProposal(cancelProposal())).resolves.toBe(true);
    expect(service.vaultRepository.update).not.toHaveBeenCalled();
  });

  it('does nothing when the targeted expansion ended and a newer one is running', async () => {
    const service = makeService(
      {
        id: 'v1',
        vault_status: VaultStatus.expansion,
        expansion_phase_start: new Date(Date.now() - HOUR),
        expansion_duration: YEAR,
      },
      'exp-2'
    );
    await expect(service.executeCancelExpansionProposal(cancelProposal('exp-1'))).resolves.toBe(true);
    expect(service.vaultRepository.update).not.toHaveBeenCalled();
  });

  it('does not lengthen a window that has already ended', async () => {
    const service = makeService({
      id: 'v1',
      vault_status: VaultStatus.expansion,
      expansion_phase_start: new Date(Date.now() - 10 * HOUR),
      expansion_duration: HOUR,
    });
    await expect(service.executeCancelExpansionProposal(cancelProposal())).resolves.toBe(true);
    expect(service.vaultRepository.update).not.toHaveBeenCalled();
  });
});
