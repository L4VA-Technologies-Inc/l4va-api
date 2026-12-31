import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { RewardEventOutbox } from '@/database/rewardEventOutbox.entity';
import { Vault } from '@/database/vault.entity';
import { VaultArchetype } from '@/types/index-vault.types';
import { RewardActivityType, RewardReversalType } from '@/types/rewards.types';

interface IndexEventInput {
  walletAddress: string;
  vaultId: string;
  eventType: RewardActivityType | RewardReversalType;
  txHash?: string;
  units?: number;
  metadata?: Record<string, any>;
  idempotencyKey?: string;
}

/**
 * Thin event producer: writes reward events to the outbox table.
 * l4va-rewards polls the outbox and processes events into activity_events.
 */
@Injectable()
export class RewardEventProducer {
  private readonly logger = new Logger(RewardEventProducer.name);

  constructor(
    @InjectRepository(RewardEventOutbox)
    private readonly outboxRepository: Repository<RewardEventOutbox>,
    @Optional() @InjectRepository(Vault) private readonly vaultRepository?: Repository<Vault>
  ) {}

  /** Vault ids known to be AI vaults (archetype never changes, so the cache never expires). */
  private readonly aiVaults = new Set<string>();
  private readonly regularVaults = new Set<string>();

  /**
   * AI vaults (Catalyst pilot, archetype ai_liquid) never earn rewards: under the Catalyst
   * Standard (A7.2) transactions on the pilot footprint do not count while a reward for
   * transacting is live on it (until 2027-04-24). One guard here covers every caller.
   */
  private async isAiVault(vaultId?: string): Promise<boolean> {
    if (!vaultId || !this.vaultRepository) return false;
    if (this.aiVaults.has(vaultId)) return true;
    if (this.regularVaults.has(vaultId)) return false;
    const vault = await this.vaultRepository.findOne({ where: { id: vaultId }, select: ['id', 'vault_archetype'] });
    const ai = vault?.vault_archetype === VaultArchetype.ai_liquid;
    (ai ? this.aiVaults : this.regularVaults).add(vaultId);
    return ai;
  }

  /**
   * Write a reward event to the outbox for l4va-rewards to pick up.
   * Called by other services whenever a rewardable action occurs.
   */
  async indexEvent(input: IndexEventInput): Promise<RewardEventOutbox | null> {
    if (await this.isAiVault(input.vaultId)) {
      this.logger.debug(`Outbox: ${input.eventType} skipped, AI vault ${input.vaultId} earns no rewards`);
      return null;
    }
    try {
      const aggregateId = input.vaultId;
      const idempotencyKey = input.idempotencyKey ?? (input.txHash ? `${input.eventType}:${input.txHash}` : undefined);

      const event = this.outboxRepository.create({
        aggregate_id: aggregateId,
        aggregate_type: 'vault',
        event_type: input.eventType,
        event_data: {
          wallet_address: input.walletAddress,
          vault_id: input.vaultId ?? null,
          tx_hash: input.txHash ?? null,
          units: input.units ?? 1,
          ...(input.metadata ?? {}),
        },
        idempotency_key: idempotencyKey,
        created_at: new Date(),
      });

      const saved = await this.outboxRepository.save(event);
      this.logger.debug(`Outbox: ${input.eventType} event for ${input.walletAddress}`);
      return saved;
    } catch (error) {
      // Unique violation on idempotency_key = event already recorded; that's the point of the key.
      if (error?.code === '23505' || error?.driverError?.code === '23505') {
        this.logger.debug(`Outbox: duplicate ${input.eventType} event skipped (${error.detail ?? 'idempotency key'})`);
        return null;
      }
      this.logger.error(`Failed to write outbox event: ${error.message}`, error.stack);
      return null;
    }
  }
}
