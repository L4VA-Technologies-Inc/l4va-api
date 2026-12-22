import { describe, expect, it, jest } from '@jest/globals';

import { RewardEventProducer } from './reward-event-producer.service';

import { VaultArchetype } from '@/types/index-vault.types';
import { RewardActivityType } from '@/types/rewards.types';

/** Catalyst A7.2: no reward event is ever written for an AI vault (archetype ai_liquid). */
describe('RewardEventProducer and AI vaults', () => {
  const outbox = {
    create: jest.fn((x: unknown) => x),
    save: jest.fn(async (x: unknown) => x),
  };
  const vaults = {
    findOne: jest.fn(async ({ where }: { where: { id: string } }) => ({
      id: where.id,
      vault_archetype: where.id === 'ai' ? VaultArchetype.ai_liquid : VaultArchetype.standard,
    })),
  };
  const producer = new RewardEventProducer(outbox as never, vaults as never);
  const event = (vaultId: string) => ({
    walletAddress: 'addr_test1...',
    vaultId,
    eventType: Object.values(RewardActivityType)[0] as RewardActivityType,
    txHash: `tx-${vaultId}`,
  });

  it('writes events for regular vaults', async () => {
    expect(await producer.indexEvent(event('regular'))).not.toBeNull();
    expect(outbox.save).toHaveBeenCalledTimes(1);
  });

  it('never writes an event for an AI vault', async () => {
    outbox.save.mockClear();
    expect(await producer.indexEvent(event('ai'))).toBeNull();
    expect(await producer.indexEvent(event('ai'))).toBeNull();
    expect(outbox.save).not.toHaveBeenCalled();
    // archetype is cached after the first lookup
    expect(vaults.findOne).toHaveBeenCalledTimes(2);
  });
});
