import { describe, expect, it } from '@jest/globals';
import type { ConfigService } from '@nestjs/config';

import { CATALYST_TAG_VALUE, PilotConfigService, tagMessage } from './pilot-config.service';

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

describe('Cardano API of the AI vaults', () => {
  const api = (env: Record<string, string>) =>
    new PilotConfigService({ get: (k: string) => env[k] } as unknown as ConfigService).blockfrost;

  it('is Demeter when CARDANO_API_URL is set, like the rest of the app', () => {
    expect(api({ CARDANO_API_URL: 'https://x.demeter.run/api/v0/', BLOCKFROST_API_KEY: 'k' })).toEqual({
      url: 'https://x.demeter.run/api/v0',
      key: 'k',
    });
    expect(api({ CARDANO_API_URL: 'https://x.demeter.run' })).toEqual({ url: 'https://x.demeter.run', key: '' });
    expect(
      api({ CARDANO_NETWORK: 'mainnet', CARDANO_API_URL: 'https://a', CARDANO_API_URL_MAINNET: 'https://b' })?.url
    ).toBe('https://b');
  });

  it('is hosted Blockfrost otherwise, and nothing without a key', () => {
    expect(api({ BLOCKFROST_API_KEY: 'k' })?.url).toBe('https://cardano-preprod.blockfrost.io/api/v0');
    expect(api({})).toBeUndefined();
  });
});
