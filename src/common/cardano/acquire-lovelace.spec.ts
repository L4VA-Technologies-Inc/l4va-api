import { describe, expect, it } from '@jest/globals';

import { acquireLovelace } from './acquire-lovelace';

import { Asset } from '@/database/asset.entity';
import { AssetType } from '@/types/asset.types';

describe('acquireLovelace', () => {
  it.each([
    [100, 100_000_000],
    [47_000, 47_000_000_000],
    [1_000_000, 1_000_000],
    [50_500_000, 50_500_000],
    ['80000000', 80_000_000],
    [0, 0],
    [null, 0],
  ])('reads %s as %s lovelace', (amount, expected) => {
    expect(acquireLovelace({ amount })).toBe(expected);
  });

  it('values an ADA asset the same in both units', () => {
    const ada = (quantity: number): Asset => Object.assign(new Asset(), { type: AssetType.ADA, quantity });
    expect(ada(100).normalizedQuantity).toBe(100);
    expect(ada(100_000_000).normalizedQuantity).toBe(100);
    expect(ada(100_000_000).valueAda).toBe(100);
  });
});
