import { describe, expect, it } from '@jest/globals';

import { validateRules } from '../../ai-governance/trigger-engine';
import { toPilotAction } from '../governance/pilot-ai.adapter';
import { RegisterVaultInput, basketDatumProblem, registrationProblem } from '../registry/pilot-vault-registry.service';

import { BASKETS, basketDatumAssets, basketPreset, defaultBasketMandate } from './basket-templates';
import type { BasketState } from './basket.codec';

import { DEFAULT_LIMITS, MandateView, VaultSnapshot } from '@/modules/ai-governance/ai-governance.types';

const h = (c: string): string => c.repeat(56);
const ref = (c: string): string => `${c.repeat(64)}#0`;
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
  manifest: { scripts, refs },
};

const gold = basketPreset('gold-ada');
const mockGold = { policy: h('d'), name: '50696c6f74476f6c64' };
const state = (over: Partial<BasketState> = {}): BasketState => ({
  config: {
    assets: basketDatumAssets(gold, 'preprod', { gold: mockGold }),
    usdcxPolicy: h('e'),
    usdcxName: '5553444378',
    pythId: h('f'),
    vtName: '5442534b54',
    trade: scripts.trade,
    rebalance: scripts.rebalance,
    adminLogic: scripts.admin,
  },
  admin: h('c'),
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
const s3 = { trade: scripts.trade, rebalance: scripts.rebalance, admin: scripts.admin };

describe('basket registration', () => {
  it('accepts the deploy script output', () => {
    expect(registrationProblem(input)).toBeNull();
  });

  it('needs a curated basket, an allowed strategy and every script', () => {
    expect(registrationProblem({ ...input, basketId: 'gold-silver' })).toContain('unknown basket');
    expect(registrationProblem({ ...input, strategy: 'rotation' })).toContain('not allowed');
    expect(registrationProblem({ ...input, manifest: { scripts, refs: { ...refs, trade: 'x' } } })).toContain(
      'refs.trade'
    );
    expect(registrationProblem({ ...input, scriptHash: h('9') })).toContain('mint policy');
  });

  it('datum must match the basket preset and the manifest', () => {
    expect(basketDatumProblem(gold, state(), 'preprod', s3)).toBeNull();
    const [g, a] = state().config.assets;
    const withAssets = (assets: (typeof g)[]): BasketState => ({ ...state(), config: { ...state().config, assets } });
    expect(basketDatumProblem(gold, withAssets([a, g]), 'preprod', s3)).toContain('feed');
    expect(basketDatumProblem(gold, withAssets([{ ...g, unitDen: 7n }, a]), 'preprod', s3)).toContain('unit');
    expect(basketDatumProblem(gold, withAssets([g]), 'preprod', s3)).toContain('1 assets');
    expect(basketDatumProblem(gold, state({ maxWeights: [10_000n, 3_000n] }), 'preprod', s3)).toBeNull();
    expect(basketDatumProblem(gold, state({ maxWeights: [10_001n, 7000n] }), 'preprod', s3)).toContain('weight cap');
    expect(basketDatumProblem(gold, state(), 'preprod', { ...s3, trade: h('9') })).toContain('logic scripts');
    // Mock gold is fine on preprod, never on mainnet.
    expect(basketDatumProblem(gold, state(), 'mainnet', s3)).toContain('not cleared');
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
