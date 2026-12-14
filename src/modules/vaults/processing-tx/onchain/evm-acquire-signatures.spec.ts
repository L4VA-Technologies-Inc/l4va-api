import { describe, expect, it, jest } from '@jest/globals';
import type { Repository } from 'typeorm';

import { sumExpansionAcquireWei } from './evm-acquire-signatures';

import { Transaction } from '@/database/transaction.entity';
import { TransactionStatus } from '@/types/transaction.types';

const repoReturning = (rows: Array<{ metadata: unknown; amount: string | null }>): Repository<Transaction> => {
  const qb: any = {};
  for (const m of ['select', 'addSelect', 'where', 'andWhere']) qb[m] = jest.fn(() => qb);
  qb.getRawMany = jest.fn(async () => rows as unknown);
  return { createQueryBuilder: jest.fn(() => qb) } as unknown as Repository<Transaction>;
};

describe('sumExpansionAcquireWei', () => {
  const since = new Date('2026-12-09T12:29:02Z');

  it('reads ETH from metadata.assets before confirmation', async () => {
    const repo = repoReturning([
      {
        metadata: {
          assets: [{ type: 'eth', policyId: '0x0000000000000000000000000000000000000000', quantity: '1000' }],
        },
        amount: '999',
      },
    ]);
    await expect(sumExpansionAcquireWei(repo, 'v', since, [TransactionStatus.pending])).resolves.toBe(BigInt(1000));
  });

  it('falls back to amount once confirmation replaced the metadata', async () => {
    const repo = repoReturning([
      { metadata: { evmChildTxHashes: ['0xabc'] }, amount: '3862000000000000' },
      { metadata: null, amount: '1000000000000000' },
    ]);
    await expect(sumExpansionAcquireWei(repo, 'v', since, [TransactionStatus.confirmed])).resolves.toBe(
      BigInt(4862000000000000)
    );
  });

  it('ignores non-ETH assets', async () => {
    const repo = repoReturning([
      { metadata: { assets: [{ type: 'ft', policyId: '0x1234', quantity: '5' }] }, amount: '5' },
    ]);
    await expect(sumExpansionAcquireWei(repo, 'v', since, [TransactionStatus.pending])).resolves.toBe(BigInt(0));
  });
});
