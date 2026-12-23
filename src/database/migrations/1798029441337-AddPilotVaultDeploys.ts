import { MigrationInterface, QueryRunner } from 'typeorm';

/** AI vaults created from the admin form: request, progress and result (catalyst_pilot_vault_deploy). */
export class AddPilotVaultDeploys1798029441337 implements MigrationInterface {
  name = 'AddPilotVaultDeploys1798029441337';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "catalyst_pilot_vault_deploy" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "input" jsonb NOT NULL,
        "manifest" jsonb NOT NULL,
        "status" character varying NOT NULL DEFAULT 'running',
        "error" text,
        "slug" character varying,
        "created_by" character varying NOT NULL,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_catalyst_pilot_vault_deploy" PRIMARY KEY ("id")
      )`);
    // One deploy at a time: they all spend from the same admin wallet.
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_catalyst_pilot_vault_deploy_running" ON "catalyst_pilot_vault_deploy" ("status") WHERE "status" = 'running'`
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "catalyst_pilot_vault_deploy"`);
  }
}
