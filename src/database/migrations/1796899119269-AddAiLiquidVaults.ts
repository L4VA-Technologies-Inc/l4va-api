import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * AI vaults (Catalyst pilot) as regular vaults (catalyst-pilot/18-ai-vaults-as-regular-vaults.md):
 * - vault status `live`: trades continuously; the regular phase / distribution / expansion crons
 *   select vaults by other statuses, so they never pick these up;
 * - proposal types shown for AI vaults (stored in catalyst_pilot_proposal until phase 2);
 * - catalyst_pilot_vault.vault_id: the vaults row that is the vault's public identity.
 * `vault_archetype` is a varchar column: 'ai_liquid' needs no schema change.
 */
export class AddAiLiquidVaults1796899119269 implements MigrationInterface {
  name = 'AddAiLiquidVaults1796899119269';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."vaults_vault_status_enum" ADD VALUE IF NOT EXISTS 'live'`);
    for (const t of ['ai_rebalance', 'mandate_change', 'pause', 'unpause', 'set_fee']) {
      await queryRunner.query(`ALTER TYPE "public"."proposal_proposal_type_enum" ADD VALUE IF NOT EXISTS '${t}'`);
    }
    await queryRunner.query(`ALTER TABLE "catalyst_pilot_vault" ADD COLUMN IF NOT EXISTS "vault_id" uuid`);
    await queryRunner.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'UQ_catalyst_pilot_vault_vault_id') THEN
          ALTER TABLE "catalyst_pilot_vault" ADD CONSTRAINT "UQ_catalyst_pilot_vault_vault_id" UNIQUE ("vault_id");
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_catalyst_pilot_vault_vault_id') THEN
          ALTER TABLE "catalyst_pilot_vault" ADD CONSTRAINT "FK_catalyst_pilot_vault_vault_id"
            FOREIGN KEY ("vault_id") REFERENCES "vaults"("id") ON DELETE SET NULL;
        END IF;
      END $$`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "catalyst_pilot_vault" DROP CONSTRAINT IF EXISTS "FK_catalyst_pilot_vault_vault_id"`
    );
    await queryRunner.query(
      `ALTER TABLE "catalyst_pilot_vault" DROP CONSTRAINT IF EXISTS "UQ_catalyst_pilot_vault_vault_id"`
    );
    await queryRunner.query(`ALTER TABLE "catalyst_pilot_vault" DROP COLUMN IF EXISTS "vault_id"`);
    // Postgres cannot drop enum values: 'live' and the proposal types stay (unused).
  }
}
