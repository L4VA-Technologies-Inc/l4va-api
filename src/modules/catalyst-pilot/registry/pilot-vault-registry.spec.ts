import { describe, expect, it } from '@jest/globals';

import { rwaAsset } from '../vault/vault-templates';

import { RegisterVaultInput, datumProblem, registrationProblem } from './pilot-vault-registry.service';

const input: RegisterVaultInput = {
  slug: 'gold-rotation',
  name: 'Gold Rotation',
  assetId: 'gold',
  strategy: 'macro_rotation',
  scriptHash: 'ab'.repeat(28),
  scriptAddress: 'addr_test1wz...',
  refScript: `${'cd'.repeat(32)}#0`,
};

describe('vault factory registry', () => {
  it('accepts a curated definition', () => {
    expect(registrationProblem(input)).toBeNull();
  });

  it('rejects unknown assets, disallowed strategies and malformed ids', () => {
    expect(registrationProblem({ ...input, assetId: 'bitcoin' })).toContain('unknown asset');
    expect(registrationProblem({ ...input, assetId: 'silver', strategy: 'macro_rotation' })).toContain('not allowed');
    expect(registrationProblem({ ...input, slug: 'Gold Vault' })).toContain('slug');
    expect(registrationProblem({ ...input, scriptHash: 'xyz' })).toContain('scriptHash');
    expect(registrationProblem({ ...input, refScript: 'abc' })).toContain('refScript');
  });

  const state = { rwaPolicy: 'aa'.repeat(28), rwaNames: ['01'], priceFeed: 346n, unitNum: 1n, unitDen: 1n };

  it('datum must use the asset feed', () => {
    expect(datumProblem(rwaAsset('gold'), state, 'preprod')).toBeNull();
    expect(datumProblem(rwaAsset('gold'), { ...state, priceFeed: 345n }, 'preprod')).toContain('feed');
  });

  it('mainnet needs due diligence, the registered policy, names and unit conversion', () => {
    const gold = rwaAsset('gold');
    expect(datumProblem(gold, state, 'mainnet')).toContain('not cleared');
    const cleared = {
      ...gold,
      dueDiligence: 'done' as const,
      mainnet: { policyId: state.rwaPolicy, assetNames: ['01'] },
      unitNum: 10000n,
      unitDen: 311035n,
    };
    const ok = { ...state, unitNum: 20000n, unitDen: 622070n };
    expect(datumProblem(cleared, ok, 'mainnet')).toBeNull();
    expect(datumProblem(cleared, { ...ok, rwaPolicy: 'bb'.repeat(28) }, 'mainnet')).toContain('policy');
    expect(datumProblem(cleared, { ...ok, rwaNames: ['02'] }, 'mainnet')).toContain('asset name');
    expect(datumProblem(cleared, state, 'mainnet')).toContain('unit conversion');
  });
});
