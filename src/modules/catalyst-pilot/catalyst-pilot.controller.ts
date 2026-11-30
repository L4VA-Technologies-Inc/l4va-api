import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { AdoptionReport, AdoptionService } from './adoption/adoption.service';
import { DisplayPrice, PythPriceService } from './pyth/pyth-price.service';

import { AdminGuard } from '@/modules/auth/admin.guard';

@ApiTags('Catalyst Pilot')
@Controller('catalyst-pilot')
export class CatalystPilotController {
  constructor(
    private readonly adoption: AdoptionService,
    private readonly pyth: PythPriceService
  ) {}

  @Get('adoption')
  @UseGuards(AdminGuard)
  @ApiOperation({ summary: 'Catalyst adoption counter: counted fees per integration and epoch' })
  getAdoption(): Promise<AdoptionReport> {
    return this.adoption.report();
  }

  @Get('prices')
  @ApiOperation({ summary: 'Pyth Pro prices used by the pilot vault (XAG/USD, ADA/USD)' })
  getPrices(): Promise<DisplayPrice[]> {
    return this.pyth.getDisplayPrices();
  }
}
