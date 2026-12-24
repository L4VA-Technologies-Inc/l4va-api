import { describe, expect, it } from '@jest/globals';

import { defaultBasketMandate, vaultBasket } from '../basket/basket-templates';
import { registrationProblem } from '../registry/pilot-vault-registry.service';

import { CreateVaultInput, checkCreateVault } from './create-vault.input';
import { neededAda, spendableAda, stepsDone } from './pilot-vault-create.service';

const form = (over: Partial<CreateVaultInput> = {}): CreateVaultInput => ({
  name: 'Metals & ADA',
  ticker: 'METAL',
  assets: ['ada', 'silver', 'gold'],
  weights: {
    'risk-on': { gold: 10, silver: 10, ada: 50 },
    neutral: { gold: 25, silver: 15, ada: 20 },
    'risk-off': { gold: 50, silver: 10, ada: 0 },
  },
  feePct: 1.25,
  amounts: { gold: 10, silver: 20, ada: 500 },
  usdcx: 1000,
  ...over,
});

describe('create vault form', () => {
  it('turns a form into deploy values, assets always in the same order', () => {
    const c = checkCreateVault(form());
    expect(c.slug).toBe('metals-ada');
    expect(c.basket.assets).toEqual(['gold', 'silver', 'ada']);
    expect(c.basket.label).toBe('Gold + Silver + ADA');
    expect(c.startUnits).toEqual([10n, 20n, 500_000_000n]);
    expect(c.usdcxStart).toBe(1_000_000_000n);
    expect(c.feeBps).toBe(125n);
  });

  it('accepts one asset: no separate kind of vault', () => {
    const w = { gold: 50 };
    const c = checkCreateVault(form({ assets: ['gold'], weights: { 'risk-on': w, neutral: w, 'risk-off': w } }));
    expect(c.basket.id).toBe('gold');
    expect(c.startUnits).toEqual([10n]);
  });

  it.each<[string, Partial<CreateVaultInput>, string]>([
    ['unknown asset', { assets: ['gold', 'bitcoin'] }, 'unknown asset'],
    ['inherited key', { assets: ['constructor'] }, 'unknown asset'],
    ['no assets', { assets: [] }, 'choose 1 to 5'],
    ['same asset twice', { assets: ['gold', 'gold'] }, 'twice'],
    ['bad ticker', { ticker: 'a b' }, 'ticker'],
    ['fee too high', { feePct: 6 }, 'fee'],
    ['fee missing', { feePct: undefined }, 'fee'],
    ['part of a unit', { amounts: { gold: 1.5, silver: 20, ada: 500 } }, 'whole amount'],
    ['no starting amount', { amounts: { gold: 10, ada: 500 } }, 'silver'],
    ['ADA below the contract floor', { amounts: { gold: 10, silver: 20, ada: 4 } }, 'ADA'],
    ['name without latin letters', { name: 'Золото' }, 'latin'],
  ])('refuses: %s', (_, over, message) => {
    expect(() => checkCreateVault(form(over))).toThrow(message);
  });

  it('keeps 25% for USDCx in every regime', () => {
    const weights = { ...form().weights, 'risk-off': { gold: 60, silver: 10, ada: 6 } };
    expect(() => checkCreateVault(form({ weights }))).toThrow('leave at least 25% for USDCx');
  });

  it('starts with a mandate that has the chosen weights and the AI off', () => {
    const m = defaultBasketMandate(checkCreateVault(form()).basket);
    expect(m.aiEnabled).toBe(false);
    expect(m.objectives).toContain('Gold + Silver + ADA');
    expect(JSON.stringify(m.rules)).toContain('"targetWeights":{"gold":50,"silver":10,"ada":0}');
  });
});

describe('basket of a vault', () => {
  it('uses the stored custom basket, else the curated one', () => {
    const { assets, weights } = checkCreateVault(form()).input;
    expect(vaultBasket('gold-silver-ada', { basket: { assets, weights } }).assets).toHaveLength(3);
    expect(vaultBasket('gold-ada', null).label).toBe('Gold + ADA');
    expect(() => vaultBasket('gold-silver-ada', {})).toThrow('unknown basket');
  });

  it('registration refuses a stored basket with an asset outside the list', () => {
    const h = 'a'.repeat(56);
    const problem = registrationProblem({
      slug: 'x-vault',
      name: 'X',
      basketId: 'bitcoin',
      template: 'BASKET_V6',
      scriptHash: h,
      scriptAddress: 'addr_test1w',
      refScript: `${'b'.repeat(64)}#0`,
      manifest: { basket: { assets: ['bitcoin'], weights: {} } },
    });
    expect(problem).toContain('unknown asset');
  });
});

describe('deploy progress', () => {
  it('counts the finished steps', () => {
    expect(stepsDone({}, 'running')).toBe(0);
    expect(stepsDone({ usdcxPolicy: 'x', refs: { mint: 'a', treasury: 'a', admin: 'a' } }, 'running')).toBe(2);
    expect(stepsDone({}, 'done')).toBe(8);
  });
});

describe('project wallet check', () => {
  const utxo = (ada: number, extra: object = {}): never =>
    ({
      amount: [{ unit: 'lovelace', quantity: String(ada * 1e6) }],
      reference_script_hash: null,
      ...extra,
    }) as never;

  it('leaves contract scripts and the minimum of token outputs', () => {
    const withToken = utxo(50, {
      amount: [
        { unit: 'lovelace', quantity: '50000000' },
        { unit: 'aa', quantity: '1' },
      ],
    });
    expect(spendableAda([utxo(10), utxo(2.5), utxo(60, { reference_script_hash: 'aa' }), withToken])).toBe(57);
  });

  it('needs the ADA of the basket on top of the contract cost', () => {
    expect(neededAda({ gold: 5, ada: 200 }) - neededAda({ gold: 5, ada: 100 })).toBe(100);
    expect(neededAda({ gold: 5 })).toBe(neededAda({ ada: 5 }));
  });
});
