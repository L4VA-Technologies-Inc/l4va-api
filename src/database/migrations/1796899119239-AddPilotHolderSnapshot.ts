import { MigrationInterface, QueryRunner } from 'typeorm';

/** Pilot proposals: VT per stake key when the proposal opened (votes count at most this). */
export class AddPilotHolderSnapshot1796899119239 implements MigrationInterface {
  name = 'AddPilotHolderSnapshot1796899119239';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "catalyst_pilot_proposal" ADD COLUMN IF NOT EXISTS "holder_snapshot" jsonb`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "catalyst_pilot_proposal" DROP COLUMN IF EXISTS "holder_snapshot"`);
  }
}
