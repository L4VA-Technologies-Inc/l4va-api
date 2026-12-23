import { afterEach, describe, expect, it, jest } from '@jest/globals';

import type { PilotConfigService } from '../pilot-config.service';

import { PilotHoldersService } from './pilot-holders.service';

const POLICY = 'ab'.repeat(28);
const VT = '5442534b54';
const cfg = { koiosUrl: 'https://koios.test/api/v1', koiosToken: undefined, ownStakeKeys: [] };

/** Koios with its 1000-row cap: filters first, then cuts the answer. */
const koios = (rows: { policy_id: string; asset_name: string; quantity: string }[]) =>
  jest.spyOn(global, 'fetch').mockImplementation(async input => {
    const q = new URL(String(input)).searchParams;
    const policy = q.get('policy_id')?.replace('eq.', '');
    const name = q.get('asset_name')?.replace('eq.', '');
    const hit = rows.filter(r => (!policy || r.policy_id === policy) && (!name || r.asset_name === name));
    return new Response(JSON.stringify(hit.slice(0, 1000)), { status: 200 });
  });

describe('PilotHoldersService.vtBalance', () => {
  afterEach(() => jest.restoreAllMocks());

  it('finds the VT of a wallet that holds more than 1000 other assets', async () => {
    const other = Array.from({ length: 1200 }, (_, i) => ({
      policy_id: 'cd'.repeat(28),
      asset_name: i.toString(16),
      quantity: '1',
    }));
    koios([...other, { policy_id: POLICY, asset_name: VT, quantity: '380564068' }]);
    const holders = new PilotHoldersService(cfg as unknown as PilotConfigService);
    expect(await holders.vtBalance({ scriptHash: POLICY }, ['stake_test1x'], VT)).toBe(380564068n);
  });

  it('sums the VT over several stake keys', async () => {
    koios([
      { policy_id: POLICY, asset_name: VT, quantity: '5' },
      { policy_id: POLICY, asset_name: VT, quantity: '7' },
    ]);
    const holders = new PilotHoldersService(cfg as unknown as PilotConfigService);
    expect(await holders.vtBalance({ scriptHash: POLICY }, ['a', 'b'], VT)).toBe(12n);
  });
});
