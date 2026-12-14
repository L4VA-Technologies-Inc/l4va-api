import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Holders approve the mandate; actions inside an `auto` mandate execute after a veto window.
 * Existing mandates stay `vote` (every action needs a holder vote), as before.
 */
export class AddMandateExecutionMode1796899119259 implements MigrationInterface {
  name = 'AddMandateExecutionMode1796899119259';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "ai_mandate"
        ADD COLUMN IF NOT EXISTS "execution" character varying NOT NULL DEFAULT 'vote',
        ADD COLUMN IF NOT EXISTS "veto_hours" integer NOT NULL DEFAULT 2,
        ADD COLUMN IF NOT EXISTS "veto_pct" numeric NOT NULL DEFAULT 10`);
    await queryRunner.query(
      `ALTER TABLE "catalyst_pilot_proposal" ADD COLUMN IF NOT EXISTS "mode" character varying NOT NULL DEFAULT 'vote'`
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "catalyst_pilot_proposal" DROP COLUMN IF EXISTS "mode"`);
    await queryRunner.query(`
      ALTER TABLE "ai_mandate"
        DROP COLUMN IF EXISTS "veto_pct",
        DROP COLUMN IF EXISTS "veto_hours",
        DROP COLUMN IF EXISTS "execution"`);
  }
}
