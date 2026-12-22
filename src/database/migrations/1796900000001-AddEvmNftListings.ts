import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddEvmNftListings1796900000001 implements MigrationInterface {
  name = 'AddEvmNftListings1796900000001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."evm_nft_listings_status_enum" AS ENUM('active', 'sold', 'cancelled')`
    );
    await queryRunner.query(`
      CREATE TABLE "evm_nft_listings" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "vault_id" uuid NOT NULL,
        "proposal_id" uuid,
        "nft_contract" character varying(42) NOT NULL,
        "token_id" character varying NOT NULL,
        "price_wei" numeric(78,0) NOT NULL,
        "seller_gross_wei" numeric(78,0) NOT NULL,
        "adapter" character varying(42) NOT NULL,
        "order_components" jsonb NOT NULL,
        "order_hash" character varying(66) NOT NULL,
        "expires_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        "status" "public"."evm_nft_listings_status_enum" NOT NULL DEFAULT 'active',
        "opensea_posted" boolean NOT NULL DEFAULT false,
        "opensea_error" text,
        "list_tx_hash" character varying(66),
        "close_tx_hash" character varying(66),
        "proceeds_wei" numeric(78,0),
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_evm_nft_listings_id" PRIMARY KEY ("id")
      )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_nft_listings_vault_status" ON "evm_nft_listings" ("vault_id", "status")`
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_evm_nft_listings_nft" ON "evm_nft_listings" ("nft_contract", "token_id")`
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_evm_nft_listings_order_hash" ON "evm_nft_listings" ("order_hash")`
    );
    await queryRunner.query(
      `ALTER TABLE "evm_nft_listings" ADD CONSTRAINT "FK_evm_nft_listings_vault" FOREIGN KEY ("vault_id") REFERENCES "vaults"("id") ON DELETE CASCADE`
    );
    await queryRunner.query(`ALTER TYPE "public"."transactions_type_enum" ADD VALUE IF NOT EXISTS 'evm-list-nft'`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "evm_nft_listings"`);
    await queryRunner.query(`DROP TYPE "public"."evm_nft_listings_status_enum"`);
  }
}
