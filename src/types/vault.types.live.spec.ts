import { describe, expect, it } from '@jest/globals';

import * as types from './vault.types';
import { VaultStatus } from './vault.types';

/**
 * AI vaults (status `live`) must stay out of every status list the regular crons use (phases,
 * distributions, expansions, TVL, LP, rewards): only search and listing include them.
 * See catalyst-pilot/18-ai-vaults-as-regular-vaults.md §6.
 */
describe('VaultStatus.live', () => {
  const lists = Object.entries(types).filter(
    ([, v]) => Array.isArray(v) && v.every(x => Object.values(VaultStatus).includes(x as VaultStatus))
  ) as [string, VaultStatus[]][];

  it('is only in the search statuses', () => {
    const withLive = lists.filter(([, v]) => v.includes(VaultStatus.live)).map(([name]) => name);
    expect(withLive).toEqual(['VAULT_SEARCH_STATUSES']);
  });

  it('finds the status lists it checks', () => {
    expect(lists.map(([name]) => name)).toEqual(
      expect.arrayContaining(['VAULT_STATUSES_ACTIVE', 'VAULT_STATUSES_WITH_TVL', 'VAULT_STATUSES_WITH_VT_TOKENS'])
    );
  });
});
