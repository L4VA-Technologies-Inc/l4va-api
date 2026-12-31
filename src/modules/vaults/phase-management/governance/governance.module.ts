import { Module } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { TransactionsModule } from '../../processing-tx/offchain-tx/transactions.module';
import { BlockchainModule } from '../../processing-tx/onchain/blockchain.module';
import { TreasureWalletModule } from '../../treasure/treasure-wallet.module';

import { DistributionService } from './distribution.service';
import { EvmDistributionService } from './evm-distribution.service';
import { EvmGovernanceExecutionService } from './evm-governance-execution.service';
import { EvmLpVotingService } from './evm-lp-voting.service';
import { EvmSnapshotService } from './evm-snapshot.service';
import { ExpansionService } from './expansion.service';
import { GovernanceExecutionService } from './governance-execution.service';
import { GovernanceFeeService } from './governance-fee.service';
import { GovernanceRefundService } from './governance-refund.service';
import { GovernanceController } from './governance.controller';
import GovernanceService from './governance.service';
import { ProposalHealthService } from './proposal-health.service';
import { ProposalSchedulerService } from './proposal-scheduler.service';
import { RecurringExpansionService } from './recurring-expansion.service';
import { SnapshotModule } from './snapshot.module';
import { TerminationController } from './termination.controller';
import { TerminationService } from './termination.service';
import { VoteCountingService } from './vote-counting.service';

import { Asset } from '@/database/asset.entity';
import { AssetsWhitelistEntity } from '@/database/assetsWhitelist.entity';
import { Claim } from '@/database/claim.entity';
import { EvmExternalPosition } from '@/database/evm-external-position.entity';
import { Proposal } from '@/database/proposal.entity';
import { Snapshot } from '@/database/snapshot.entity';
import { TokenVerification } from '@/database/token-verification.entity';
import { Transaction } from '@/database/transaction.entity';
import { User } from '@/database/user.entity';
import { VaultExpansionSchedule } from '@/database/vault-expansion-schedule.entity';
import { Vault } from '@/database/vault.entity';
import { VaultTreasuryWallet } from '@/database/vaultTreasuryWallet.entity';
import { Vote } from '@/database/vote.entity';
import { AlertsModule } from '@/modules/alerts/alerts.module';
import { CatalystPilotModule } from '@/modules/catalyst-pilot/catalyst-pilot.module';
import { DexHunterModule } from '@/modules/dexhunter/dexhunter.module';
import { DistributionCalculationModule } from '@/modules/distribution/distribution-calculation.module';
import { LpMigrationModule } from '@/modules/lp-migration/lp-migration.module';
import { NftMarketModule } from '@/modules/nft-market/nft-market.module';
import { RedisModule } from '@/modules/redis/redis.module';
import { RewardsModule } from '@/modules/rewards/rewards.module';
import { TapToolsPricingModule } from '@/modules/taptools/taptools-pricing.module';
import { AssetsModule } from '@/modules/vaults/assets/assets.module';
import { IndexVaultModule } from '@/modules/vaults/index-vault/index-vault.module';
import { VyfiModule } from '@/modules/vyfi/vyfi.module';
import { WayUpPricingModule } from '@/modules/wayup/wayup-pricing.module';
import { WayUpModule } from '@/modules/wayup/wayup.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      VaultExpansionSchedule,
      Vault,
      Asset,
      Snapshot,
      Proposal,
      Vote,
      Claim,
      User,
      Transaction,
      VaultTreasuryWallet,
      AssetsWhitelistEntity,
      TokenVerification,
      EvmExternalPosition,
    ]),
    RedisModule,
    SnapshotModule,
    NftMarketModule,
    AssetsModule,
    WayUpModule,
    TreasureWalletModule,
    TransactionsModule,
    BlockchainModule,
    DexHunterModule,
    VyfiModule,
    LpMigrationModule,
    AlertsModule,
    DistributionCalculationModule,
    RewardsModule,
    WayUpPricingModule,
    TapToolsPricingModule,
    IndexVaultModule,
    // AI vaults (archetype ai_liquid): their proposals behind the regular endpoints.
    CatalystPilotModule,
  ],
  controllers: [GovernanceController, TerminationController],
  providers: [
    GovernanceService,
    GovernanceFeeService,
    GovernanceExecutionService,
    EvmGovernanceExecutionService,
    RecurringExpansionService,
    EvmSnapshotService,
    EvmLpVotingService,
    EvmDistributionService,
    GovernanceRefundService,
    ProposalSchedulerService,
    ExpansionService,
    VoteCountingService,
    TerminationService,
    DistributionService,
    {
      provide: ProposalHealthService,
      useFactory: (
        proposalRepository: Repository<Proposal>,
        eventEmitter: EventEmitter2,
        schedulerService: ProposalSchedulerService,
        executionService: GovernanceExecutionService
      ): ProposalHealthService => {
        return new ProposalHealthService(proposalRepository, eventEmitter, schedulerService, executionService);
      },
      inject: [getRepositoryToken(Proposal), EventEmitter2, ProposalSchedulerService, GovernanceExecutionService],
    },
  ],
  exports: [
    GovernanceService,
    GovernanceFeeService,
    GovernanceExecutionService,
    TerminationService,
    DistributionService,
    EvmDistributionService,
    ExpansionService,
  ],
})
export class GovernanceModule {}
