import { describe, expect, it } from '@jest/globals';

import { validateRules } from '../../ai-governance/trigger-engine';
import { toPilotAction } from '../governance/pilot-ai.adapter';
import { PILOT_NETWORKS } from '../pilot.constants';
import {
  RegisterVaultInput,
  basketDatumProblem,
  basketScriptsProblem,
  registrationProblem,
} from '../registry/pilot-vault-registry.service';

import { basketDeployment } from './basket-scripts';
import { BASKETS, basketDatumAssets, basketPreset, defaultBasketMandate } from './basket-templates';
import type { BasketState } from './basket.codec';

import { DEFAULT_LIMITS, MandateView, VaultSnapshot } from '@/modules/ai-governance/ai-governance.types';

const h = (c: string): string => c.repeat(56);
const ref = (c: string): string => `${c.repeat(64)}#0`;
const seed = { txHash: '5e'.repeat(32), outputIndex: 1 };
const net = PILOT_NETWORKS.preprod;
const scripts = { mint: h('a'), treasury: h('b'), trade: h('1'), rebalance: h('2'), admin: h('3') };
const refs = { mint: ref('a'), treasury: ref('b'), trade: ref('1'), rebalance: ref('2'), admin: ref('3') };

const input: RegisterVaultInput = {
  slug: 'gold-ada',
  name: 'Gold + ADA',
  basketId: 'gold-ada',
  template: 'BASKET_V6',
  scriptHash: scripts.mint,
  scriptAddress: 'addr_test1wz...',
  refScript: refs.mint,
  manifest: { seed, scripts, refs },
};

const gold = basketPreset('gold-ada');
const mockGold = { policy: h('d'), name: '50696c6f74476f6c64' };
const state = (over: Partial<BasketState> = {}): BasketState => ({
  config: {
    assets: basketDatumAssets(gold, 'preprod', { gold: mockGold }),
    usdcxPolicy: net.usdcxPolicy,
    usdcxName: net.usdcxAssetName,
    usdcxFeed: 7n,
    pythId: net.pythStatePolicy,
    vtName: '5442534b54',
    trade: scripts.trade,
    rebalance: scripts.rebalance,
    adminLogic: scripts.admin,
  },
  admin: h('c'),
  approver: h('8'),
  vtSupply: 1_000_000n,
  feeBps: 100n,
  feeAddress: { payment: { type: 'key', hash: h('c') } },
  pausedUntil: 0n,
  maxAgeMs: 55_000n,
  maxValidityMs: 300_000n,
  rebalance: { maxTradeBps: 2500n, maxSlippageBps: 100n, minGapMs: 86_400_000n, minReserveBps: 1000n },
  maxWeights: [7000n, 7000n],
  lastRebalanceMs: 0n,
  ...over,
});
const problem = (s: BasketState, n: 'preprod' | 'mainnet' = 'preprod', x = s3): string | null =>
  basketDatumProblem(gold, s, n, x, net);
const s3 = { trade: scripts.trade, rebalance: scripts.rebalance, admin: scripts.admin };

describe('basket registration', () => {
  it('accepts the deploy script output', () => {
    expect(registrationProblem(input)).toBeNull();
  });

  it('needs a curated basket, an allowed strategy and every script', () => {
    expect(registrationProblem({ ...input, basketId: 'gold-silver' })).toContain('unknown basket');
    expect(registrationProblem({ ...input, strategy: 'rotation' })).toContain('not allowed');
    expect(registrationProblem({ ...input, manifest: { seed, scripts, refs: { ...refs, trade: 'x' } } })).toContain(
      'refs.trade'
    );
    expect(registrationProblem({ ...input, scriptHash: h('9') })).toContain('mint policy');
    expect(registrationProblem({ ...input, manifest: { scripts, refs } })).toContain('manifest.seed');
  });

  it('datum must match the basket preset and the manifest', () => {
    expect(problem(state())).toBeNull();
    const [g, a] = state().config.assets;
    const withAssets = (assets: (typeof g)[]): BasketState => ({ ...state(), config: { ...state().config, assets } });
    expect(problem(withAssets([a, g]))).toContain('feed');
    expect(problem(withAssets([{ ...g, unitDen: 7n }, a]))).toContain('unit');
    expect(problem(withAssets([g]))).toContain('1 assets');
    expect(problem(state({ maxWeights: [10_000n, 3_000n] }))).toBeNull();
    expect(problem(state({ maxWeights: [10_001n, 7000n] }))).toContain('weight cap');
    expect(problem(state(), 'preprod', { ...s3, trade: h('9') })).toContain('logic scripts');
    // Mock gold is fine on preprod, never on mainnet.
    expect(problem(state(), 'mainnet')).toContain('not cleared');
  });
});

describe('basket scripts are recomputed, not trusted', () => {
  const real = basketDeployment(seed, 'preprod');
  const ours: RegisterVaultInput = {
    ...input,
    scriptHash: real.hashes.mint,
    scriptAddress: real.treasuryAddress,
    manifest: { seed, scripts: real.hashes, refs },
  };

  it('accepts the contract deployed from the seed', () => {
    expect(basketScriptsProblem(ours, 'preprod')).toBeNull();
  });

  it.each(['mint', 'treasury', 'trade', 'rebalance', 'admin'] as const)('refuses a foreign %s script', k => {
    const manifest = { seed, refs, scripts: { ...real.hashes, [k]: h('9') } };
    expect(basketScriptsProblem({ ...ours, manifest }, 'preprod')).toContain(`${k} script`);
  });

  it('refuses another seed, another treasury address and the wrong network', () => {
    const manifest = { seed: { ...seed, outputIndex: 2 }, refs, scripts: real.hashes };
    expect(basketScriptsProblem({ ...ours, manifest }, 'preprod')).toContain('mint script');
    expect(basketScriptsProblem({ ...ours, scriptAddress: 'addr_test1wz' }, 'preprod')).toContain('scriptAddress');
    expect(basketScriptsProblem(ours, 'mainnet')).toContain('scriptAddress');
  });

  it('refuses a datum with a fake Pyth, fake USDCx, wrong USDC feed or missing approver', () => {
    const cfg = (over: Partial<BasketState['config']>): BasketState => ({
      ...state(),
      config: { ...state().config, ...over },
    });
    expect(problem(cfg({ pythId: h('f') }))).toContain('Pyth policy');
    expect(problem(cfg({ usdcxPolicy: h('e') }))).toContain('USDCx');
    expect(problem(cfg({ usdcxName: '00' }))).toContain('USDCx');
    expect(problem(cfg({ usdcxFeed: 16n }))).toContain('USDC feed');
    expect(problem(cfg({ usdcxFeed: undefined }))).toContain('USDC feed');
    expect(problem(state({ approver: undefined }))).toContain('approver');
    expect(problem(state({ approver: h('c') }))).toContain('approver');
  });
});

describe('basket mandate and AI actions', () => {
  it('default mandate is a valid weights regime', () => {
    const m = defaultBasketMandate(BASKETS['gold-ada']);
    expect(validateRules(m.rules)).toBeNull();
    expect(m.permittedActions).toEqual(['rebalance', 'pause', 'unpause', 'set_fee']);
  });

  const snap: VaultSnapshot = {
    navUsd: 10_000,
    stableUsd: 5_000,
    assetUsd: 5_000,
    assetPrice: 0,
    lotUsd: 0.0000005,
    priceFeed: 'pyth:346',
    paused: false,
    marketOpen: true,
    outsideVtPct: 50,
    lastTradeAtMs: null,
    assets: [
      { key: 'gold', label: 'gold', usd: 3_000, price: 3600, lotUsd: 3600, priceFeed: 'pyth:346' },
      { key: 'ada', label: 'ADA', usd: 2_000, price: 0.5, lotUsd: 0.0000005, priceFeed: 'pyth:16' },
    ],
  };
  const mandate = { limits: DEFAULT_LIMITS } as MandateView;

  it('sizes the trigger asset in its own base units', () => {
    expect(
      toPilotAction({ type: 'rebalance', side: 'buy', amountUsd: 100, asset: 'ada' }, mandate, snap)
    ).toMatchObject({
      asset: 1,
      assetKey: 'ada',
      units: '200000000',
    });
    // 8000 USD of gold at 3600 per unit -> 2 units
    expect(
      toPilotAction({ type: 'rebalance', side: 'sell', amountUsd: 8000, asset: 'gold' }, mandate, snap)
    ).toMatchObject({ asset: 0, units: '2' });
  });

  it('refuses a basket trade without a basket asset', () => {
    expect(() => toPilotAction({ type: 'rebalance', side: 'buy', amountUsd: 100 }, mandate, snap)).toThrow(
      'basket asset'
    );
  });
});
