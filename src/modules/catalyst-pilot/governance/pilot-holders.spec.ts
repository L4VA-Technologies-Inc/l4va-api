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

describe('PilotHoldersService without Koios', () => {
  afterEach(() => jest.restoreAllMocks());

  // Real preprod addresses are not needed: any valid base address gives a stake key.
  const BASE =
    'addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3n0d3vllmyqwsx5wktcd8cc3sq835lu7drv2xwl2wywfgs68faae';
  const STAKE = 'stake_test1uqehkck0lajq8gr28t9uxnuvgcqrc6070x3k9r8048z8y5gssrtvn';
  const ENTERPRISE = 'addr_test1vz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzerspjrlsz';
  const withApi = { ...cfg, network: 'preprod', blockfrost: { url: 'https://api.test/key123/api/v0', key: '' } };

  /** Koios is down; the Cardano API answers per path, 100 rows a page. */
  const down = (rows: Record<string, unknown[]>, status = 200) =>
    jest.spyOn(global, 'fetch').mockImplementation(async input => {
      const u = new URL(String(input));
      if (u.host === 'koios.test') throw new Error('connect ECONNREFUSED');
      const all = rows[u.pathname.replace('/key123/api/v0', '')];
      if (status !== 200 || !all) return new Response('', { status: status === 200 ? 404 : status });
      const page = Number(u.searchParams.get('page'));
      return new Response(JSON.stringify(all.slice((page - 1) * 100, page * 100)), { status: 200 });
    });
  const service = (c: object = withApi) => new PilotHoldersService(c as unknown as PilotConfigService);

  it('reads balances page by page; an unknown stake key holds nothing', async () => {
    const other = Array.from({ length: 150 }, (_, i) => ({ unit: `${'cd'.repeat(28)}${i}`, quantity: '1' }));
    down({ '/accounts/a/addresses/assets': [...other, { unit: POLICY + VT, quantity: '9' }] });
    expect(await service().vtBalance({ scriptHash: POLICY }, ['a', 'never-used'], VT)).toBe(9n);
  });

  it('builds the holder snapshot by stake key, without enterprise addresses', async () => {
    down({
      [`/assets/${POLICY}${VT}/addresses`]: [
        { address: BASE, quantity: '5' },
        { address: BASE, quantity: '7' },
        { address: ENTERPRISE, quantity: '100' },
      ],
    });
    expect(await service().holderSnapshot({ scriptHash: POLICY }, VT)).toEqual({ [STAKE]: '12' });
  });

  it('fails instead of counting zero when both sources fail, and never shows the URL key', async () => {
    down({}, 500);
    const err = await service()
      .vtBalance({ scriptHash: POLICY }, ['a'], VT)
      .catch(e => e);
    expect(err.message).toContain('balance lookup failed');
    expect(err.message).not.toContain('key123');
    await expect(
      service({ ...withApi, blockfrost: undefined }).vtBalance({ scriptHash: POLICY }, ['a'], VT)
    ).rejects.toThrow('balance lookup failed');
  });
});
