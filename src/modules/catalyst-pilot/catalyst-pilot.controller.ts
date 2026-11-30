import { BadRequestException, Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { AdoptionReport, AdoptionService } from './adoption/adoption.service';
import { DisplayPrice, PythPriceService } from './pyth/pyth-price.service';
import { BuyQuote, RedeemQuote } from './vault/liquid-vault.math';
import { BuiltTx, PilotVaultService, VaultView } from './vault/pilot-vault.service';

import { AdminGuard } from '@/modules/auth/admin.guard';

@ApiTags('Catalyst Pilot')
@Controller('catalyst-pilot')
export class CatalystPilotController {
  constructor(
    private readonly adoption: AdoptionService,
    private readonly pyth: PythPriceService,
    private readonly vault: PilotVaultService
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

  @Get('vault')
  @ApiOperation({ summary: 'Pilot liquid vault: treasury, NAV from Pyth, VT price' })
  async getVault(): Promise<Jsonify<VaultView>> {
    return jsonSafe(await this.vault.view());
  }

  @Post('vault/buy')
  @ApiOperation({ summary: 'Build an unsigned buy tx (USDCx -> VT) for the user wallet' })
  async buy(@Body() body: TradeBody): Promise<Jsonify<BuiltTx<BuyQuote>>> {
    return jsonSafe(await this.vault.buildBuy(body.address, parseAmount(body.amount)));
  }

  @Post('vault/redeem')
  @ApiOperation({ summary: 'Build an unsigned redeem tx (VT -> USDCx) for the user wallet' })
  async redeem(@Body() body: TradeBody): Promise<Jsonify<BuiltTx<RedeemQuote>>> {
    return jsonSafe(await this.vault.buildRedeem(body.address, parseAmount(body.amount)));
  }
}

class TradeBody {
  /** User bech32 address (change address of the connected wallet). */
  address: string;
  /** Base units as a decimal string: USDCx (6 dec) for buy, VT for redeem. */
  amount: string;
}

/** bigint -> decimal string, recursively (JSON has no bigint). */
type Jsonify<T> = T extends bigint ? string : T extends object ? { [K in keyof T]: Jsonify<T[K]> } : T;

function jsonSafe<T>(v: T): Jsonify<T> {
  return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x))) as Jsonify<T>;
}

function parseAmount(v: string): bigint {
  if (typeof v !== 'string' || !/^\d+$/.test(v))
    throw new BadRequestException('amount must be a base-unit integer string');
  return BigInt(v);
}
