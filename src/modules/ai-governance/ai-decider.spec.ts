import { describe, expect, it } from '@jest/globals';

import { vaultFacts } from './ai-decider.service';
import { MarketView, VaultSnapshot } from './ai-governance.types';

const NOW = Date.UTC(2026, 11, 22, 12);
const snap: VaultSnapshot = {
  navUsd: 1000,
  stableUsd: 500,
  assetUsd: 500,
  assetPrice: 4300,
  lotUsd: 138,
  priceFeed: 'pyth:346',
  paused: false,
  marketOpen: true,
  outsideVtPct: 50,
  lastTradeAtMs: NOW - 30 * 3_600_000,
};
const market: MarketView = { price: 4300, changePct: h => (h === 24 ? 1 : 2) };

describe('vaultFacts', () => {
  it('gives the last trade as hours ago, not as a timestamp', () => {
    const { vault } = vaultFacts(snap, market, NOW);
    expect(vault).toMatchObject({ hoursSinceLastTrade: 30, assetPrice: 4300 });
    expect(vault).not.toHaveProperty('lastTradeAtMs');
    expect(vaultFacts({ ...snap, lastTradeAtMs: null }, market, NOW).vault).toMatchObject({
      hoursSinceLastTrade: null,
    });
  });

  it('single asset: one price with its changes', () => {
    expect(vaultFacts(snap, market, NOW).market).toEqual({ price: 4300, change_24h_pct: 1, change_7d_pct: 2 });
  });

  it('basket: prices per asset, never the meaningless zero price', () => {
    const ada = { key: 'ada', label: 'ADA', usd: 500, price: 0.4, lotUsd: 4e-7, priceFeed: 'pyth:16' };
    const facts = vaultFacts(
      { ...snap, assetPrice: 0, assets: [ada] },
      { price: 0, changePct: () => -100, assets: [{ key: 'ada', price: 0.4, changePct: h => (h === 24 ? 3 : null) }] },
      NOW
    );
    expect(facts.market).toEqual({ assets: { ada: { price: 0.4, change_24h_pct: 3, change_7d_pct: null } } });
    expect(facts.vault).not.toHaveProperty('assetPrice');
  });
});
