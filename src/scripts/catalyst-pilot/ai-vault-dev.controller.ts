import {
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { Vault } from '../../database/vault.entity';
import { AuthGuard } from '../../modules/auth/auth.guard';
import { OptionalAuthGuard } from '../../modules/auth/optional-auth.guard';
import { AiVaultGovernanceFacade } from '../../modules/catalyst-pilot/governance/ai-vault-governance.facade';
import { AiVaultViewService } from '../../modules/catalyst-pilot/registry/ai-vault-view.service';
import { aiVaultResponse } from '../../modules/vaults/ai-vault.response';
import { VoteReq } from '../../modules/vaults/phase-management/governance/dto/vote.req';
import { VaultArchetype } from '../../types/index-vault.types';

type MaybeUser = { user?: { sub: string } };

/**
 * LOCAL DEV ONLY (serve-pilot.ts): the AI-vault branches of GET /vaults/:id and of governance,
 * with the same functions and guards the full API uses, so the regular vault page can be built
 * and voted on against preprod AI vaults without starting every other module.
 */
@Controller()
export class AiVaultDevController {
  constructor(
    @InjectRepository(Vault) private readonly vaults: Repository<Vault>,
    private readonly view: AiVaultViewService,
    private readonly governance: AiVaultGovernanceFacade
  ) {}

  @Get('vaults/:id')
  async vault(@Param('id', ParseUUIDPipe) id: string): Promise<unknown> {
    const vault = await this.vaults.findOne({ where: { id, vault_archetype: VaultArchetype.ai_liquid } });
    if (!vault) throw new NotFoundException('dev server serves AI vaults only');
    return aiVaultResponse(vault, await this.view.block(id));
  }

  @Get('governance/vaults/:vaultId/proposals')
  @UseGuards(OptionalAuthGuard)
  async proposals(
    @Req() req: MaybeUser,
    @Param('vaultId', ParseUUIDPipe) vaultId: string,
    @Query('page') page = '1',
    @Query('limit') limit = '10'
  ): Promise<unknown> {
    const ref = await this.governance.refByVaultId(vaultId);
    if (!ref) throw new NotFoundException('dev server serves AI vaults only');
    return this.governance.list(ref, Number(page), Number(limit), req.user?.sub);
  }

  @Get('governance/proposals/:id')
  @UseGuards(OptionalAuthGuard)
  async proposal(@Req() req: MaybeUser, @Param('id', ParseUUIDPipe) id: string): Promise<unknown> {
    const p = await this.governance.detail(id, req.user?.sub);
    if (!p) throw new NotFoundException('dev server serves AI vault proposals only');
    return p;
  }

  @Post('governance/proposals/:id/vote')
  @UseGuards(AuthGuard)
  async vote(
    @Req() req: Required<MaybeUser>,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ValidationPipe()) body: VoteReq
  ): Promise<unknown> {
    const vote = await this.governance.vote(id, body.vote, req.user.sub);
    if (!vote) throw new NotFoundException('dev server serves AI vault proposals only');
    return vote;
  }

  @Get('governance/vaults/:vaultId/voting-power')
  @UseGuards(AuthGuard)
  async votingPower(
    @Req() req: Required<MaybeUser>,
    @Param('vaultId', ParseUUIDPipe) vaultId: string
  ): Promise<{ votingPower: string }> {
    const ref = await this.governance.refByVaultId(vaultId);
    if (!ref) throw new NotFoundException('dev server serves AI vaults only');
    return { votingPower: await this.governance.votingPower(ref, req.user.sub) };
  }

  /** Votes on AI vaults are free. */
  @Get('governance/governance-fees')
  fees(): unknown {
    return { votingFee: 0, evm: { votingFee: '0' } };
  }

  /** AI vaults have no contributed assets. */
  @Post('assets/contributed/:vaultId')
  @HttpCode(200)
  contributed(): unknown {
    return { items: [], total: 0, page: 1, limit: 10, totalPages: 0 };
  }

  /** View counter: not kept on the dev server. */
  @Post('vaults/:id/view')
  @HttpCode(204)
  viewed(): void {}
}
