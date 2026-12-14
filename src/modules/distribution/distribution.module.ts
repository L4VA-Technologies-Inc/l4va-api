import { BlockFrostAPI } from '@blockfrost/blockfrost-js';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';

import { AlertsModule } from '../alerts/alerts.module';
import { TransactionsModule } from '../vaults/processing-tx/offchain-tx/transactions.module';

import { AutomatedDistributionService } from './automated-distribution.service';
import { AcquireOnlyExtractionBuilder } from './builders/acquire-only-extraction.builder';
import { AcquirerExtractionBuilder } from './builders/acquirer-extraction.builder';
import { ContributorPaymentBuilder } from './builders/contributor-payment.builder';
import { DistributionCalculationModule } from './distribution-calculation.module';
import { MultiBatchDistributionService } from './multi-batch-distribution.service';
import { AcquireOnlyDistributionOrchestrator } from './orchestrators/acquire-only-distribution.orchestrator';
import { AcquirerDistributionOrchestrator } from './orchestrators/acquirer-distribution.orchestrator';
import { ContributorDistributionOrchestrator } from './orchestrators/contributor-distribution.orchestrator';

import { createBlockfrostApi } from '@/common/cardano/blockfrost-api';
import { Asset } from '@/database/asset.entity';
import { Claim } from '@/database/claim.entity';
import { Transaction } from '@/database/transaction.entity';
import { User } from '@/database/user.entity';
import { Vault } from '@/database/vault.entity';
import { AssetsModule } from '@/modules/vaults/assets/assets.module';
import { ClaimsModule } from '@/modules/vaults/claims/claims.module';
import { GovernanceModule } from '@/modules/vaults/phase-management/governance/governance.module';
import { BlockchainModule } from '@/modules/vaults/processing-tx/onchain/blockchain.module';
import { VyfiModule } from '@/modules/vyfi/vyfi.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([Vault, Claim, User, Transaction, Asset]),
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: process.env.ENV_FILE || '.env',
    }),
    BlockchainModule,
    AssetsModule,
    GovernanceModule,
    ClaimsModule,
    VyfiModule,
    TransactionsModule,
    AlertsModule,
    DistributionCalculationModule,
  ],
  providers: [
    AutomatedDistributionService,
    MultiBatchDistributionService,
    AcquirerExtractionBuilder,
    AcquireOnlyExtractionBuilder,
    ContributorPaymentBuilder,
    AcquirerDistributionOrchestrator,
    AcquireOnlyDistributionOrchestrator,
    ContributorDistributionOrchestrator,
    {
      provide: BlockFrostAPI,
      useFactory: (configService: ConfigService) => {
        return createBlockfrostApi(configService);
      },
      inject: [ConfigService],
    },
  ],
  exports: [
    DistributionCalculationModule,
    MultiBatchDistributionService,
    ContributorDistributionOrchestrator,
    ContributorPaymentBuilder,
    BlockFrostAPI,
    BlockchainModule,
    TransactionsModule,
  ],
})
export class DistributionModule {}
