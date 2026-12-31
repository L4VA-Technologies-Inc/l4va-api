import { MigrationInterface, QueryRunner } from 'typeorm';

/** Cardano vault factory: registry of deployed vault instances (catalyst_pilot_vault). */
export class AddPilotVaultRegistry1796899119249 implements MigrationInterface {
  name = 'AddPilotVaultRegistry1796899119249';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "catalyst_pilot_vault" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "slug" character varying NOT NULL,
        "name" character varying NOT NULL,
        "asset_id" character varying NOT NULL,
        "template" character varying NOT NULL,
        "strategy" character varying NOT NULL DEFAULT 'rotation',
        "script_hash" character varying NOT NULL,
        "script_address" character varying NOT NULL,
        "ref_script" character varying NOT NULL,
        "status" character varying NOT NULL DEFAULT 'active',
        "sort" integer NOT NULL DEFAULT 100,
        "manifest" jsonb,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "UQ_catalyst_pilot_vault_slug" UNIQUE ("slug"),
        CONSTRAINT "UQ_catalyst_pilot_vault_script_hash" UNIQUE ("script_hash"),
        CONSTRAINT "PK_catalyst_pilot_vault" PRIMARY KEY ("id")
      )`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "catalyst_pilot_vault"`);
  }
}
