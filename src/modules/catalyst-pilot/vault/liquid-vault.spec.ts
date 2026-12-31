import { describe, expect, it } from '@jest/globals';

import {
  VaultState,
  decodeVaultState,
  encodeMintAction,
  encodeSpendAction,
  encodeVaultState,
  fromCborHex,
  toCborHex,
} from './liquid-vault.codec';
import {
  floor,
  frac,
  navUsd,
  priceBand,
  pythPrice,
  quoteBuy,
  quoteRebalance,
  quoteRedeem,
  redeemGross,
  vtForDeposit,
} from './liquid-vault.math';

// Golden vectors produced by vault-contract/pilot/validators/golden.test.ak (cbor.serialise).
const GOLDEN_STATE =
  'D8799F581CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA4654534C56524C1A01AB3F00581C8D9CD65C4555E4224ED276AF47BE7785AE8056B4436AAC4EF69EF6699F4B546F746F53696C76657231FF0101581C1F3AEC8BFE7EA4FE14C5F121E2A92E301AFE414147860D557CAC7E34455553444378190159D8799F581CC935C937D0DEDA8975142C7B77AEEF8F8CD48791E89A8CA7A0EDC1541A0001D4C01A000493E0D87A80FF1864D8799FD8799F581CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBFFD8799FD8799FD8799F581CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCFFFFFFFF00D8799F1909C418641A05265C001903E8FF00FF';

const golden: VaultState = {
  admin: 'aa'.repeat(28),
  vtName: Buffer.from('TSLVRL').toString('hex'),
  vtSupply: 28_000_000n,
  rwaPolicy: '8d9cd65c4555e4224ed276af47be7785ae8056b4436aac4ef69ef669',
  rwaNames: ['546f746f53696c76657231'],
  unitNum: 1n,
  unitDen: 1n,
  usdcxPolicy: '1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e34',
  usdcxName: '5553444378',
  priceFeed: 345n,
  rules: {
    pythId: 'c935c937d0deda8975142c7b77aeef8f8cd48791e89a8ca7a0edc154',
    maxAgeMs: 120_000n,
    maxValidityMs: 300_000n,
    rejectClosedMarket: true,
  },
  feeBps: 100n,
  feeAddress: { payment: { type: 'key', hash: 'bb'.repeat(28) }, stake: { type: 'key', hash: 'cc'.repeat(28) } },
  pausedUntil: 0n,
  rebalance: { maxTradeBps: 2500n, maxSlippageBps: 100n, minGapMs: 86_400_000n, minReserveBps: 1000n },
  lastRebalanceMs: 0n,
};

describe('liquid vault codec', () => {
  it('decodes the Aiken golden VaultState', () => {
    expect(decodeVaultState(fromCborHex(GOLDEN_STATE))).toEqual(golden);
  });

  it('encodes to the same Plutus data as Aiken', () => {
    expect(fromCborHex(toCborHex(encodeVaultState(golden)))).toEqual(fromCborHex(GOLDEN_STATE));
  });

  it('encodes redeemers like Aiken', () => {
    const same = (pd: ReturnType<typeof encodeSpendAction>, hex: string): void =>
      expect(fromCborHex(toCborHex(pd))).toEqual(fromCborHex(hex));
    same(encodeSpendAction('Buy'), 'D87980');
    same(encodeSpendAction('Redeem'), 'D87A80');
    same(encodeSpendAction('Admin'), 'D87B80');
    same(encodeSpendAction('Rebalance'), 'D87C80');
    same(encodeMintAction({ type: 'Init', initialVt: 28_000_000n }), 'D8799F1A01AB3F00FF');
    same(encodeMintAction({ type: 'Trade' }), 'D87A80');
  });
});

describe('liquid vault math (mirrors Aiken tests)', () => {
  it('floors like Aiken rational.floor', () => {
    expect(floor(frac(7n, 2n))).toBe(3n);
    expect(floor(frac(-7n, 2n))).toBe(-4n);
  });

  it('NAV for 28 oz at 31.25 USD', () => {
    const nav = navUsd({ rwaUnits: 28n, unitNum: 1n, unitDen: 1n, priceUsd: pythPrice(3_125_000n, -5), usdcxHeld: 0n });
    expect(nav).toEqual(frac(875n));
  });

  it('deposit 100 USD into 875 USD / 1M supply -> 114285 (aiken: deposit_mints_pro_rata_rounded_down)', () => {
    expect(vtForDeposit(100_000_000n, frac(875n), 1_000_000n)).toBe(114_285n);
  });

  it('redeem 10% of 875 USD -> 87.5 USDCx (aiken: redeem_pays_pro_rata)', () => {
    expect(redeemGross(100_000n, frac(875n), 1_000_000n)).toBe(87_500_000n);
  });

  it('quotes include the fee', () => {
    expect(quoteBuy(100_000_000n, frac(875n), 1_000_000n, 100n)).toEqual({
      vtOut: 114_285n,
      fee: 1_000_000n,
      totalUsdcx: 101_000_000n,
    });
    expect(quoteRedeem(100_000n, frac(875n), 1_000_000n, 100n, 500_000_000n)).toEqual({
      gross: 87_500_000n,
      fee: 875_000n,
      net: 86_625_000n,
    });
  });

  it('refuses a redeem beyond USDCx held', () => {
    expect(() => quoteRedeem(100_000n, frac(875n), 1_000_000n, 100n, 1n)).toThrow();
  });

  it('matches the Aiken buy test vector (BTC sample price, 2 units, 500 USDCx)', () => {
    const nav = navUsd({
      rwaUnits: 2n,
      unitNum: 1n,
      unitDen: 1n,
      priceUsd: pythPrice(6_950_870_030_930n, -8),
      usdcxHeld: 500_000_000n,
    });
    const vt = vtForDeposit(100_000_000n, nav, 1_000_000_000n);
    // 100 / 139517.4006186 * 1e9
    expect(vt).toBe(716_756n);
  });

  it('band: buys at price + conf, redeems at price - conf', () => {
    const b = priceBand(3_125_000n, 31_250n, -5);
    expect(b.mid).toEqual(frac(125n, 4n));
    expect(b.high).toEqual(frac(3_156_250n, 100_000n));
    expect(b.low).toEqual(frac(3_093_750n, 100_000n));
  });

  it('band: refuses a confidence wider than 2%', () => {
    expect(() => priceBand(3_125_000n, 93_750n, -5)).toThrow();
  });
});

describe('rebalance quote (mirrors Aiken rebalance tests)', () => {
  // 10 units + 400k USDCx at the BTC stand-in price, rules 25% / 1% / reserve 10%.
  const mid = pythPrice(6_950_870_030_930n, -8);
  const base = {
    rwaUnits: 10n,
    usdcxHeld: 400_000_000_000n,
    unitNum: 1n,
    unitDen: 1n,
    mid,
    maxTradeBps: 2500n,
    maxSlippageBps: 100n,
    minReserveBps: 1000n,
  };

  it('limits match the contract boundaries', () => {
    expect(quoteRebalance({ ...base, side: 'buy', units: 2n }).limitUsdcx).toBe(140_407_574_624n);
    expect(quoteRebalance({ ...base, side: 'sell', units: 2n }).limitUsdcx).toBe(137_627_226_613n);
  });

  it("prices at mid without spread, rounding in the vault's favour", () => {
    const buy = quoteRebalance({ ...base, side: 'buy', units: 2n });
    expect(buy.usdcx).toBe(139_017_400_618n);
    const sell = quoteRebalance({ ...base, side: 'sell', units: 2n });
    expect(sell.usdcx).toBe(139_017_400_619n);
  });

  it('rejects what the contract rejects', () => {
    expect(() => quoteRebalance({ ...base, side: 'sell', units: 4n })).toThrow('per-trade cap');
    expect(() => quoteRebalance({ ...base, usdcxHeld: 150_000_000_000n, side: 'buy', units: 2n })).toThrow(
      'redeem reserve'
    );
    expect(() => quoteRebalance({ ...base, rwaUnits: 2n, usdcxHeld: 10n ** 12n, side: 'sell', units: 2n })).toThrow(
      'at least 1 RWA'
    );
    expect(() => quoteRebalance({ ...base, side: 'buy', units: 1n, spreadBps: 101n })).toThrow('spread');
  });
});

describe('factory registry and stale-treasury detection', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { assertDeployable, rwaAsset } = require('./vault-templates');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { isStaleInputError } = require('./pilot-vault.service');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { sortedNames } = require('./liquid-vault.codec');

  it('gold preset uses the Pyth XAU/USD feed', () => {
    expect(rwaAsset('gold').feedId).toBe(346);
  });
  it('blocks mainnet before due diligence and fees below the 0.3% floor', () => {
    const gold = rwaAsset('gold');
    const ok = { network: 'preprod', template: 'SINGLE_RWA_V5', feeBps: 30n, assetNames: ['aa'] };
    expect(() => assertDeployable(gold, ok)).not.toThrow();
    expect(() => assertDeployable(gold, { ...ok, network: 'mainnet' })).toThrow('due diligence');
    expect(() => assertDeployable(gold, { ...ok, feeBps: 29n })).toThrow('fee');
    expect(() => assertDeployable(gold, { ...ok, assetNames: [] })).toThrow('1..8');
  });
  it('sorts names bytewise and rejects duplicates', () => {
    expect(sortedNames(['62', '61', '6100'])).toEqual(['61', '6100', '62']);
    expect(() => sortedNames(['61', '61'])).toThrow('duplicate');
  });
  it('recognises a spent treasury input', () => {
    expect(isStaleInputError('koios 400 ... BadInputsUTxO (fromList [...])')).toBe(true);
    expect(isStaleInputError('ValueNotConservedUTxO')).toBe(false);
  });
});

describe('ADA vault (mirrors ada_vault.ak tests)', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ADA_VAULT_MIN_LOVELACE, assertDeployable, defaultMandate, holdsAda, rwaAsset } = require('./vault-templates');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { validateRules } = require('../../ai-governance/trigger-engine');

  // 1 v5 unit = 1 ADA at the same stand-in price: same limits as the v5 tests.
  const ada = 1_000_000n;
  const base = {
    rwaUnits: 10n * ada,
    usdcxHeld: 400_000_000_000n,
    unitNum: 1n,
    unitDen: ada,
    mid: pythPrice(6_950_870_030_930n, -8),
    maxTradeBps: 2500n,
    maxSlippageBps: 100n,
    minReserveBps: 1000n,
    minRwaAfter: ADA_VAULT_MIN_LOVELACE as bigint,
  };

  it('prices lovelace like the contract', () => {
    expect(quoteRebalance({ ...base, side: 'buy', units: 2n * ada }).limitUsdcx).toBe(140_407_574_624n);
    expect(quoteRebalance({ ...base, side: 'sell', units: 2n * ada }).limitUsdcx).toBe(137_627_226_613n);
  });

  it('keeps the 5 ADA treasury floor', () => {
    const big = { ...base, usdcxHeld: 2_000_000_000_000n };
    expect(quoteRebalance({ ...big, side: 'sell', units: 5n * ada }).limitUsdcx).toBe(344_068_066_532n);
    expect(() => quoteRebalance({ ...big, side: 'sell', units: 6n * ada })).toThrow('5000000');
  });

  it('preset, template and datum flag agree', () => {
    const a = rwaAsset('ada');
    expect(a.feedId).toBe(16);
    expect(a.unitDen).toBe(ada);
    expect(holdsAda({ rwaPolicy: '' })).toBe(true);
    expect(holdsAda({ rwaPolicy: 'aa' })).toBe(false);
    const ok = { network: 'mainnet', template: 'ADA_USDCX_V1', feeBps: 100n, assetNames: [''] };
    expect(() => assertDeployable(a, ok)).not.toThrow();
    expect(() => assertDeployable(a, { ...ok, template: 'SINGLE_RWA_V5' })).toThrow('ADA_USDCX_V1');
    expect(() => assertDeployable(a, { ...ok, assetNames: ['01'] })).toThrow('registry');
  });

  it('risk rotation mandate is a valid regime rule on BTC, S&P 500 and gold', () => {
    const m = defaultMandate('risk_rotation', rwaAsset('ada'));
    expect(validateRules(m.rules)).toBeNull();
    expect(m.rules[0].signals.map((s: { feed: string }) => s.feed)).toEqual(['pyth:1', 'pyth:1213', 'pyth:346']);
  });
});
