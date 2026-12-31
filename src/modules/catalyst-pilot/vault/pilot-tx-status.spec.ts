import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import type { PilotConfigService } from '../pilot-config.service';
import type { PythPriceService } from '../pyth/pyth-price.service';

import { PilotVaultService } from './pilot-vault.service';

const HASH = 'ab'.repeat(32);
const NOW = 1_800_000_000_000;
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });

const service = (blockfrost: { url: string; key: string } | undefined): PilotVaultService =>
  new PilotVaultService({ koiosUrl: 'https://koios', blockfrost } as PilotConfigService, {} as PythPriceService);

describe('PilotVaultService.txStatus', () => {
  const BF = { url: 'https://bf', key: 'k' };
  let koios: () => Response;
  let tip: () => Response;
  let tx: () => Response;

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    koios = () => json([{ num_confirmations: null }]);
    tip = () => json({ time: NOW / 1000 });
    tx = () => json({}, 404);
    jest.spyOn(global, 'fetch').mockImplementation(async input => {
      const url = String(input);
      return url.includes('tx_status') ? koios() : url.includes('/blocks/latest') ? tip() : tx();
    });
  });
  afterEach(() => jest.restoreAllMocks());

  it('is confirmed when Blockfrost has the tx but Koios lags behind', async () => {
    tx = () => json({ hash: HASH });
    expect(await service(BF).txStatus(HASH, NOW - 75_000)).toEqual({ status: 'confirmed' });
  });

  it('is confirmed when only Koios has the tx', async () => {
    koios = () => json([{ num_confirmations: 1 }]);
    expect(await service(BF).txStatus(HASH, NOW - 75_000)).toEqual({ status: 'confirmed' });
  });

  it('is expired only when the indexed tip is past the window', async () => {
    expect(await service(BF).txStatus(HASH, NOW - 1_000)).toEqual({ status: 'expired' });
    tip = () => json({ time: NOW / 1000 - 300 });
    expect(await service(BF).txStatus(HASH, NOW - 75_000)).toEqual({ status: 'pending' });
  });

  it('never says expired while Blockfrost is failing', async () => {
    tip = () => json({}, 500);
    expect(await service(BF).txStatus(HASH, NOW - 3_600_000)).toEqual({ status: 'pending' });
  });

  it('falls back to Koios with a long margin without Blockfrost', async () => {
    expect(await service(undefined).txStatus(HASH, NOW - 75_000)).toEqual({ status: 'pending' });
    expect(await service(undefined).txStatus(HASH, NOW - 300_000)).toEqual({ status: 'expired' });
  });
});
