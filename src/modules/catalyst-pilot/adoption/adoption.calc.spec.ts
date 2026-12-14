import { describe, expect, it } from '@jest/globals';

import { PILOT_TARGETS } from '../pilot.constants';

import {
  PilotTx,
  adoptionFraction,
  applyDailyCap,
  applyWalletCap,
  buildReport,
  combinedFraction,
  floorFor,
  selectCounted,
} from './adoption.calc';

const DAY = 86_400;
const T0 = Date.UTC(2027, 0, 1) / 1000;

function tx(over: Partial<PilotTx> & { i: number }): PilotTx {
  return {
    txHash: `tx${over.i}`,
    blockTime: T0 + (over.i % 10) * DAY,
    epochNo: 682,
    feeLovelace: 600_000,
    payers: [`stake${over.i}`],
    runsDeclaredScript: true,
    consumesPyth: true,
    movesUsdcx: true,
    ...over,
  };
}

describe('catalyst adoption calc', () => {
  describe('selectCounted', () => {
    it('requires a declared script', () => {
      expect(selectCounted([tx({ i: 1, runsDeclaredScript: false })], 'oracle', new Set())).toHaveLength(0);
    });

    it('oracle needs Pyth, stablecoin needs USDCx', () => {
      const t = tx({ i: 1, consumesPyth: false });
      expect(selectCounted([t], 'oracle', new Set())).toHaveLength(0);
      expect(selectCounted([t], 'stablecoin', new Set())).toHaveLength(1);
    });

    it('drops a tx when any payer is an own wallet', () => {
      const t = tx({ i: 1, payers: ['ext', 'own'] });
      expect(selectCounted([t], 'oracle', new Set(['own']))).toHaveLength(0);
    });

    it('splits the fee equally among external payers', () => {
      const [c] = selectCounted([tx({ i: 1, payers: ['a', 'b'], feeLovelace: 1_000_000 })], 'oracle', new Set());
      expect(c.shares).toEqual({ a: 0.5, b: 0.5 });
    });
  });

  describe('applyDailyCap', () => {
    it('leaves even days untouched', () => {
      const days = Object.fromEntries([...Array(10)].map((_, i) => [`d${i}`, 10]));
      expect(applyDailyCap(days).capped).toEqual([]);
    });

    it('caps one spiking day to 20% of the raw period total', () => {
      const days: Record<string, number> = { big: 100 };
      for (let i = 0; i < 8; i++) days[`d${i}`] = 10; // 80 + 100 = 180
      const { allowed, capped } = applyDailyCap(days);
      expect(capped).toEqual(['big']);
      expect(allowed.big).toBeCloseTo(36, 6);
      expect(allowed.d0).toBe(10);
    });

    it('never collapses to zero with few active days', () => {
      const { allowed } = applyDailyCap({ a: 10, b: 10 });
      expect(allowed.a).toBeCloseTo(4, 6);
    });
  });

  describe('applyWalletCap', () => {
    it('counts the excess over 35% at half', () => {
      const { counted, largestShare } = applyWalletCap({ whale: 60, a: 20, b: 20 });
      // limit 35; whale 35 + 25 * 0.5 = 47.5; total 87.5
      expect(counted).toBeCloseTo(87.5, 6);
      expect(largestShare).toBeCloseTo(0.6, 6);
    });
  });

  describe('floors', () => {
    const window = [682, 683, 684, 685, 686, 687];
    it('first three epochs 1/12, last three 1/6', () => {
      expect(floorFor(682, window, 1000)).toBeCloseTo(83.333, 2);
      expect(floorFor(687, window, 1000)).toBeCloseTo(166.667, 2);
      expect(floorFor(681, window, 1000)).toBeNull(); // entry epoch has no floor
    });
  });

  describe('adoptionFraction', () => {
    it('is zero at or below floor, one at target', () => {
      const t = PILOT_TARGETS.stablecoin;
      expect(adoptionFraction(360, t, 40)).toBe(0);
      expect(adoptionFraction(1000, t, 40)).toBe(1);
      expect(adoptionFraction(680, t, 40)).toBeCloseTo(0.5, 6);
    });

    it('is zero below the wallet minimum', () => {
      expect(adoptionFraction(1000, PILOT_TARGETS.stablecoin, 35)).toBe(0);
    });
  });

  describe('combinedFraction', () => {
    it('weights by declared targets (500 / 1000)', () => {
      expect(
        combinedFraction([
          { fraction: 1, target: 500 },
          { fraction: 0.5, target: 1000 },
        ])
      ).toBeCloseTo(2 / 3, 6);
    });
  });

  describe('buildReport', () => {
    it('produces per-epoch rows and counts distinct wallets', () => {
      const txs = [...Array(40)].map((_, i) => tx({ i, epochNo: 682 + (i % 6) }));
      const r = buildReport({
        txs,
        integration: 'stablecoin',
        ownWallets: new Set(),
        target: PILOT_TARGETS.stablecoin,
        windowEpochs: [682, 683, 684, 685, 686, 687],
      });
      expect(r.txCount).toBe(40);
      expect(r.distinctWallets).toBe(40);
      expect(r.grossFeesAda).toBeCloseTo(24, 6);
      expect(r.epochs).toHaveLength(6);
      expect(r.floorMisses).toBe(6); // 24 ADA total is far below the floors
      expect(r.fraction).toBe(0);
    });
  });
});

describe('per-vault breakdown', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { vaultBreakdown } = require('./adoption.calc');
  const tx = (hash: string, scripts: string[], payer: string, fee = 400_000): PilotTx => ({
    txHash: hash,
    blockTime: 1_800_000_000,
    epochNo: 600,
    feeLovelace: fee,
    payers: [payer],
    runsDeclaredScript: scripts.length > 0,
    scriptHashes: scripts,
    consumesPyth: true,
    movesUsdcx: true,
  });

  it('splits counted fees by the vault script the tx ran, excluding own wallets', () => {
    const rows = vaultBreakdown(
      [tx('a', ['gold'], 'u1'), tx('b', ['gold'], 'u2'), tx('c', ['silver'], 'u1'), tx('d', ['gold'], 'team')],
      ['gold', 'silver'],
      new Set(['team'])
    );
    const gold = rows.find(
      (r: { scriptHash: string; integration: string }) => r.scriptHash === 'gold' && r.integration === 'oracle'
    );
    expect(gold).toMatchObject({ txCount: 2, grossFeesAda: 0.8, distinctWallets: 2 });
    const silver = rows.find(
      (r: { scriptHash: string; integration: string }) => r.scriptHash === 'silver' && r.integration === 'stablecoin'
    );
    expect(silver).toMatchObject({ txCount: 1, grossFeesAda: 0.4, distinctWallets: 1 });
  });
});
