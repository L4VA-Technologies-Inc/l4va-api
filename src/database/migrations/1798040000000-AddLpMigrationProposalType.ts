import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddLpMigrationProposalType1798040000000 implements MigrationInterface {
  name = 'AddLpMigrationProposalType1798040000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."proposal_proposal_type_enum" ADD VALUE IF NOT EXISTS 'lp_migration'`);
  }

  public async down(): Promise<void> {
    // Postgres cannot drop an enum value; leaving it is harmless.
  }
}
