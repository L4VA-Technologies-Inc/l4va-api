import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { AdoptionReportCron } from './adoption/adoption-report.cron';
import { AdoptionService } from './adoption/adoption.service';
import { BasketVaultService } from './basket/basket-vault.service';
import { CatalystPilotController } from './catalyst-pilot.controller';
import { PilotVaultCreateService } from './create/pilot-vault-create.service';
import { PilotVaultDeploy } from './create/pilot-vault-deploy.entity';
import { AiProposal } from './governance/ai-proposal.entity';
import { AiProposalStore } from './governance/ai-proposal.store';
import { AiVaultGovernanceFacade } from './governance/ai-vault-governance.facade';
import { PilotAdminTxService } from './governance/pilot-admin-tx.service';
import { PilotAiAdapter } from './governance/pilot-ai.adapter';
import { PilotGovernanceController } from './governance/pilot-governance.controller';
import { PilotGovernanceService } from './governance/pilot-governance.service';
import { PilotHoldersService } from './governance/pilot-holders.service';
import { PilotSnapshotService } from './governance/pilot-snapshot.service';
import { PilotErrorTracker } from './monitor/pilot-error-tracker';
import { PilotMonitorService } from './monitor/pilot-monitor.service';
import { PilotAccessService } from './pilot-admin.guard';
import { PilotConfigService } from './pilot-config.service';
import { PilotHistoryBackfill } from './pyth/pilot-history.backfill';
import { PilotPriceSampler } from './pyth/pilot-price.sampler';
import { PythPriceService } from './pyth/pyth-price.service';
import { AiVaultSyncService } from './registry/ai-vault-sync.service';
import { AiVaultViewService } from './registry/ai-vault-view.service';
import { PilotVaultRegistryService } from './registry/pilot-vault-registry.service';
import { PilotVault } from './registry/pilot-vault.entity';
import { PilotVaultService } from './vault/pilot-vault.service';

import { User } from '@/database/user.entity';
import { Vault } from '@/database/vault.entity';
import { AiGovernanceModule } from '@/modules/ai-governance/ai-governance.module';
import { AlertsModule } from '@/modules/alerts/alerts.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([AiProposal, PilotVault, PilotVaultDeploy, User, Vault]),
    AlertsModule,
    AiGovernanceModule,
  ],
  controllers: [CatalystPilotController, PilotGovernanceController],
  providers: [
    PilotConfigService,
    PythPriceService,
    PilotPriceSampler,
    PilotHistoryBackfill,
    AdoptionService,
    AdoptionReportCron,
    PilotErrorTracker,
    PilotVaultService,
    BasketVaultService,
    PilotMonitorService,
    PilotVaultRegistryService,
    AiVaultSyncService,
    AiVaultViewService,
    AiVaultGovernanceFacade,
    PilotHoldersService,
    PilotSnapshotService,
    PilotAdminTxService,
    AiProposalStore,
    PilotGovernanceService,
    PilotAiAdapter,
    PilotAccessService,
    PilotVaultCreateService,
  ],
  exports: [PilotConfigService, PythPriceService, AiVaultViewService, AiVaultGovernanceFacade],
})
export class CatalystPilotModule {}
