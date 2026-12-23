/**
 * Catalyst Pilot (Pyth Pro + USDCx on Cardano) constants.
 * Rules: docs.projectcatalyst.io "Proof of Adoption & Standard" + Additional Guidelines.
 */

export type CardanoNetwork = 'mainnet' | 'preprod';

export interface NetworkAssets {
  /** Policy id of the Pyth Pro State NFT ("Pyth State"). */
  pythStatePolicy: string;
  /** Verified USDCx policy id (Circle xReserve). */
  usdcxPolicy: string;
  /** USDCx asset name, hex of "USDCx". */
  usdcxAssetName: string;
}

export const PILOT_NETWORKS: Record<CardanoNetwork, NetworkAssets> = {
  mainnet: {
    pythStatePolicy: 'c935c937d0deda8975142c7b77aeef8f8cd48791e89a8ca7a0edc154',
    usdcxPolicy: '1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e34',
    usdcxAssetName: '5553444378',
  },
  preprod: {
    pythStatePolicy: 'c7d51d897fdfceb7682f4a1a9ef428a027ec0582cadee158429f7e45',
    usdcxPolicy: '31dde3db98ad05feb688d4dbb146b3b6054e1246cbcef98c79b0bf66',
    usdcxAssetName: '5553444378',
  },
};

export const USDCX_DECIMALS = 6;

/** Pyth Pro feed ids (pyth_lazer_id). */
export const PYTH_FEED = {
  ADA_USD: 16,
  /** Basket vaults check that USDCx is still worth $1. */
  USDC_USD: 7,
  /** Risk signals of the ADA risk rotation (off chain only). */
  BTC_USD: 1,
  /** iShares Core S&P 500 ETF: S&P 500 proxy (Pyth has no index feed). */
  SP500_IVV: 1213,
  XAG_USD: 345,
  XAU_USD: 346,
  /** Macro signals for the Macro Intelligence regime rule (off chain only, never priced in a tx). */
  USD_INDEX: 2307,
  US_10Y_YIELD: 1527,
  VXX: 1772,
} as const;

export const PYTH_PRO_REST_URL = 'https://pyth-lazer.dourolabs.app/v1';

/** Catalyst pilot program parameters (Standard §6, §7, AG §1). */
export const PILOT_RULES = {
  /** Cardano epoch length in seconds (5 days). */
  epochSeconds: 5 * 24 * 60 * 60,
  /** Single external wallet share above this counts at half (§6.2). */
  walletShareCap: 0.35,
  walletExcessFactor: 0.5,
  /** One day may contribute at most this share of the period total (§6.3). */
  dailyShareCap: 0.2,
  /** Floors per epoch as a fraction of target: first 3 = 1/12, last 3 = 1/6 (§7.1). */
  earlyFloorFraction: 1 / 12,
  lateFloorFraction: 1 / 6,
  floorEpochsEach: 3,
  freeMisses: 1,
} as const;

export interface IntegrationTarget {
  target: number;
  floor: number;
  minWallets: number;
}

/** L4VA declared targets (ADA of counted network fees). */
export const PILOT_TARGETS: Record<'oracle' | 'stablecoin', IntegrationTarget> = {
  oracle: { target: 500, floor: 300, minWallets: 30 },
  stablecoin: { target: 1000, floor: 360, minWallets: 36 },
};

/** Feeds sampled for macro regime rules (stored history; see MarketDataService). */
export const MACRO_FEEDS = [PYTH_FEED.USD_INDEX, PYTH_FEED.US_10Y_YIELD, PYTH_FEED.VXX] as const;

/** Signals of the ADA risk rotation: BTC and the S&P 500 up = risk-on, gold up = risk-off. */
export const RISK_FEEDS = [PYTH_FEED.BTC_USD, PYTH_FEED.SP500_IVV, PYTH_FEED.XAU_USD] as const;

/** Signal feeds (sampled history, never priced in a tx) each strategy's rules read. */
export const STRATEGY_SIGNAL_FEEDS: Record<string, readonly number[]> = {
  rotation: [],
  macro_rotation: MACRO_FEEDS,
  risk_rotation: RISK_FEEDS,
  basket_regime: RISK_FEEDS,
};

/** Pyth Pro history (TradingView-style OHLC), for backfilling stored samples. At most 500 candles a call. */
export const PYTH_PRO_HISTORY_URL = 'https://pyth.dourolabs.app/v1';

/** Pyth Pro symbols of the feeds we sample, for the history API (it takes symbols, not ids). */
export const PYTH_SYMBOL: Record<number, string> = {
  [PYTH_FEED.ADA_USD]: 'Crypto.ADA/USD',
  [PYTH_FEED.USDC_USD]: 'Crypto.USDC/USD',
  [PYTH_FEED.BTC_USD]: 'Crypto.BTC/USD',
  [PYTH_FEED.SP500_IVV]: 'Equity.US.IVV/USD',
  [PYTH_FEED.XAG_USD]: 'Metal.XAG/USD',
  [PYTH_FEED.XAU_USD]: 'Metal.XAU/USD',
  [PYTH_FEED.USD_INDEX]: 'FX.USDXY',
  [PYTH_FEED.US_10Y_YIELD]: 'InterestRate.US10Y',
  [PYTH_FEED.VXX]: 'Equity.US.VXX/USD',
};
