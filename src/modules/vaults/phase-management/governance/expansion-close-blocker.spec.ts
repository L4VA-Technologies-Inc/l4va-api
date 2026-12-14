import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { ExpansionService } from './expansion.service';

const blockfrost = { addressesUtxosAssetAll: jest.fn<(...args: unknown[]) => Promise<unknown>>() };
jest.mock('@/common/cardano/blockfrost-api', () => ({ createBlockfrostApi: () => blockfrost }));

const VAULT = { id: 'vault-1', contract_address: 'addr_test1contract', script_hash: 'aa'.repeat(28) };
const START = new Date('2026-12-09T10:00:00Z');

function makeService(opts: { inFlight?: number; confirmedHashes?: string[] } = {}) {
  const vaultRepository = { findOne: jest.fn<any>().mockResolvedValue(VAULT) };
  const transactionsRepository = {
    count: jest.fn<any>().mockResolvedValue(opts.inFlight ?? 0),
    find: jest.fn<any>().mockResolvedValue((opts.confirmedHashes ?? []).map(tx_hash => ({ tx_hash }))),
  };
  const alertsService = { sendAlert: jest.fn<any>().mockResolvedValue(undefined) };
  const transactionsService = { syncVaultTransactions: jest.fn<any>().mockResolvedValue(undefined) };
  const service = new ExpansionService(
    {} as any,
    {} as any,
    vaultRepository as any,
    transactionsRepository as any,
    {} as any,
    {} as any,
    {} as any,
    alertsService as any,
    transactionsService as any,
    {} as any,
    { get: jest.fn() } as any
  );
  const check = (): Promise<string | null> => (service as any).findExpansionCloseBlocker(VAULT.id, START);
  return { check, alertsService, transactionsService };
}

describe('ExpansionService.findExpansionCloseBlocker', () => {
  beforeEach(() => blockfrost.addressesUtxosAssetAll.mockReset());

  it('lets the close go ahead when every receipt UTxO is a confirmed contribution', async () => {
    blockfrost.addressesUtxosAssetAll.mockResolvedValue([{ tx_hash: 'h1' }, { tx_hash: 'h1' }, { tx_hash: 'h2' }]);
    const { check, transactionsService } = makeService({ confirmedHashes: ['h1', 'h2'] });
    await expect(check()).resolves.toBeNull();
    expect(transactionsService.syncVaultTransactions).toHaveBeenCalledWith(VAULT.id);
  });

  it('lets the close go ahead when the contract holds no receipts (404)', async () => {
    blockfrost.addressesUtxosAssetAll.mockRejectedValue({ status_code: 404 });
    const { check } = makeService();
    await expect(check()).resolves.toBeNull();
  });

  it('waits while a contribution is submitted but not confirmed', async () => {
    const { check } = makeService({ inFlight: 1 });
    await expect(check()).resolves.toMatch(/submitted but not confirmed/);
    expect(blockfrost.addressesUtxosAssetAll).not.toHaveBeenCalled();
  });

  it('blocks and alerts once on a receipt UTxO the DB does not know as confirmed', async () => {
    blockfrost.addressesUtxosAssetAll.mockResolvedValue([{ tx_hash: 'h1' }, { tx_hash: 'ghost' }]);
    const { check, alertsService } = makeService({ confirmedHashes: ['h1'] });
    await expect(check()).resolves.toMatch(/ghost/);
    await expect(check()).resolves.toMatch(/ghost/);
    expect(alertsService.sendAlert).toHaveBeenCalledTimes(1);
  });

  it('blocks when the chain cannot be read', async () => {
    blockfrost.addressesUtxosAssetAll.mockRejectedValue(new Error('timeout'));
    const { check } = makeService();
    await expect(check()).resolves.toMatch(/could not read receipt UTxOs/);
  });
});
