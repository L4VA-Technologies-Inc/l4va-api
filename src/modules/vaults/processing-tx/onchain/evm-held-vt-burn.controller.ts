import {
  Body,
  CanActivate,
  Controller,
  Get,
  Injectable,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { IsString, Matches } from 'class-validator';

import { EvmHeldVtBurnService, type HeldVtBurnResult, type HeldVtState } from './evm-held-vt-burn.service';

import { AdminGuard } from '@/modules/auth/admin.guard';

/**
 * Off unless `EVM_ADMIN_VT_BURN_ENABLED=true`. When off, every route answers 404 as if it did not
 * exist. Turn it on for the one operation, then off again (env change + restart, no code change).
 */
@Injectable()
class HeldVtBurnEnabledGuard implements CanActivate {
  constructor(private readonly configService: ConfigService) {}

  canActivate(): boolean {
    if (this.configService.get<string>('EVM_ADMIN_VT_BURN_ENABLED')?.trim().toLowerCase() !== 'true') {
      throw new NotFoundException();
    }
    return true;
  }
}

class BurnHeldVtDto {
  /** Exact VT amount (base units) the vault must hold; anything else aborts the burn. */
  @IsString()
  @Matches(/^[0-9]+$/)
  expectedAmountWei: string;
}

@ApiTags('admin: EVM held-VT burn')
@Controller('admin/evm-vaults')
@UseGuards(HeldVtBurnEnabledGuard, AdminGuard)
@ApiSecurity('Admin-Token')
export class EvmHeldVtBurnController {
  constructor(private readonly service: EvmHeldVtBurnService) {}

  @Get(':id/held-vt')
  @ApiOperation({ summary: 'Preview: VT held by the vault, supply before/after, and anything blocking a burn' })
  getState(@Param('id', ParseUUIDPipe) id: string): Promise<HeldVtState> {
    return this.service.getState(id);
  }

  @Post(':id/burn-held-vt')
  @ApiOperation({
    summary: 'Burn ALL VT held by the vault contract (irreversible), then sync ft_token_supply',
    description: 'Refused unless the vault holds exactly `expectedAmountWei`.',
  })
  burn(@Param('id', ParseUUIDPipe) id: string, @Body() body: BurnHeldVtDto): Promise<HeldVtBurnResult> {
    return this.service.burn(id, body.expectedAmountWei);
  }

  @Post(':id/sync-supply')
  @ApiOperation({ summary: 'Write on-chain VT totalSupply into ft_token_supply' })
  syncSupply(@Param('id', ParseUUIDPipe) id: string): ReturnType<EvmHeldVtBurnService['syncSupply']> {
    return this.service.syncSupply(id);
  }
}
