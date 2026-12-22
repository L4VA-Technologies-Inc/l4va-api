import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Asset floor_price / dex_price are now stored in the chain's native unit:
 * ADA for Cardano, ETH for Robinhood (EVM, 0x contract addresses).
 *
 * Existing EVM rows hold ADA values (often testnet mocks). There is no historical ADA/ETH rate
 * available in SQL, so they are cleared and repopulated in ETH by the next price refresh
 * (updateAssetPrices / vault valuation fall back to live pricing while the column is NULL).
 */
export class EvmAssetPricesNativeEth1796900000000 implements MigrationInterface {
  name = 'EvmAssetPricesNativeEth1796900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "assets" SET "floor_price" = NULL, "dex_price" = NULL
       WHERE "policy_id" LIKE '0x%' AND "type" IN ('nft', 'ft')`
    );
  }

  public async down(): Promise<void> {
    // Irreversible: the previous ADA values are not recoverable.
  }
}
