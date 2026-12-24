import { describe, expect, it } from '@jest/globals';

import { historyWindows } from './pilot-history.backfill';

describe('history backfill windows', () => {
  it('splits a range into windows of at most 500 hourly bars', () => {
    const w = historyWindows(0, 35 * 86_400, 3600);
    expect(w).toHaveLength(2);
    expect(w[0]).toEqual([0, 500 * 3600]);
    expect(w[1]).toEqual([500 * 3600, 35 * 86_400]);
  });

  it('empty range gives no windows', () => {
    expect(historyWindows(100, 100, 3600)).toEqual([]);
  });
});
