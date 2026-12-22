/**
 * Curated basket vaults (template V6, vault-contract/pilot/validators/basket_vault.ak).
 *
 * A basket holds several assets from the curated RWA_ASSETS registry plus USDCx. Which
 * assets, in which order, and their starting weight caps are a reviewed code change, like
 * single-asset vaults: a wrong feed or unit misprices every trade.
 */
import { PYTH_FEED } from '../pilot.constants';
import { RWA_ASSETS, RwaAssetPreset, rwaAsset } from '../vault/vault-templates';

import type { BasketAsset } from './basket.codec';

import type { MandateInput } from '@/modules/ai-governance/ai-governance.service';

/** Validator titles in vault-contract/pilot/plutus.json. */
export const BASKET_SCRIPTS = {
  mint: 'basket_vault.mint.mint',
  treasury: 'basket_vault.treasury.spend',
  trade: 'basket_vault.trade.withdraw',
  rebalance: 'basket_vault.rebalance.withdraw',
  admin: 'basket_vault.admin.withdraw',
} as const;

export const BASKET_TEMPLATE = 'BASKET_V6' as const;

/** lib/basket/basket.ak max_assets. */
export const BASKET_MAX_ASSETS = 5;
/** lib/basket/basket.ak min_treasury_lovelace (when ADA is a basket asset). */
export const BASKET_MIN_LOVELACE = 5_000_000n;

export type BasketStrategyId = 'basket_regime';

/** Target share of NAV per asset (percent) in one regime; the rest stays in USDCx. */
export interface BasketRegimeWeights {
  name: string;
  minScore: number;
  weights: Record<string, number>;
}

export interface BasketPreset {
  id: string;
  label: string;
  /** RWA_ASSETS ids, in datum order. */
  assets: string[];
  /**
   * Starting cap per asset, bps of NAV after a purchase. Configuration, as on the RH vaults:
   * the admin changes them any time (0..10000); deploy can override them (MAX_WEIGHTS_PCT).
   */
  maxWeightsBps: bigint[];
  strategies: BasketStrategyId[];
  /** Starting regimes of the basket mandate (holders can change them by vote). */
  regimes: BasketRegimeWeights[];
}

export const BASKETS: Record<string, BasketPreset> = {
  'gold-ada': {
    id: 'gold-ada',
    label: 'Gold + ADA',
    assets: ['gold', 'ada'],
    // No cap until configured.
    maxWeightsBps: [10_000n, 10_000n],
    strategies: ['basket_regime'],
    // Starting target weights of the AI mandate: placeholders until agreed with Rob; they are
    // mandate settings, changed after deploy like any mandate (admin, then holder vote).
    // Score from BTC, S&P 500 (risk-on +1) and gold (risk-off -1) over 7 days.
    regimes: [
      { name: 'risk-on', minScore: 2, weights: { gold: 20, ada: 50 } },
      { name: 'neutral', minScore: -1, weights: { gold: 35, ada: 30 } },
      { name: 'risk-off', minScore: -3, weights: { gold: 50, ada: 10 } },
    ],
  },
};

/**
 * Starting mandate of a basket vault: one regime rule that sets a target weight per asset from
 * Pyth risk signals; the AI proposes one asset <-> USDCx trade per step. AI off until enabled.
 */
export function defaultBasketMandate(b: BasketPreset): MandateInput {
  const labels = basketAssetPresets(b).map(a => a.label);
  const describe = (r: BasketRegimeWeights): string =>
    `${r.name} ${b.assets.map((id, i) => `${labels[i]} ${r.weights[id] ?? 0}%`).join(' / ')}`;
  return {
    objectives:
      `Hold a ${b.label} basket and USDCx. A deterministic risk score from Pyth signals sets a target weight ` +
      'per asset: rising BTC and S&P 500 (risk-on) favour ADA, rising gold (flight to safety) favours gold. ' +
      `${b.regimes.map(describe).join('; ')}; the rest in USDCx. One asset is traded per step, the one furthest ` +
      'from its target. Missing or stale signal data means no action.',
    rules: [
      {
        id: 'basket-regime',
        type: 'regime',
        windowHours: 24 * 7,
        deadbandPct: 2,
        tolerancePct: 5,
        signals: [
          { feed: `pyth:${PYTH_FEED.BTC_USD}`, label: 'BTC', direction: 1 },
          { feed: `pyth:${PYTH_FEED.SP500_IVV}`, label: 'S&P500', direction: 1 },
          { feed: `pyth:${PYTH_FEED.XAU_USD}`, label: 'XAU', direction: -1 },
        ],
        regimes: b.regimes.map(r => ({
          name: r.name,
          minScore: r.minScore,
          targetAssetPct: Object.values(r.weights).reduce((x, y) => x + y, 0),
          targetWeights: r.weights,
        })),
      },
    ],
    limits: { maxTradePct: 25, minGapHours: 24, minStablePct: 25, ruleCooldownHours: 72 },
    permittedActions: ['rebalance', 'pause', 'unpause', 'set_fee'],
    votingHours: 48,
    quorumPct: 10,
    aiEnabled: false,
    execution: 'auto',
    vetoHours: 2,
    vetoPct: 10,
  };
}

export function basketPreset(id: string): BasketPreset {
  const b = BASKETS[id];
  if (!b) throw new Error(`unknown basket "${id}" (known: ${Object.keys(BASKETS).join(', ')})`);
  if (b.assets.length < 1 || b.assets.length > BASKET_MAX_ASSETS) throw new Error(`${id}: 1..5 assets`);
  if (b.maxWeightsBps.length !== b.assets.length) throw new Error(`${id}: one weight cap per asset`);
  for (const a of b.assets) if (!RWA_ASSETS[a]) throw new Error(`${id}: unknown asset ${a}`);
  return b;
}

export const basketAssetPresets = (b: BasketPreset): RwaAssetPreset[] => b.assets.map(rwaAsset);

/**
 * Datum assets of a basket. Tokens use the registry's mainnet policy/name; on preprod a
 * token asset may be replaced by a mock (`mocks[assetId]`). ADA is always policy '' / name ''.
 */
export function basketDatumAssets(
  b: BasketPreset,
  network: 'mainnet' | 'preprod',
  mocks: Record<string, { policy: string; name: string }> = {}
): BasketAsset[] {
  return basketAssetPresets(b).map(a => {
    const isAda = a.mainnet?.policyId === '';
    let policy: string;
    let name: string;
    if (isAda) {
      policy = '';
      name = '';
    } else if (network === 'preprod' && mocks[a.id]) {
      ({ policy, name } = mocks[a.id]);
    } else {
      if (network === 'mainnet' && a.dueDiligence !== 'done') {
        throw new Error(`${a.label}: due diligence not recorded, mainnet blocked`);
      }
      if (!a.mainnet || a.mainnet.assetNames.length !== 1) {
        throw new Error(`${a.label}: needs exactly one registered mainnet asset name for a basket`);
      }
      policy = a.mainnet.policyId;
      name = a.mainnet.assetNames[0];
    }
    return {
      policy,
      name,
      feed: BigInt(a.feedId),
      unitNum: a.unitNum,
      unitDen: a.unitDen,
      rejectClosedMarket: a.rejectClosedMarket,
    };
  });
}
