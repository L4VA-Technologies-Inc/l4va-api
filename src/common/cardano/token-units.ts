/** Raw on-chain units → whole tokens, the unit of prices, of the UI and of DexHunter's `amount_in`. */
export const toWholeTokens = (raw: number, decimals?: number | null): number => {
  const d = Number(decimals) || 0;
  return d > 0 ? Number((raw / 10 ** d).toFixed(d)) : raw;
};

/** Whole tokens → raw on-chain units, the unit of `asset.quantity` and of wallet balances. */
export const toRawUnits = (whole: number, decimals?: number | null): number =>
  Math.round(whole * 10 ** (Number(decimals) || 0));
