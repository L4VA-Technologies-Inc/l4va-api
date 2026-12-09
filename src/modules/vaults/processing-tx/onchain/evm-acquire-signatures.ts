import type { Repository } from 'typeorm';

import { Transaction } from '@/database/transaction.entity';
import { TransactionStatus, TransactionType } from '@/types/transaction.types';

/**
 * Acquire-expansion contribution signatures that can still be used on-chain: issued (the
 * transaction stores `metadata.evmAuthDeadline` / `evmAuthWei`), not yet landed (status not
 * confirmed / failed / refunded) and not expired. Until one expires its ETH may still arrive,
 * so it counts against the expansion maximum and the window must not close before it.
 */
function outstandingQuery(repo: Repository<Transaction>, vaultId: string, excludeTxId?: string) {
  const qb = repo
    .createQueryBuilder('tx')
    .where('tx.vault_id = :vaultId', { vaultId })
    .andWhere('tx.type = :type', { type: TransactionType.acquire })
    .andWhere('tx.status IN (:...statuses)', {
      statuses: [TransactionStatus.created, TransactionStatus.pending, TransactionStatus.submitted],
    })
    .andWhere("(tx.metadata->>'evmAuthDeadline')::bigint > :now", {
      now: Math.floor(Date.now() / 1000),
    });
  if (excludeTxId) qb.andWhere('tx.id != :excludeTxId', { excludeTxId });
  return qb;
}

/** ETH (wei) reserved by other still-valid acquire-expansion signatures of the vault. */
export async function sumOutstandingAcquireSignatures(
  repo: Repository<Transaction>,
  vaultId: string,
  excludeTxId?: string
): Promise<bigint> {
  const rows = await outstandingQuery(repo, vaultId, excludeTxId)
    .select("tx.metadata->>'evmAuthWei'", 'wei')
    .getRawMany<{ wei: string | null }>();
  return rows.reduce((sum, r) => sum + (r.wei && /^\d+$/.test(r.wei) ? BigInt(r.wei) : 0n), 0n);
}

/** Latest deadline (unix seconds) among still-valid acquire-expansion signatures, or null. */
export async function latestOutstandingAcquireDeadline(
  repo: Repository<Transaction>,
  vaultId: string
): Promise<number | null> {
  const row = await outstandingQuery(repo, vaultId)
    .select("MAX((tx.metadata->>'evmAuthDeadline')::bigint)", 'deadline')
    .getRawOne<{ deadline: string | null }>();
  return row?.deadline ? Number(row.deadline) : null;
}

const NATIVE_ADDRESS = '0x0000000000000000000000000000000000000000';

function toWei(value: unknown): bigint {
  const raw = String(value ?? '0').trim();
  if (/^\d+$/.test(raw)) return BigInt(raw);
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? BigInt(Math.floor(n)) : 0n;
}

/**
 * ETH (wei) sent by the vault's acquire-expansion transactions created since `since`, for the
 * given statuses. Before confirmation the ETH is read from `metadata.assets`; confirmation
 * (TransactionsService.createAssets) replaces the metadata, so a confirmed acquire falls back to
 * `amount`, which holds the same wei.
 */
export async function sumExpansionAcquireWei(
  repo: Repository<Transaction>,
  vaultId: string,
  since: Date,
  statuses: TransactionStatus[]
): Promise<bigint> {
  const rows = await repo
    .createQueryBuilder('tx')
    .select('tx.metadata', 'metadata')
    .addSelect('tx.amount::text', 'amount')
    .where('tx.vault_id = :vaultId', { vaultId })
    .andWhere('tx.type = :type', { type: TransactionType.acquire })
    .andWhere('tx.is_expansion = true')
    .andWhere('tx.status IN (:...statuses)', { statuses })
    .andWhere('tx.created_at >= :since', { since })
    .getRawMany<{ metadata: any; amount: string | null }>();
  let total = 0n;
  for (const row of rows) {
    const assets: any[] | null = Array.isArray(row.metadata?.assets) ? row.metadata.assets : null;
    if (!assets) {
      total += toWei(row.amount);
      continue;
    }
    for (const a of assets) {
      const isEth =
        String(a?.type || '').toLowerCase() === 'eth' || String(a?.policyId || '').toLowerCase() === NATIVE_ADDRESS;
      if (isEth) total += toWei(a.quantity);
    }
  }
  return total;
}

/** Minimum ETH per acquire. Override with EVM_MIN_ACQUIRE_WEI; matches the UI's 0.001 ETH by default. */
export function evmMinAcquireWei(): bigint {
  const raw = process.env.EVM_MIN_ACQUIRE_WEI?.trim();
  return raw && /^\d+$/.test(raw) ? BigInt(raw) : 10n ** 15n;
}

/**
 * An acquire expansion is full once no further acquire fits: what is left under the maximum is
 * below the minimum acquire. Waiting for the exact maximum would keep a window open that nobody
 * can contribute to (e.g. a raise 0.0000004 ETH short of it after a USD→ETH rounding).
 */
export function acquireExpansionIsFull(collectedWei: bigint, maxWei: bigint): boolean {
  if (maxWei <= 0n) return false;
  return maxWei - collectedWei < evmMinAcquireWei();
}
