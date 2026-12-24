import { describe, expect, it } from '@jest/globals';

import { leanCoinSelection } from './coin-selection';

type Rec = Record<string, bigint>;
const ops = {
  lovelaceOf: (a: Rec): bigint => a.lovelace ?? 0n,
  getUnits: (a: Rec): string[] => Object.keys(a),
  getByUnit: (a: Rec, u: string): bigint => a[u] ?? 0n,
};
const u = (name: string, assets: Rec, scriptRef?: unknown): { name: string; assets: Rec; scriptRef?: unknown } => ({
  name,
  assets,
  scriptRef,
});
const nfts = (n: number): Rec => Object.fromEntries(Array.from({ length: n }, (_, i) => [`nft${i}`, 1n]));
const pick = (available: ReturnType<typeof u>[], required: Rec): string[] =>
  leanCoinSelection(ops as never)(available as never, required as never).selectedUtxos.map(
    x => (x as unknown as { name: string }).name
  );

describe('leanCoinSelection', () => {
  it('leaves token-heavy UTxOs alone, even the largest', () => {
    const wallet = [
      u('collection', { lovelace: 900_000_000n, ...nfts(460) }),
      u('usdcx', { lovelace: 2_000_000n, usdcx: 100n }),
      u('ada', { lovelace: 50_000_000n }),
    ];
    expect(pick(wallet, { lovelace: 5_000_000n, usdcx: 60n })).toEqual(['usdcx', 'ada']);
  });

  it('takes the biggest of the light UTxOs, so few inputs are needed', () => {
    const wallet = [u('a', { lovelace: 5n }), u('b', { lovelace: 50n }), u('c', { lovelace: 20n })];
    expect(pick(wallet, { lovelace: 60n })).toEqual(['b', 'c']);
  });

  it('counts the ADA that token inputs bring', () => {
    expect(
      pick([u('usdcx', { lovelace: 10n, usdcx: 5n }), u('ada', { lovelace: 99n })], { lovelace: 8n, usdcx: 5n })
    ).toEqual(['usdcx']);
  });

  it('falls back to heavy UTxOs, lightest first, and to reference scripts last', () => {
    const wallet = [
      u('script', { lovelace: 100n }, {}),
      u('heavy', { lovelace: 100n, ...nfts(200) }),
      u('medium', { lovelace: 10n, ...nfts(20) }),
    ];
    expect(pick(wallet, { lovelace: 50n })).toEqual(['medium', 'heavy']);
    expect(pick(wallet, { lovelace: 150n })).toEqual(['medium', 'heavy', 'script']);
  });

  it('says what is missing', () => {
    expect(() => pick([u('ada', { lovelace: 5n })], { lovelace: 1n, usdcx: 3n })).toThrow('Insufficient usdcx');
  });
});
