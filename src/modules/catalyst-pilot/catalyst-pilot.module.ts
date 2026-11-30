import { Module } from '@nestjs/common';

import { AdoptionService } from './adoption/adoption.service';
import { CatalystPilotController } from './catalyst-pilot.controller';
import { PilotConfigService } from './pilot-config.service';
import { PythPriceService } from './pyth/pyth-price.service';
import { PilotVaultService } from './vault/pilot-vault.service';

@Module({
  controllers: [CatalystPilotController],
  providers: [PilotConfigService, PythPriceService, AdoptionService, PilotVaultService],
  exports: [PilotConfigService, PythPriceService],
})
export class CatalystPilotModule {}
