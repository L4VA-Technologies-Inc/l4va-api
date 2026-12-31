import { describe, expect, it } from '@jest/globals';

import { toRawUnits, toWholeTokens } from './token-units';

describe('token units', () => {
  it.each([
    [260445912, 6, 260.445912],
    [158366157, 6, 158.366157],
    [50000000, 4, 5000],
    [42, 0, 42],
    [42, null, 42],
  ])('%s raw with %s decimals is %s tokens, and back', (raw, decimals, whole) => {
    expect(toWholeTokens(raw, decimals)).toBe(whole);
    expect(toRawUnits(whole, decimals)).toBe(raw);
  });
});
