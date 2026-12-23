import {
  BASKET_REGIMES,
  BasketPreset,
  CustomBasket,
  basketAssetPresets,
  customBasket,
} from '../basket/basket-templates';

/** What the create form sends. Amounts are whole units people type: 10 g of gold, 500 ADA, 1000 USDCx. */
export interface CreateVaultInput {
  name: string;
  ticker: string;
  assets: string[];
  weights: CustomBasket['weights'];
  feePct: number;
  /** Starting amount per asset id. */
  amounts: Record<string, number>;
  usdcx: number;
}

export const CREATE_LIMITS = { minFeePct: 0.3, maxFeePct: 5, maxAmount: 100_000, minAda: 5, minUsdcx: 10 } as const;

export interface CheckedCreateVault {
  input: CreateVaultInput;
  slug: string;
  basket: BasketPreset;
  feeBps: bigint;
  startUnits: bigint[];
  usdcxStart: bigint;
}

export const slugOf = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replace(/^-+|-+$/g, '');

const wholeIn = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/** Checks the form and turns it into deploy values. Throws with a message for people. */
export function checkCreateVault(raw: CreateVaultInput): CheckedCreateVault {
  const name = typeof raw?.name === 'string' ? raw.name.trim() : '';
  if (name.length < 3 || name.length > 40) throw new Error('name: 3 to 40 characters');
  const slug = slugOf(name);
  if (slug.length < 2) throw new Error('name: use latin letters or digits');
  if (typeof raw.ticker !== 'string' || !/^[A-Z0-9]{2,10}$/.test(raw.ticker)) {
    throw new Error('ticker: 2 to 10 capital letters or digits');
  }
  if (!Array.isArray(raw.assets) || raw.assets.some(a => typeof a !== 'string')) throw new Error('choose the assets');
  const basket = customBasket({ assets: raw.assets, weights: raw.weights });
  const feeBps = typeof raw.feePct === 'number' ? Math.round(raw.feePct * 100) : NaN;
  if (!(feeBps >= CREATE_LIMITS.minFeePct * 100 && feeBps <= CREATE_LIMITS.maxFeePct * 100)) {
    throw new Error(`fee: ${CREATE_LIMITS.minFeePct}% to ${CREATE_LIMITS.maxFeePct}%`);
  }
  if (!wholeIn(raw.usdcx, CREATE_LIMITS.minUsdcx, CREATE_LIMITS.maxAmount)) {
    throw new Error(`USDCx: a whole amount from ${CREATE_LIMITS.minUsdcx} to ${CREATE_LIMITS.maxAmount}`);
  }
  const startUnits = basketAssetPresets(basket).map(a => {
    const isAda = a.mainnet?.policyId === '';
    const min = isAda ? CREATE_LIMITS.minAda : 1;
    const amount = raw.amounts?.[a.id];
    if (!wholeIn(amount, min, CREATE_LIMITS.maxAmount)) {
      throw new Error(`${a.label}: a whole amount from ${min} to ${CREATE_LIMITS.maxAmount}`);
    }
    return isAda ? BigInt(amount) * 1_000_000n : BigInt(amount);
  });
  return {
    // Only the checked fields are stored.
    input: {
      name,
      ticker: raw.ticker,
      assets: basket.assets,
      weights: Object.fromEntries(basket.regimes.map(r => [r.name, r.weights])),
      feePct: feeBps / 100,
      amounts: Object.fromEntries(basket.assets.map(a => [a, raw.amounts[a]])),
      usdcx: raw.usdcx,
    },
    slug,
    basket,
    feeBps: BigInt(feeBps),
    startUnits,
    usdcxStart: BigInt(raw.usdcx) * 1_000_000n,
  };
}

/** Regime names in the order the form shows them. */
export const REGIME_NAMES = BASKET_REGIMES.map(r => r.name);
