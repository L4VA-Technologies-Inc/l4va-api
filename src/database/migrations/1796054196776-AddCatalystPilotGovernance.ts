import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddCatalystPilotGovernance1796054196776 implements MigrationInterface {
  name = 'AddCatalystPilotGovernance1796054196776';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "catalyst_pilot_strategy" (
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
      `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_catalyst_pilot_strategy_vault" ON "catalyst_pilot_strategy" ("vault_script_hash")`
    );
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "catalyst_pilot_proposal" (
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
        CONSTRAINT "PK_catalyst_pilot_proposal" PRIMARY KEY ("id")
      )`);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_catalyst_pilot_proposal_vault" ON "catalyst_pilot_proposal" ("vault_script_hash")`
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_catalyst_pilot_proposal_status" ON "catalyst_pilot_proposal" ("status")`
    );
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "catalyst_pilot_vote" (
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
      `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_catalyst_pilot_vote_unique" ON "catalyst_pilot_vote" ("proposal_id", "stake_address")`
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "catalyst_pilot_vote"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "catalyst_pilot_proposal"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "catalyst_pilot_strategy"`);
  }
}
