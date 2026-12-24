import { MigrationInterface, QueryRunner } from 'typeorm';

/** Old name -> new name of everything that carries the table name. */
const CONSTRAINTS: [table: string, from: string, to: string][] = [
  ['ai_vault', 'PK_catalyst_pilot_vault', 'PK_ai_vault'],
  ['ai_vault', 'UQ_catalyst_pilot_vault_slug', 'UQ_ai_vault_slug'],
  ['ai_vault', 'UQ_catalyst_pilot_vault_script_hash', 'UQ_ai_vault_script_hash'],
  ['ai_vault', 'UQ_catalyst_pilot_vault_vault_id', 'UQ_ai_vault_vault_id'],
  ['ai_vault', 'FK_catalyst_pilot_vault_vault_id', 'FK_ai_vault_vault_id'],
  ['ai_vault_deploy', 'PK_catalyst_pilot_vault_deploy', 'PK_ai_vault_deploy'],
];

/**
 * AI vaults outlive the Catalyst pilot, so their tables get neutral names, and the tables replaced by
 * ai_mandate (catalyst_pilot_strategy) and by proposal + ai_proposal + vote are dropped.
 */
export class RenameAiVaultTables1798034856344 implements MigrationInterface {
  name = 'RenameAiVaultTables1798034856344';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "catalyst_pilot_vault" RENAME TO "ai_vault"`);
    await queryRunner.query(`ALTER TABLE "catalyst_pilot_vault_deploy" RENAME TO "ai_vault_deploy"`);
    for (const [table, from, to] of CONSTRAINTS) {
      await queryRunner.query(`ALTER TABLE "${table}" RENAME CONSTRAINT "${from}" TO "${to}"`);
    }
    await queryRunner.query(
      `ALTER INDEX "UQ_catalyst_pilot_vault_deploy_running" RENAME TO "UQ_ai_vault_deploy_running"`
    );
    await queryRunner.query(`DROP TABLE "catalyst_pilot_vote"`);
    await queryRunner.query(`DROP TABLE "catalyst_pilot_proposal"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "catalyst_pilot_strategy"`);
  }

  /** Rebuilds the old tables and fills them from the shared ones. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "catalyst_pilot_strategy" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "vault_script_hash" character varying NOT NULL,
        "objectives" text NOT NULL,
        "limits" jsonb NOT NULL,
        "permitted_actions" jsonb NOT NULL,
        "voting_hours" integer NOT NULL DEFAULT 24,
        "quorum_pct" numeric NOT NULL DEFAULT 10,
        "updated_at" TIMESTAMP NOT NULL DEFAULT now(),
        CONSTRAINT "PK_catalyst_pilot_strategy" PRIMARY KEY ("id")
      )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_catalyst_pilot_strategy_vault" ON "catalyst_pilot_strategy" ("vault_script_hash")`
    );
    await queryRunner.query(`
      CREATE TABLE "catalyst_pilot_proposal" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "vault_script_hash" character varying NOT NULL,
        "action" jsonb NOT NULL,
        "rationale" text NOT NULL,
        "inputs" jsonb NOT NULL,
        "source" character varying NOT NULL DEFAULT 'ai',
        "status" character varying NOT NULL DEFAULT 'active',
        "voting_ends_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        "supply_at_open" numeric NOT NULL,
        "yes_weight" numeric NOT NULL DEFAULT 0,
        "no_weight" numeric NOT NULL DEFAULT 0,
        "execution_tx" character varying,
        "error" text,
        "created_at" TIMESTAMP NOT NULL DEFAULT now(),
        "own_vt_at_open" numeric NOT NULL DEFAULT 0,
        "mandate_version" integer,
        "decision_id" uuid,
        "trigger" jsonb,
        "executed_at" TIMESTAMP WITH TIME ZONE,
        "execution_valid_to" TIMESTAMP WITH TIME ZONE,
        "execution_attempts" integer NOT NULL DEFAULT 0,
        "holder_snapshot" jsonb,
        "mode" character varying NOT NULL DEFAULT 'vote',
        CONSTRAINT "PK_catalyst_pilot_proposal" PRIMARY KEY ("id")
      )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_catalyst_pilot_proposal_vault" ON "catalyst_pilot_proposal" ("vault_script_hash")`
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_catalyst_pilot_proposal_status" ON "catalyst_pilot_proposal" ("status")`
    );
    await queryRunner.query(`
      CREATE TABLE "catalyst_pilot_vote" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "proposal_id" uuid NOT NULL,
        "stake_address" character varying NOT NULL,
        "user_id" character varying NOT NULL,
        "support" boolean NOT NULL,
        "weight" numeric NOT NULL,
        "created_at" TIMESTAMP NOT NULL DEFAULT now(),
        CONSTRAINT "PK_catalyst_pilot_vote" PRIMARY KEY ("id"),
        CONSTRAINT "FK_catalyst_pilot_vote_proposal" FOREIGN KEY ("proposal_id")
          REFERENCES "catalyst_pilot_proposal"("id") ON DELETE CASCADE
      )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_catalyst_pilot_vote_unique" ON "catalyst_pilot_vote" ("proposal_id", "stake_address")`
    );
    await queryRunner.query(`
      INSERT INTO "catalyst_pilot_proposal" ("id", "vault_script_hash", "action", "rationale", "inputs", "source", "status",
        "voting_ends_at", "supply_at_open", "yes_weight", "no_weight", "execution_tx", "error", "created_at",
        "own_vt_at_open", "mandate_version", "decision_id", "trigger", "executed_at", "execution_valid_to",
        "execution_attempts", "holder_snapshot", "mode")
      SELECT p."id", a."vault_script_hash", a."action", p."description", a."inputs", a."source", a."status", p."end_date",
        a."supply_at_open", a."yes_weight", a."no_weight", a."execution_tx", a."error", p."created_at",
        a."own_vt_at_open", a."mandate_version", a."decision_id", a."trigger", p."execution_date", a."execution_valid_to",
        a."execution_attempts", s."address_balances", a."mode"
      FROM "ai_proposal" a
      JOIN "proposal" p ON p."id" = a."proposal_id"
      JOIN "snapshot" s ON s."id" = p."snapshot_id"`);
    await queryRunner.query(`
      INSERT INTO "catalyst_pilot_vote" ("id", "proposal_id", "stake_address", "user_id", "support", "weight", "created_at")
      SELECT v."id", v."proposal_id", v."voter_address", v."voter_id"::text, v."vote" = 'yes', v."vote_weight"::numeric,
        v."timestamp"
      FROM "vote" v JOIN "ai_proposal" a ON a."proposal_id" = v."proposal_id"`);

    await queryRunner.query(
      `ALTER INDEX "UQ_ai_vault_deploy_running" RENAME TO "UQ_catalyst_pilot_vault_deploy_running"`
    );
    for (const [table, from, to] of CONSTRAINTS) {
      await queryRunner.query(`ALTER TABLE "${table}" RENAME CONSTRAINT "${to}" TO "${from}"`);
    }
    await queryRunner.query(`ALTER TABLE "ai_vault_deploy" RENAME TO "catalyst_pilot_vault_deploy"`);
    await queryRunner.query(`ALTER TABLE "ai_vault" RENAME TO "catalyst_pilot_vault"`);
  }
}
