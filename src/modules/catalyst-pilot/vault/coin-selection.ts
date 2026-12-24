import type { CoinSelectionFunction } from '@evolution-sdk/evolution/sdk/builders/CoinSelection' with { 'resolution-mode': 'import' };

type Assets = Parameters<CoinSelectionFunction>[1];
type UTxO = Parameters<CoinSelectionFunction>[0][number];

/** The parts of the SDK's Assets module this needs (it is an ES module, loaded at runtime). */
interface AssetOps {
  lovelaceOf(a: Assets): bigint;
  getUnits(a: Assets): readonly string[];
  getByUnit(a: Assets, unit: string): bigint;
}

/** Up to this many tokens a UTxO is as good as any other: the bigger amount wins. */
const LIGHT_TOKENS = 10;

/**
 * Picks inputs that carry few other tokens. The SDK's default takes the largest UTxOs, and all their
 * tokens return in the change output: a wallet with NFT collections or airdrops then builds a tx
 * over the 16 KB limit. Here: the needed tokens first, then plain ADA, token-heavy UTxOs last.
 */
export function leanCoinSelection(ops: AssetOps): CoinSelectionFunction {
  const tokens = (u: UTxO): string[] => ops.getUnits(u.assets).filter(x => x !== 'lovelace');
  const amountOf = (u: UTxO, unit: string): bigint => {
    if (unit === 'lovelace') return ops.lovelaceOf(u.assets);
    return ops.getUnits(u.assets).includes(unit) ? ops.getByUnit(u.assets, unit) : 0n;
  };

  return (available, required) => {
    const weight = new Map(
      available.map(u => {
        const n = tokens(u).length;
        // Spending a UTxO with a reference script costs a fee and destroys the script: last resort.
        return [u, u.scriptRef ? Infinity : n === 0 ? 0 : n <= LIGHT_TOKENS ? 1 : n] as const;
      })
    );
    const selected = new Set<UTxO>();
    const cover = (unit: string, need: bigint): void => {
      let have = 0n;
      for (const u of selected) have += amountOf(u, unit);
      const candidates = available
        .filter(u => !selected.has(u) && amountOf(u, unit) > 0n)
        .sort((a, b) => {
          const [wa, wb] = [weight.get(a)!, weight.get(b)!];
          if (wa !== wb) return wa < wb ? -1 : 1;
          const [xa, xb] = [amountOf(a, unit), amountOf(b, unit)];
          return xa === xb ? 0 : xa > xb ? -1 : 1;
        });
      for (const u of candidates) {
        if (have >= need) return;
        selected.add(u);
        have += amountOf(u, unit);
      }
      if (have < need) throw new Error(`Insufficient ${unit}: need ${need}, have ${have}`);
    };

    // Tokens first: their UTxOs bring ADA too.
    for (const unit of ops.getUnits(required)) {
      if (unit !== 'lovelace') cover(unit, ops.getByUnit(required, unit));
    }
    cover('lovelace', ops.lovelaceOf(required));
    return { selectedUtxos: [...selected] };
  };
}
