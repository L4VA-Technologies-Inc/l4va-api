import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddSupportTicketUserReadAt1796200824797 implements MigrationInterface {
  name = 'AddSupportTicketUserReadAt1796200824797';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "support_tickets" ADD COLUMN IF NOT EXISTS "user_read_at" TIMESTAMP WITH TIME ZONE`
    );
    // Existing chats start as read, so nobody gets a badge for old replies.
    await queryRunner.query(`UPDATE "support_tickets" SET "user_read_at" = now() WHERE "user_read_at" IS NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "support_tickets" DROP COLUMN "user_read_at"`);
  }
}
