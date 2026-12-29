import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';

import { LpMigrationService } from './lp-migration.service';

import { Asset } from '@/database/asset.entity';
import { Proposal } from '@/database/proposal.entity';
import { TransactionsModule } from '@/modules/vaults/processing-tx/offchain-tx/transactions.module';
import { TreasureWalletModule } from '@/modules/vaults/treasure/treasure-wallet.module';
import { VyfiModule } from '@/modules/vyfi/vyfi.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([Proposal, Asset]),
    ConfigModule,
    VyfiModule,
    TreasureWalletModule,
    TransactionsModule,
  ],
  providers: [LpMigrationService],
  exports: [LpMigrationService],
})
export class LpMigrationModule {}
