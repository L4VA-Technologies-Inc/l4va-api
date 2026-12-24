import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { AiDeciderService } from './ai-decider.service';
import { AiDecisionLog, AiMandate, AiMarketPrice } from './ai-governance.entities';
import { AiGovernanceService } from './ai-governance.service';
import { MarketDataService } from './market-data.service';

import { OpenAiClient } from '@/modules/ai/openai.client';

/**
 * Vault-agnostic AI governance core. Vault types plug in by calling
 * `AiGovernanceService.register(adapter)` from their own module.
 */
@Module({
  imports: [TypeOrmModule.forFeature([AiMandate, AiDecisionLog, AiMarketPrice])],
  providers: [AiGovernanceService, AiDeciderService, MarketDataService, OpenAiClient],
  exports: [AiGovernanceService, MarketDataService],
})
export class AiGovernanceModule {}
