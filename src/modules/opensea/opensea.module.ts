import { Module } from '@nestjs/common';

import { OpenSeaPricingService } from './opensea-pricing.service';

/** OpenSea prices and orders. No other module dependencies, so any module can import it. */
@Module({
  providers: [OpenSeaPricingService],
  exports: [OpenSeaPricingService],
})
export class OpenSeaModule {}
