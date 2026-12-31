import { describe, expect, it } from '@jest/globals';

import { fromCborHex, toCborHex } from '../vault/liquid-vault.codec';

import {
  BasketState,
  assetUnit,
  decodeBasketState,
  encodeBasketMintAction,
  encodeBasketState,
  encodeRebalanceAction,
  encodeTradeAction,
  encodeTreasuryAction,
} from './basket.codec';

// Produced by vault-contract/pilot/validators/basket_golden.test.ak (cbor.serialise).
const GOLDEN_STATE =
  'D8799FD8799F9FD8799F581C8D9CD65C4555E4224ED276AF47BE7785AE8056B4436AAC4EF69EF6694466474C4419015A1927101A0004BEFBD87A80FFD8799F404010011A000F4240D87980FFFF581C1F3AEC8BFE7EA4FE14C5F121E2A92E301AFE414147860D557CAC7E3445555344437807581CC935C937D0DEDA8975142C7B77AEEF8F8CD48791E89A8CA7A0EDC154455442534B54581C11111111111111111111111111111111111111111111111111111111581C22222222222222222222222222222222222222222222222222222222581C33333333333333333333333333333333333333333333333333333333FF581CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA581CDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD1A3B9ACA001864D8799FD8799F581CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBFFD8799FD8799FD8799F581CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCFFFFFFFF0019D6D81A000493E0D8799F1909C418641A05265C001903E8FF9F191770191B58FF00FF';

// Same state in the first V6 datum (no approver, no USDC feed): the preprod vault of 2026-12-21.
const GOLDEN_STATE_FIRST =
  'D8799FD8799F9FD8799F581C8D9CD65C4555E4224ED276AF47BE7785AE8056B4436AAC4EF69EF6694466474C4419015A1927101A0004BEFBD87A80FFD8799F404010011A000F4240D87980FFFF581C1F3AEC8BFE7EA4FE14C5F121E2A92E301AFE414147860D557CAC7E34455553444378581CC935C937D0DEDA8975142C7B77AEEF8F8CD48791E89A8CA7A0EDC154455442534B54581C11111111111111111111111111111111111111111111111111111111581C22222222222222222222222222222222222222222222222222222222581C33333333333333333333333333333333333333333333333333333333FF581CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1A3B9ACA001864D8799FD8799F581CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBFFD8799FD8799FD8799F581CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCFFFFFFFF0019D6D81A000493E0D8799F1909C418641A05265C001903E8FF9F191770191B58FF00FF';

const golden: BasketState = {
  config: {
    assets: [
      {
        policy: '8d9cd65c4555e4224ed276af47be7785ae8056b4436aac4ef69ef669',
        name: Buffer.from('fGLD').toString('hex'),
        feed: 346n,
        unitNum: 10_000n,
        unitDen: 311_035n,
        rejectClosedMarket: true,
      },
      { policy: '', name: '', feed: 16n, unitNum: 1n, unitDen: 1_000_000n, rejectClosedMarket: false },
    ],
    usdcxPolicy: '1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e34',
    usdcxName: '5553444378',
    usdcxFeed: 7n,
    pythId: 'c935c937d0deda8975142c7b77aeef8f8cd48791e89a8ca7a0edc154',
    vtName: Buffer.from('TBSKT').toString('hex'),
    trade: '11'.repeat(28),
    rebalance: '22'.repeat(28),
    adminLogic: '33'.repeat(28),
  },
  admin: 'aa'.repeat(28),
  approver: 'dd'.repeat(28),
  vtSupply: 1_000_000_000n,
  feeBps: 100n,
  feeAddress: { payment: { type: 'key', hash: 'bb'.repeat(28) }, stake: { type: 'key', hash: 'cc'.repeat(28) } },
  pausedUntil: 0n,
  maxAgeMs: 55_000n,
  maxValidityMs: 300_000n,
  rebalance: { maxTradeBps: 2500n, maxSlippageBps: 100n, minGapMs: 86_400_000n, minReserveBps: 1000n },
  maxWeights: [6000n, 7000n],
  lastRebalanceMs: 0n,
};

const goldenFirst: BasketState = { ...golden, config: { ...golden.config } };
delete goldenFirst.approver;
delete goldenFirst.config.usdcxFeed;

describe('basket vault codec (golden vectors from Aiken)', () => {
  it('decodes the golden BasketState', () => {
    expect(decodeBasketState(fromCborHex(GOLDEN_STATE))).toEqual(golden);
  });

  it('still reads and writes the first V6 datum', () => {
    expect(decodeBasketState(fromCborHex(GOLDEN_STATE_FIRST))).toEqual(goldenFirst);
    expect(fromCborHex(toCborHex(encodeBasketState(goldenFirst)))).toEqual(fromCborHex(GOLDEN_STATE_FIRST));
  });

  it('encodes to the same Plutus data as Aiken', () => {
    expect(fromCborHex(toCborHex(encodeBasketState(golden)))).toEqual(fromCborHex(GOLDEN_STATE));
  });

  it('encodes redeemers like Aiken', () => {
    const same = (pd: ReturnType<typeof encodeTradeAction>, hex: string): void =>
      expect(fromCborHex(toCborHex(pd))).toEqual(fromCborHex(hex));
    same(encodeBasketMintAction({ type: 'Init', initialVt: 1_000_000_000n }), 'D8799F1A3B9ACA00FF');
    same(encodeBasketMintAction({ type: 'Trade' }), 'D87A80');
    same(encodeTreasuryAction('UseTrade'), 'D87980');
    same(encodeTreasuryAction('UseRebalance'), 'D87A80');
    same(encodeTreasuryAction('UseAdmin'), 'D87B80');
    same(encodeTradeAction('Buy'), 'D87980');
    same(encodeTradeAction('Redeem'), 'D87A80');
    same(encodeTradeAction('RedeemInKind'), 'D87B80');
    same(encodeRebalanceAction(1), 'D8799F01FF');
  });

  it('names ADA lovelace', () => {
    expect(assetUnit(golden.config.assets[1])).toBe('lovelace');
    expect(assetUnit(golden.config.assets[0])).toBe(`${golden.config.assets[0].policy}66474c44`);
  });
});
