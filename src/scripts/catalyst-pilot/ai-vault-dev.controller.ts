import { Controller, Get, NotFoundException, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { Vault } from '../../database/vault.entity';
import { AiVaultGovernanceFacade } from '../../modules/catalyst-pilot/governance/ai-vault-governance.facade';
import { AiVaultViewService } from '../../modules/catalyst-pilot/registry/ai-vault-view.service';
import { aiVaultResponse } from '../../modules/vaults/ai-vault.response';
import { VaultArchetype } from '../../types/index-vault.types';

/**
 * LOCAL DEV ONLY (serve-pilot.ts): the AI-vault branches of GET /vaults/:id and the governance
 * read endpoints, with the same functions the full API uses, so the regular vault page can be
 * built against preprod AI vaults without starting every other module. Read only, no auth.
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
  async proposals(
    @Param('vaultId', ParseUUIDPipe) vaultId: string,
    @Query('page') page = '1',
    @Query('limit') limit = '10'
  ): Promise<unknown> {
    const ref = await this.governance.refByVaultId(vaultId);
    if (!ref) throw new NotFoundException('dev server serves AI vaults only');
    return this.governance.list(ref, Number(page), Number(limit));
  }

  @Get('governance/proposals/:id')
  async proposal(@Param('id', ParseUUIDPipe) id: string): Promise<unknown> {
    const p = await this.governance.detail(id);
    if (!p) throw new NotFoundException('dev server serves AI vault proposals only');
    return p;
  }
}
