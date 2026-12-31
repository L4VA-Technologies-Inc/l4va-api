import { MigrationInterface, QueryRunner } from 'typeorm';

const AI_TYPES = `('ai_rebalance', 'mandate_change', 'pause', 'unpause', 'set_fee')`;

/**
 * AI vault proposals and votes move into the shared proposal / vote / snapshot tables (same ids);
 * ai_proposal keeps only what the AI engine adds. The next migration drops the old
 * catalyst_pilot_proposal and catalyst_pilot_vote.
 *
 * Enum values are compared and cast as text on purpose: they are added by an earlier migration
 * that may run in this same transaction, where Postgres refuses them as literals.
 */
export class AiProposalsInSharedTables1798034659359 implements MigrationInterface {
  name = 'AiProposalsInSharedTables1798034659359';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "proposal" ALTER COLUMN "creator_id" DROP NOT NULL`);
    await queryRunner.query(`
      ALTER TABLE "proposal" ADD CONSTRAINT "CHK_proposal_creator"
        CHECK ("creator_id" IS NOT NULL OR "proposal_type"::text IN ${AI_TYPES})`);

    await queryRunner.query(`
      CREATE TABLE "ai_proposal" (
        "proposal_id" uuid NOT NULL,
        "vault_script_hash" character varying NOT NULL,
        "status" character varying NOT NULL DEFAULT 'active',
        "mode" character varying NOT NULL DEFAULT 'vote',
        "source" character varying NOT NULL DEFAULT 'ai',
        "action" jsonb NOT NULL,
        "inputs" jsonb NOT NULL,
        "trigger" jsonb,
        "decision_id" uuid,
        "mandate_version" integer,
        "supply_at_open" numeric NOT NULL,
        "own_vt_at_open" numeric NOT NULL DEFAULT 0,
        "yes_weight" numeric NOT NULL DEFAULT 0,
        "no_weight" numeric NOT NULL DEFAULT 0,
        "execution_tx" character varying,
        "execution_valid_to" TIMESTAMP WITH TIME ZONE,
        "execution_attempts" integer NOT NULL DEFAULT 0,
        "error" text,
        CONSTRAINT "PK_ai_proposal" PRIMARY KEY ("proposal_id"),
        CONSTRAINT "FK_ai_proposal_proposal" FOREIGN KEY ("proposal_id") REFERENCES "proposal"("id") ON DELETE CASCADE
      )`);
    await queryRunner.query(`CREATE INDEX "IDX_ai_proposal_vault_script_hash" ON "ai_proposal" ("vault_script_hash")`);
    await queryRunner.query(`CREATE INDEX "IDX_ai_proposal_status" ON "ai_proposal" ("status")`);

    // Proposals of vaults that have no vaults row (removed test vaults) stay in the old table only.
    // The snapshot takes the proposal's id: one each, and it makes the copy a plain join.
    await queryRunner.query(`
      INSERT INTO "snapshot" ("id", "vault_id", "asset_id", "address_balances", "created_at")
      SELECT p."id", v."vault_id", p."vault_script_hash", COALESCE(p."holder_snapshot", '{}'::jsonb), p."created_at"
      FROM "catalyst_pilot_proposal" p
      JOIN "catalyst_pilot_vault" v ON v."script_hash" = p."vault_script_hash" AND v."vault_id" IS NOT NULL`);
    await queryRunner.query(`
      INSERT INTO "proposal" ("id", "vault_id", "snapshot_id", "creator_id", "title", "description", "proposal_type",
                              "status", "start_date", "end_date", "execution_date", "created_at")
      SELECT p."id", s."vault_id", s."id", NULL,
             CASE p."action"->>'type'
               WHEN 'rebalance' THEN CASE p."action"->>'side' WHEN 'buy' THEN 'Buy ' ELSE 'Sell ' END
                 || COALESCE(p."action"->>'assetKey', 'vault asset')
               WHEN 'mandate' THEN 'Change the AI mandate'
               WHEN 'pause' THEN 'Pause buying, redeeming and trading'
               WHEN 'unpause' THEN 'Resume buying and redeeming'
               ELSE 'Set the fee to ' || to_char((p."action"->>'feeBps')::numeric / 100, 'FM990.00') || '%'
             END,
             p."rationale",
             (CASE p."action"->>'type'
               WHEN 'rebalance' THEN 'ai_rebalance' WHEN 'mandate' THEN 'mandate_change'
               ELSE p."action"->>'type' END)::text::"proposal_proposal_type_enum",
             (CASE p."status"
               WHEN 'submitted' THEN 'passed' WHEN 'failed' THEN 'rejected' WHEN 'expired' THEN 'rejected'
               ELSE p."status" END)::text::"proposal_status_enum",
             p."created_at", p."voting_ends_at", p."executed_at", p."created_at"
      FROM "catalyst_pilot_proposal" p JOIN "snapshot" s ON s."id" = p."id"`);
    await queryRunner.query(`
      INSERT INTO "ai_proposal" ("proposal_id", "vault_script_hash", "status", "mode", "source", "action", "inputs",
                                 "trigger", "decision_id", "mandate_version", "supply_at_open", "own_vt_at_open",
                                 "yes_weight", "no_weight", "execution_tx", "execution_valid_to", "execution_attempts",
                                 "error")
      SELECT p."id", p."vault_script_hash", p."status", p."mode", p."source", p."action", p."inputs", p."trigger",
             p."decision_id", p."mandate_version", p."supply_at_open", p."own_vt_at_open", p."yes_weight",
             p."no_weight", p."execution_tx", p."execution_valid_to", p."execution_attempts", p."error"
      FROM "catalyst_pilot_proposal" p JOIN "snapshot" s ON s."id" = p."id"`);
    await queryRunner.query(`
      INSERT INTO "vote" ("id", "proposal_id", "snapshot_id", "voter_id", "voter_address", "vote_weight", "vote", "timestamp")
      SELECT o."id", o."proposal_id", o."proposal_id", u."id", o."stake_address", o."weight"::text,
             (CASE WHEN o."support" THEN 'yes' ELSE 'no' END)::"vote_vote_enum", o."created_at"
      FROM "catalyst_pilot_vote" o
      JOIN "ai_proposal" a ON a."proposal_id" = o."proposal_id"
      JOIN "users" u ON u."id"::text = o."user_id"`);
  }

  /** Back to the old tables as they were at `up`: AI proposals opened after it are dropped. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DELETE FROM "snapshot" WHERE "id" IN (
        SELECT p."snapshot_id" FROM "proposal" p JOIN "ai_proposal" a ON a."proposal_id" = p."id")`);
    await queryRunner.query(`DROP TABLE "ai_proposal"`);
    await queryRunner.query(`ALTER TABLE "proposal" DROP CONSTRAINT "CHK_proposal_creator"`);
    await queryRunner.query(`ALTER TABLE "proposal" ALTER COLUMN "creator_id" SET NOT NULL`);
  }
}
