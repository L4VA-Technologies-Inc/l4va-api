import { describe, expect, it } from '@jest/globals';

import { DistributionCalculationService } from '../distribution-calculation.service';

import { AcquireOnlyExtractionBuilder } from './acquire-only-extraction.builder';
import { AcquirerExtractionBuilder } from './acquirer-extraction.builder';

const HASH = 'ab'.repeat(28);
const ADDRESS = 'addr_test1_user';
const config = { get: (key: string) => (key === 'CARDANO_NETWORK' ? 'preprod' : '0') } as any;

/**
 * transaction.amount is lovelace, and the multiplier is VT base units per lovelace. When a builder scaled the
 * amount by 1e6 again, the mint quantity passed the int64 limit and the tx build failed with PosOverflow.
 */
describe('acquirer extraction units', () => {
  const calc = new DistributionCalculationService();
  const amounts = [100_000_000, 50_500_000]; // 100 ADA and 50.5 ADA
  const totalLovelace = 150_500_000;
  const vtSupply = 1_000_000 * 10 ** 8;

  const lp = calc.calculateLpTokens({
    vtSupply,
    totalAcquiredAda: totalLovelace / 1_000_000,
    totalContributedValueAda: 300,
    assetsOfferedPercent: 0.5,
    lpPercent: 0.1,
  });
  const claims = amounts.map((amount, i) => {
    const { vtReceived, multiplier } = calc.calculateAcquirerTokens({
      lovelaceSent: amount,
      totalAcquiredLovelace: totalLovelace,
      lpAdaAmount: lp.lpAdaAmount,
      lpVtAmount: lp.lpVtAmount,
      vtPrice: lp.vtPrice,
      vtSupply,
      ASSETS_OFFERED_PERCENT: 0.5,
    });
    return {
      id: `claim-${i}`,
      amount: String(vtReceived),
      multiplier,
      user: { address: ADDRESS },
      transaction: { tx_hash: `${i}${'0'.repeat(63)}`, amount },
    };
  }) as any[];
  const vault = {
    script_hash: HASH,
    dispatch_parametized_hash: HASH,
    asset_vault_name: 'aa',
    last_update_tx_hash: '0'.repeat(64),
    stake_registered: true,
    ada_pair_multiplier: lp.adaPairMultiplier,
  } as any;

  const check = (input: any): void => {
    const minted = input.mint[0].quantity;
    const userOutputs = input.outputs.filter((o: any) => o.address === ADDRESS);
    expect(userOutputs.map((o: any) => String(o.assets[0].quantity))).toEqual(claims.map(c => c.amount));
    const sentOut = input.outputs.reduce((sum: number, o: any) => sum + Number(o.assets?.[0]?.quantity ?? 0), 0);
    expect(minted).toBe(sentOut);
    expect(minted).toBeGreaterThan(0);
    expect(minted).toBeLessThanOrEqual(vtSupply);
    const ada = input.outputs.find((o: any) => o.lovelace !== undefined);
    expect(ada.lovelace).toBe(totalLovelace);
  };

  it('prices the pool from ADA', () => {
    expect(lp.fdv).toBe(301);
    expect(lp.adaPairMultiplier).toBeGreaterThan(0);
  });

  it('mints exactly the claim amounts and sends the acquired lovelace to dispatch', async () => {
    const builder = new AcquirerExtractionBuilder(config);
    check(
      await builder.buildExtractionInput(vault, claims, [], {
        adminAddress: 'admin',
        adminHash: HASH,
        unparametizedDispatchHash: HASH,
      })
    );
  });

  it('gives the same result for old rows stored in ADA', async () => {
    const oldClaims = claims.map(c => ({
      ...c,
      transaction: { ...c.transaction, amount: c.transaction.amount / 1e6 },
    }));
    const builder = new AcquirerExtractionBuilder(config);
    check(
      await builder.buildExtractionInput(vault, oldClaims, [], {
        adminAddress: 'admin',
        adminHash: HASH,
        unparametizedDispatchHash: HASH,
      })
    );
  });

  it('does the same for acquire-only vaults', async () => {
    const builder = new AcquireOnlyExtractionBuilder(config);
    check(
      await builder.buildAcquireOnlyExtractionInput(vault, claims, [], {
        adminAddress: 'admin',
        adminHash: HASH,
        unparametizedDispatchHash: HASH,
        treasuryAddress: 'treasury',
        lpPercent: 0,
      })
    );
  });
});
