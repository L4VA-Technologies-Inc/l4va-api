import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddCancelExpansionProposalType1796813164162 implements MigrationInterface {
  name = 'AddCancelExpansionProposalType1796813164162';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."proposal_proposal_type_enum" ADD VALUE IF NOT EXISTS 'cancel_expansion'`
    );
  }

  public async down(): Promise<void> {
    // Postgres cannot drop a value from an enum type; 'cancel_expansion' stays.
  }
}
