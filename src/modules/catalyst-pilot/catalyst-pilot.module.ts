import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { AdoptionReportCron } from './adoption/adoption-report.cron';
import { AdoptionService } from './adoption/adoption.service';
import { CatalystPilotController } from './catalyst-pilot.controller';
import { PilotAdminTxService } from './governance/pilot-admin-tx.service';
import { PilotAiService } from './governance/pilot-ai.service';
import { PilotGovernanceController } from './governance/pilot-governance.controller';
import { PilotProposal, PilotStrategy, PilotVote } from './governance/pilot-governance.entities';
import { PilotGovernanceService } from './governance/pilot-governance.service';
import { PilotConfigService } from './pilot-config.service';
import { PythPriceService } from './pyth/pyth-price.service';
import { PilotVaultService } from './vault/pilot-vault.service';

import { User } from '@/database/user.entity';
import { OpenAiClient } from '@/modules/ai/openai.client';
import { AlertsModule } from '@/modules/alerts/alerts.module';

@Module({
  imports: [TypeOrmModule.forFeature([PilotStrategy, PilotProposal, PilotVote, User]), AlertsModule],
  controllers: [CatalystPilotController, PilotGovernanceController],
  providers: [
    PilotConfigService,
    PythPriceService,
    AdoptionService,
    AdoptionReportCron,
    PilotVaultService,
    OpenAiClient,
    PilotAiService,
    PilotAdminTxService,
    PilotGovernanceService,
  ],
  exports: [PilotConfigService, PythPriceService],
})
export class CatalystPilotModule {}
