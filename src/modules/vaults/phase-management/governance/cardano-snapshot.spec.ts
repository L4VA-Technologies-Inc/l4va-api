import { describe, expect, it, jest } from '@jest/globals';

import { GovernanceService } from './governance.service';

/** Only what `createAutomaticSnapshot` touches; the service has too many deps to construct here. */
function setup(pages: (() => unknown)[]) {
  const save = jest.fn(async (row: unknown) => row);
  const self = {
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    vaultRepository: {
      findOne: async () => ({ id: 'vault', ft_token_decimals: 0, has_active_lp: false }),
      update: jest.fn(async () => undefined),
    },
    claimRepository: { count: async () => 1 },
    snapshotRepository: { create: (row: unknown) => row, save },
    blockfrost: { assetsAddresses: async (_id: string, { page }: { page: number }) => pages[page - 1]() },
  };
  const run = () => GovernanceService.prototype.createAutomaticSnapshot.call(self as any, 'vault', 'asset');
  return { run, save };
}

const page = (address: string) => () => [{ address, quantity: '10' }];
const fail = (status_code: number) => () => {
  throw Object.assign(new Error('blockfrost'), { status_code });
};

describe('Cardano snapshot', () => {
  it('saves every page of holders', async () => {
    const { run, save } = setup([page('a'), page('b'), () => []]);
    await run();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ addressBalances: { a: '10', b: '10' } }));
  });

  it.each([429, 500])('saves nothing when a later page fails with %i', async status => {
    const { run, save } = setup([page('a'), fail(status)]);
    await expect(run()).rejects.toThrow('blockfrost');
    expect(save).not.toHaveBeenCalled();
  });
});
