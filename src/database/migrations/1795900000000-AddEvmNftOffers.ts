import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Robinhood NFT marketplace: buyer offers (signed Seaport orders) on vault NFTs, and the NFT an
 * NFT-buy position holds (`SeaportNftAdapter` receipts are fungible, so the API keeps the map).
 */
export class AddEvmNftOffers1795900000000 implements MigrationInterface {
  name = 'AddEvmNftOffers1795900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        CREATE TYPE "evm_nft_offers_status_enum" AS ENUM ('active', 'cancelled', 'expired', 'invalid', 'filled');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "evm_nft_offers" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "vault_id" uuid NOT NULL,
        "nft_contract" varchar(42) NOT NULL,
        "token_id" varchar NOT NULL,
        "buyer" varchar(42) NOT NULL,
        "buyer_user_id" uuid,
        "price_wei" numeric(78,0) NOT NULL,
        "seller_gross_wei" numeric(78,0) NOT NULL,
        "payment_asset" varchar(42) NOT NULL,
        "seaport_order" jsonb NOT NULL,
        "order_hash" varchar(66) NOT NULL,
        "source" varchar NOT NULL DEFAULT 'app',
        "expires_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        "status" "evm_nft_offers_status_enum" NOT NULL DEFAULT 'active',
        "invalid_reason" varchar,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_evm_nft_offers" PRIMARY KEY ("id"),
        CONSTRAINT "FK_evm_nft_offers_vault" FOREIGN KEY ("vault_id") REFERENCES "vaults"("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_evm_nft_offers_vault_status" ON "evm_nft_offers" ("vault_id", "status")`
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_evm_nft_offers_nft" ON "evm_nft_offers" ("nft_contract", "token_id")`
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_evm_nft_offers_order_hash" ON "evm_nft_offers" ("order_hash")`
    );
    await queryRunner.query(`ALTER TABLE "evm_external_positions" ADD COLUMN IF NOT EXISTS "nft_contract" varchar(42)`);
    await queryRunner.query(`ALTER TABLE "evm_external_positions" ADD COLUMN IF NOT EXISTS "nft_token_id" varchar`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "evm_external_positions" DROP COLUMN IF EXISTS "nft_token_id"`);
    await queryRunner.query(`ALTER TABLE "evm_external_positions" DROP COLUMN IF EXISTS "nft_contract"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "evm_nft_offers"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "evm_nft_offers_status_enum"`);
  }
}
