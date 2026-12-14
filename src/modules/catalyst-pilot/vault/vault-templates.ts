/**
 * Curated factory registry for Cardano single-RWA vaults (liquid_vault.ak).
 *
 * Every vault is an instance of one template (same validator code, own seed ->
 * own script hash, VT policy and treasury). What differs per vault is data:
 * which RWA it holds, which Pyth feed prices it, how many feed units one RWA
 * unit represents, and the strategy that proposes rebalances.
 *
 * Only assets listed here can be deployed. Adding an asset is a reviewed code
 * change (policy, exact asset names, feed, unit conversion, due diligence), not
 * an admin form: a wrong feed or unit silently misprices every buy and redeem.
 */
import { PYTH_FEED } from '../pilot.constants';

import type { MandateInput } from '@/modules/ai-governance/ai-governance.service';

/** Validator code versions. A new contract version is a new template id; old ones stay for live vaults. */
export const VAULT_TEMPLATES = {
  /** v5: exact RWA asset names (M-4), bounded admin window (M-1), fee floor 0.3% (M-2). */
  SINGLE_RWA_V5: { validator: 'liquid_vault.liquid_vault.spend', minFeeBps: 30, maxRwaNames: 8 },
} as const;

export type VaultTemplateId = keyof typeof VAULT_TEMPLATES;

export type VaultStrategyId = 'rotation' | 'macro_rotation';

export interface RwaAssetPreset {
  id: string;
  /** Shown in the UI and AI prompts, e.g. "gold (XAU)". */
  label: string;
  /** Pyth Pro feed id (pyth_lazer_id) and the unit it quotes, e.g. troy ounce. */
  feedId: number;
  feedUnit: string;
  /** Feed units per one RWA token unit: unitNum / unitDen. */
  unitNum: bigint;
  unitDen: bigint;
  /** Exact on-chain asset; undefined on preprod = a mock token minted by the deploy script. */
  mainnet?: { policyId: string; assetNames: string[] };
  /** Reject trades while the reference market is closed (metals at weekends). */
  rejectClosedMarket: boolean;
  /** Allowed strategies for vaults of this asset. */
  strategies: VaultStrategyId[];
  /** Mainnet use is blocked until issuer/backing/redemption due diligence is recorded. */
  dueDiligence: 'done' | 'pending';
}

export const RWA_ASSETS: Record<string, RwaAssetPreset> = {
  silver: {
    id: 'silver',
    label: 'silver (XAG)',
    feedId: PYTH_FEED.XAG_USD,
    feedUnit: 'troy ounce',
    unitNum: 1n,
    unitDen: 1n,
    rejectClosedMarket: true,
    strategies: ['rotation'],
    dueDiligence: 'pending',
  },
  gold: {
    id: 'gold',
    label: 'gold (XAU)',
    feedId: PYTH_FEED.XAU_USD,
    feedUnit: 'troy ounce',
    // Set from the token's terms (e.g. 1 token = 1 g -> 1 / 31.1034768 oz = 10000/311035).
    unitNum: 1n,
    unitDen: 1n,
    rejectClosedMarket: true,
    strategies: ['rotation', 'macro_rotation'],
    dueDiligence: 'pending',
  },
};

export function rwaAsset(id: string): RwaAssetPreset {
  const a = RWA_ASSETS[id];
  if (!a) throw new Error(`unknown RWA asset "${id}" (known: ${Object.keys(RWA_ASSETS).join(', ')})`);
  return a;
}

/** Checks a vault definition against the template bounds before anything is sent on chain. */
export function assertDeployable(
  asset: RwaAssetPreset,
  opts: { network: 'mainnet' | 'preprod'; template: VaultTemplateId; feeBps: bigint; assetNames: string[] }
): void {
  const t = VAULT_TEMPLATES[opts.template];
  if (opts.feeBps < BigInt(t.minFeeBps) || opts.feeBps > 500n) {
    throw new Error(`fee ${opts.feeBps} bps outside ${t.minFeeBps}..500`);
  }
  if (!opts.assetNames.length || opts.assetNames.length > t.maxRwaNames) {
    throw new Error(`a vault holds 1..${t.maxRwaNames} RWA asset names`);
  }
  if (opts.network === 'mainnet') {
    if (asset.dueDiligence !== 'done') throw new Error(`${asset.label}: due diligence not recorded, mainnet blocked`);
    if (!asset.mainnet) throw new Error(`${asset.label}: no mainnet policy configured`);
    const allowed = new Set(asset.mainnet.assetNames.map(n => n.toLowerCase()));
    if (opts.assetNames.some(n => !allowed.has(n.toLowerCase()))) {
      throw new Error(`${asset.label}: asset name not in the registry`);
    }
  }
}

/**
 * Starting mandate of a new vault, by strategy. Saved once at registration with the AI off
 * (no outside holders yet, so it applies directly). Later changes are holder votes. Limits stay inside the template's contract
 * defaults (25% per trade, 10% reserve, 24 h gap).
 */
export function defaultMandate(strategy: VaultStrategyId, asset: RwaAssetPreset): MandateInput {
  const permittedActions = ['rebalance', 'pause', 'unpause', 'set_fee'];
  const limits = { maxTradePct: 25, minGapHours: 24, minStablePct: 25, ruleCooldownHours: 72 };
  if (strategy === 'macro_rotation') {
    return {
      objectives:
        `Hold ${asset.label} and USDCx. A deterministic macro score picks the ${asset.label} share of NAV: ` +
        'a weaker dollar, falling US 10Y yields and rising volatility (VXX) favour holding more. ' +
        'Defensive 70%, neutral 50%, risk-on 30%. Missing or stale macro data means no action.',
      rules: [
        {
          id: 'macro-regime',
          type: 'regime',
          windowHours: 24 * 30,
          deadbandPct: 1,
          tolerancePct: 7.5,
          signals: [
            { feed: `pyth:${PYTH_FEED.USD_INDEX}`, label: 'DXY', direction: -1 },
            { feed: `pyth:${PYTH_FEED.US_10Y_YIELD}`, label: 'US10Y', direction: -1 },
            { feed: `pyth:${PYTH_FEED.VXX}`, label: 'VXX', direction: 1 },
          ],
          regimes: [
            { name: 'defensive', minScore: 2, targetAssetPct: 70 },
            { name: 'neutral', minScore: -1, targetAssetPct: 50 },
            { name: 'risk-on', minScore: -3, targetAssetPct: 30 },
          ],
        },
      ],
      limits,
      permittedActions,
      votingHours: 48,
      quorumPct: 10,
      aiEnabled: false,
      // Holders approve this envelope; trades inside it run after a 2 h veto window.
      execution: 'auto',
      vetoHours: 2,
      vetoPct: 10,
    };
  }
  return {
    objectives:
      `Hold ${asset.label} priced by Pyth with a 50/50 split against USDCx, so redeems stay liquid. ` +
      'Rebalance back to 50% USDCx when it drifts outside 40-60%.',
    rules: [{ id: 'usdcx-band', type: 'band', minStablePct: 40, maxStablePct: 60, targetStablePct: 50 }],
    limits,
    permittedActions,
    votingHours: 48,
    quorumPct: 10,
    aiEnabled: false,
    execution: 'auto',
    vetoHours: 2,
    vetoPct: 10,
  };
}
