import { describe, expect, it } from '@jest/globals';

import { CATALYST_TAG_VALUE, tagMessage } from './pilot-config.service';

/** Mirror of catalyst-tx-verifier eligibility.has_tag: one whole element of `msg`, exact match. */
const hasTag = (metadata: Record<number, { msg?: unknown }>): boolean => {
  const msg = metadata[674]?.msg;
  return Array.isArray(msg) && msg.includes('catalyst-pilot-2026:l4va');
};

describe('Catalyst message tag', () => {
  it('is the registered program tag', () => {
    expect(CATALYST_TAG_VALUE).toBe('catalyst-pilot-2026:l4va');
  });

  it('stays one whole element when a note is added', () => {
    expect(hasTag({ 674: { msg: tagMessage(CATALYST_TAG_VALUE) } })).toBe(true);
    expect(hasTag({ 674: { msg: tagMessage(CATALYST_TAG_VALUE, 'rebalance buy #1') } })).toBe(true);
    // What the old code wrote: the tag inside a longer line never matches.
    expect(hasTag({ 674: { msg: [`${CATALYST_TAG_VALUE} rebalance buy`] } })).toBe(false);
  });

  it('keeps every line within the CIP-20 64-byte limit', () => {
    expect(tagMessage(CATALYST_TAG_VALUE, 'x'.repeat(100))[1]).toHaveLength(64);
  });
});
