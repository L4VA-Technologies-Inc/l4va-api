import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddVaultExpansionSchedules1796300000000 implements MigrationInterface {
  name = 'AddVaultExpansionSchedules1796300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."proposal_proposal_type_enum" ADD VALUE IF NOT EXISTS 'stop_recurring_expansion'`
    );
    await queryRunner.query(
      `CREATE TYPE "public"."vault_expansion_schedules_status_enum" AS ENUM('active', 'paused', 'finished', 'cancelled')`
    );
    await queryRunner.query(`
      CREATE TABLE "vault_expansion_schedules" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "vault_id" uuid NOT NULL,
        "proposal_id" uuid NOT NULL,
        "status" "public"."vault_expansion_schedules_status_enum" NOT NULL DEFAULT 'active',
        "interval_hours" integer NOT NULL,
        "max_rounds" integer,
        "rounds_opened" integer NOT NULL DEFAULT 0,
        "next_run_at" TIMESTAMP WITH TIME ZONE,
        "last_cycle_id" character varying(78),
        "last_error" text,
        "stopped_by_proposal_id" uuid,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_vault_expansion_schedules" PRIMARY KEY ("id"),
        CONSTRAINT "FK_vault_expansion_schedules_vault" FOREIGN KEY ("vault_id") REFERENCES "vaults"("id") ON DELETE CASCADE
      )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_vault_expansion_schedules_vault_active" ON "vault_expansion_schedules" ("vault_id") WHERE "status" IN ('active', 'paused')`
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "vault_expansion_schedules"`);
    await queryRunner.query(`DROP TYPE "public"."vault_expansion_schedules_status_enum"`);
    // Postgres cannot drop enum values; 'stop_recurring_expansion' stays defined but unused.
  }
}
