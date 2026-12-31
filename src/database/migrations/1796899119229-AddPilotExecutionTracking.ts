import { MigrationInterface, QueryRunner } from 'typeorm';

/** Pilot proposals: track a sent tx until it is on chain (resend when it expired unseen). */
export class AddPilotExecutionTracking1796899119229 implements MigrationInterface {
  name = 'AddPilotExecutionTracking1796899119229';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "catalyst_pilot_proposal"
        ADD COLUMN IF NOT EXISTS "execution_valid_to" TIMESTAMP WITH TIME ZONE,
        ADD COLUMN IF NOT EXISTS "execution_attempts" integer NOT NULL DEFAULT 0`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "catalyst_pilot_proposal"
        DROP COLUMN IF EXISTS "execution_attempts",
        DROP COLUMN IF EXISTS "execution_valid_to"`);
  }
}
