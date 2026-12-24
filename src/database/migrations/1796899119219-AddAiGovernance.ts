import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Vault-agnostic AI governance: versioned mandates, decision log, price samples.
 * Moves the Catalyst pilot strategy (catalyst_pilot_strategy) into ai_mandate as
 * version 1; the old table is left in place, unused.
 */
export class AddAiGovernance1796899119219 implements MigrationInterface {
  name = 'AddAiGovernance1796899119219';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "ai_mandate" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "vault_kind" character varying NOT NULL,
        "vault_ref" character varying NOT NULL,
        "version" integer NOT NULL,
        "objectives" text NOT NULL,
        "rules" jsonb NOT NULL DEFAULT '[]',
        "limits" jsonb NOT NULL,
        "permitted_actions" jsonb NOT NULL,
        "voting_hours" integer NOT NULL DEFAULT 24,
        "quorum_pct" numeric NOT NULL DEFAULT 10,
        "ai_enabled" boolean NOT NULL DEFAULT false,
        "created_by" character varying,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_ai_mandate" PRIMARY KEY ("id")
      )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_ai_mandate_version" ON "ai_mandate" ("vault_kind", "vault_ref", "version")`
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "ai_decision_log" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "vault_kind" character varying NOT NULL,
        "vault_ref" character varying NOT NULL,
        "mandate_version" integer NOT NULL,
        "source" character varying NOT NULL,
        "triggers" jsonb,
        "snapshot" jsonb,
        "model_output" jsonb,
        "outcome" character varying NOT NULL,
        "reason" text NOT NULL,
        "rule_id" character varying,
        "proposal_id" character varying,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_ai_decision_log" PRIMARY KEY ("id")
      )`);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_ai_decision_log_vault" ON "ai_decision_log" ("vault_kind", "vault_ref", "created_at")`
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "ai_market_price" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "feed" character varying NOT NULL,
        "price" numeric NOT NULL,
        "confidence" numeric,
        "market_session" character varying,
        "sampled_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        CONSTRAINT "PK_ai_market_price" PRIMARY KEY ("id")
      )`);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_ai_market_price_feed" ON "ai_market_price" ("feed", "sampled_at")`
    );

    // Pilot proposals: quorum base excludes our wallets; link to mandate version and AI decision.
    await queryRunner.query(`
      ALTER TABLE "catalyst_pilot_proposal"
        ADD COLUMN IF NOT EXISTS "own_vt_at_open" numeric NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "mandate_version" integer,
        ADD COLUMN IF NOT EXISTS "decision_id" uuid,
        ADD COLUMN IF NOT EXISTS "trigger" jsonb,
        ADD COLUMN IF NOT EXISTS "executed_at" TIMESTAMP WITH TIME ZONE`);

    // Old pilot strategy -> mandate version 1 (fee limits kept; rules start empty; AI off).
    const hasOld = await queryRunner.hasTable('catalyst_pilot_strategy');
    if (hasOld) {
      await queryRunner.query(`
        INSERT INTO "ai_mandate"
          ("vault_kind", "vault_ref", "version", "objectives", "rules", "limits", "permitted_actions",
           "voting_hours", "quorum_pct", "ai_enabled", "created_by", "created_at")
        SELECT 'catalyst-pilot', s."vault_script_hash", 1, s."objectives", '[]'::jsonb,
               jsonb_build_object(
                 'minFeeBps', COALESCE((s."limits"->>'minFeeBps')::int, 10),
                 'maxFeeBps', COALESCE((s."limits"->>'maxFeeBps')::int, 500),
                 'minStablePct', COALESCE((s."limits"->>'minUsdcxReservePct')::numeric, 10)
               ),
               s."permitted_actions", s."voting_hours", s."quorum_pct", false, 'migration', s."updated_at"
        FROM "catalyst_pilot_strategy" s
        WHERE NOT EXISTS (
          SELECT 1 FROM "ai_mandate" m
          WHERE m."vault_kind" = 'catalyst-pilot' AND m."vault_ref" = s."vault_script_hash"
        )`);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "catalyst_pilot_proposal"
        DROP COLUMN IF EXISTS "executed_at",
        DROP COLUMN IF EXISTS "trigger",
        DROP COLUMN IF EXISTS "decision_id",
        DROP COLUMN IF EXISTS "mandate_version",
        DROP COLUMN IF EXISTS "own_vt_at_open"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "ai_market_price"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "ai_decision_log"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "ai_mandate"`);
  }
}
