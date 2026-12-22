import {
  Controller,
  Post,
  Body,
  Get,
  Param,
  Request,
  UseGuards,
  Query,
  Logger,
  ParseUUIDPipe,
  Delete,
  HttpCode,
  Patch,
} from '@nestjs/common';
import { ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';

import { ApiDoc } from '../../decorators/api-doc.decorator';
import { AuthGuard } from '../auth/auth.guard';
import { AuthRequest } from '../auth/dto/auth-user.interface';
import { OptionalAuthGuard } from '../auth/optional-auth.guard';

import { DraftVaultsService } from './draft-vaults.service';
import { BuildBurnTransactionRes } from './dto/build-burn-transaction.res';
import { CreateVaultRes } from './dto/create-vault.res';
import { CreateVaultReq } from './dto/createVault.req';
import { EditUpcomingVaultDto } from './dto/edit-upcoming-vault.dto';
import { GetAssetsWhitelistDto } from './dto/get-assets-whitelist.dto';
import {
  CollectionNameItem,
  GetCollectionNamesReq,
  tokenVerificationToCollectionNameItem,
} from './dto/get-collection-names.dto';
import { GetVaultActivityDto } from './dto/get-vault-activity.dto';
import { GetVaultParamDto } from './dto/get-vault-param.dto';
import { GetVaultStatisticsQuery } from './dto/get-vault-statistics-query.dto';
import { GetVaultTransactionsDto } from './dto/get-vault-transactions.dto';
import { VaultStatisticsResponse } from './dto/get-vaults-statistics.dto';
import { GetVaultsDto } from './dto/get-vaults.dto';
import { IncrementViewCountRes } from './dto/increment-view-count.res';
import { PaginatedResponseDto } from './dto/paginated-response.dto';
import { PublishBurnTransactionRes } from './dto/publish-burn-transaction.res';
import { PublishVaultDto } from './dto/publish-vault.dto';
import { SaveDraftReq } from './dto/saveDraft.req';
import { VaultActivityItem } from './dto/vault-activity.dto';
import { VaultAcquireResponse, VaultFullResponse, VaultShortResponse } from './dto/vault.response';
import { TransactionsService } from './processing-tx/offchain-tx/transactions.service';
import { VaultsService } from './vaults.service';

import { Transaction } from '@/database/transaction.entity';
import { StatisticsService } from '@/modules/vaults/statistics/statistics.service';

@ApiTags('vaults')
@Controller('vaults')
export class VaultsController {
  private readonly logger = new Logger(VaultsController.name);
  constructor(
    private readonly vaultsService: VaultsService,
    private readonly draftVaultsService: DraftVaultsService,
    private readonly transactionsService: TransactionsService,
    private readonly statisticsService: StatisticsService
  ) {}

  @ApiDoc({
    summary: 'Create vault',
    description: 'Vault successfully created',
    status: 200,
  })
  @UseGuards(AuthGuard)
  @Post()
  createVault(@Request() req: AuthRequest, @Body() data: CreateVaultReq): Promise<CreateVaultRes> {
    const userId = req.user.sub;
    return this.vaultsService.createVault(userId, data);
  }

  @ApiDoc({
    summary: 'Publish vault',
    description: 'Publishes a vault with the provided transaction',
    status: 200,
  })
  @UseGuards(AuthGuard)
  @Post('/publish')
  async publishVault(@Request() req: AuthRequest, @Body() publishDto: PublishVaultDto): Promise<VaultFullResponse> {
    const userId = req.user.sub;
    try {
      return await this.vaultsService.publishVault(userId, publishDto);
    } catch (error) {
      this.logger.error('Error publishing vault', error);
      throw error;
    }
  }

  @ApiDoc({
    summary: 'Save draft vault',
    description: 'Vault successfully saved',
    status: 200,
  })
  @UseGuards(AuthGuard)
  @Post('save-draft')
  saveDraft(
    @Request() req: AuthRequest,
    @Body()
    data: SaveDraftReq
  ): Promise<any> {
    const userId = req.user.sub;
    return this.draftVaultsService.saveDraftVault(userId, data);
  }

  @ApiDoc({
    summary: 'Edit upcoming vault settings',
    description:
      'Updates editable settings for upcoming vaults (published): thresholds, reserve settings, description, social links and tags.',
    status: 200,
  })
  @UseGuards(AuthGuard)
  @Patch(':id/upcoming-settings')
  async editUpcomingVaultSettings(
    @Param('id', new ParseUUIDPipe()) vaultId: string,
    @Request() req: AuthRequest,
    @Body() data: EditUpcomingVaultDto
  ): Promise<{ success: boolean }> {
    const userId = req.user.sub;
    await this.vaultsService.editUpcomingVaultSettings(userId, vaultId, data);
    return { success: true };
  }

  @ApiDoc({
    summary: 'List of vaults - works with or without authentication',
    description:
      'Returns paginated list of vaults. For authenticated users, includes private vaults they have access to. For unauthenticated users, shows only public vaults. Default page: 1, default limit: 10. Supports sorting by name, created_at, or updated_at.',
    status: 200,
  })
  @Post('search')
  @UseGuards(OptionalAuthGuard)
  getVaults(@Body() filters: GetVaultsDto, @Request() req: any): Promise<PaginatedResponseDto<VaultShortResponse>> {
    const userId = req.user?.sub;

    if (filters.ownerId) {
      return this.vaultsService.getVaults({
        ...filters,
      });
    }

    // If no user is authenticated, only show public vaults
    if (!userId) {
      return this.vaultsService.getVaults({
        ...filters,
      });
    }

    // For authenticated users, show all vaults they have access to
    return this.vaultsService.getVaults({
      userId,
      ...filters,
    });
  }

  @ApiOperation({ summary: 'Increment view count for a vault by vault id' })
  @ApiParam({ name: 'id', description: 'Vault ID' })
  @Post(':id/view')
  async incrementViewCount(@Param('id', new ParseUUIDPipe()) vaultId: string): Promise<IncrementViewCountRes> {
    return await this.vaultsService.incrementViewCount(vaultId);
  }

  @ApiDoc({
    summary: 'Get top public vaults in acquire phase',
    description: 'Returns top 5 public vaults currently in acquire phase, sorted by total assets value.',
    status: 200,
  })
  @Get('acquire/top')
  async getTopPublicAcquireVaults(): Promise<VaultAcquireResponse[]> {
    return this.vaultsService.getTopPublicAcquireVaults();
  }

  @ApiDoc({
    summary: 'Get unique assets whitelist',
    description:
      'Returns paginated unique assets from assets whitelist as collection name and policy ID. Supports myVaults, page, limit and search query params.',
    status: 200,
  })
  @UseGuards(OptionalAuthGuard)
  @Get('assets-whitelist')
  async getAssetsWhitelist(
    @Query() query: GetAssetsWhitelistDto,
    @Request() req?: AuthRequest
  ): Promise<PaginatedResponseDto<{ name: string; policyId: string }>> {
    return this.vaultsService.getAssetsWhitelist({ ...query, userId: req?.user?.sub });
  }

  @ApiDoc({
    summary: 'Get vault statistics for landing page',
    description: 'Returns statistics about active vaults, total value in USD and ADA, and total contributed assets',
    status: 200,
  })
  @Get('statistics')
  async getVaultStatistics(@Query() query: GetVaultStatisticsQuery): Promise<VaultStatisticsResponse> {
    return await this.statisticsService.getVaultStatistics(query.chainType);
  }

  @ApiDoc({
    summary: 'Select my draft vaults',
    description: 'Returns list of my draft vaults. Supports sorting by name, created_at, or updated_at.',
    status: 200,
  })
  @UseGuards(AuthGuard)
  @Get('my/drafts')
  getMyDraftVaults(
    @Request() req: AuthRequest,
    @Query() query: GetVaultsDto
  ): Promise<PaginatedResponseDto<VaultShortResponse>> {
    const userId = req.user.sub;
    return this.draftVaultsService.getMyDraftVaults(userId, query.page, query.limit, query.sortBy, query.sortOrder);
  }

  @ApiDoc({
    summary: 'Get collection info for whitelist items',
    description:
      'Resolves collection metadata for whitelist items. Response: policyId, collectionName, isVerified, optional platform (verification source).',
    status: 200,
  })
  @UseGuards(AuthGuard)
  @Post('collection-names')
  async getCollectionNames(@Body() body: GetCollectionNamesReq): Promise<CollectionNameItem[]> {
    const rows = await this.vaultsService.getCollections(body.collections);
    return rows.map(tokenVerificationToCollectionNameItem);
  }

  @ApiDoc({
    summary: 'Verified EVM collections',
    description: 'Manually verified EVM contract addresses from the token verification list.',
    status: 200,
  })
  @UseGuards(AuthGuard)
  @Get('evm-verified-collections')
  async getVerifiedEvmCollections(): Promise<CollectionNameItem[]> {
    const rows = await this.vaultsService.getVerifiedEvmCollections();
    return rows.map(tokenVerificationToCollectionNameItem);
  }

  @ApiDoc({
    summary: 'Get one vault',
    description: 'Returns vault if user is the owner. Uses draft service for draft vaults.',
    status: 200,
  })
  @UseGuards(OptionalAuthGuard)
  @Get(':id')
  async getVaultById(
    @Param() params: GetVaultParamDto,
    @Request() req: AuthRequest
  ): Promise<VaultFullResponse | Record<string, unknown>> {
    const userId = req.user?.sub;

    if (!userId) {
      return this.vaultsService.getVaultById(params.id);
    }

    try {
      return await this.draftVaultsService.getDraftVaultById(params.id, userId);
    } catch (error) {
      if (error?.message === 'Draft vault not found') {
        return this.vaultsService.getVaultById(params.id, userId);
      }
      throw error;
    }
  }

  @ApiDoc({
    summary: 'Get vault transactions',
    description: 'Returns list of vault transactions. By default shows only confirmed transactions.',
    status: 200,
  })
  @UseGuards(AuthGuard)
  @Get(':id/transactions')
  async getVaultTransactions(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: GetVaultTransactionsDto,
    @Request() req: AuthRequest
  ): Promise<Transaction[]> {
    // Verify vault exists and user has access
    await this.vaultsService.getVaultById(id, req.user.sub);
    return this.transactionsService.getVaultTransactions(id, query.status, query.type);
  }

  @ApiDoc({
    summary: 'Build burn transaction',
    description: 'Builds a burn transaction for the specified vault and returns the presigned transaction.',
    status: 200,
  })
  @UseGuards(AuthGuard)
  @Post(':id/burn/build')
  async burnVaultAttempt(
    @Param() params: GetVaultParamDto,
    @Request() req: AuthRequest
  ): Promise<BuildBurnTransactionRes> {
    return await this.vaultsService.buildBurnTransaction(params.id, req.user.sub);
  }

  @ApiDoc({
    summary: 'Publish burn tx',
    description: 'Publishes a signed burn transaction for the specified vault.',
    status: 200,
  })
  @UseGuards(AuthGuard)
  @Post(':id/burn/publish')
  async burnPublishAtempt(
    @Param() params: GetVaultParamDto,
    @Body() publishDto: PublishVaultDto,
    @Request() req: AuthRequest
  ): Promise<PublishBurnTransactionRes> {
    const userId = req.user.sub;
    return await this.vaultsService.publishBurnTransaction(params.id, userId, publishDto);
  }

  @ApiDoc({
    summary: 'Cancel vault (owner)',
    description: 'Allowed only for the owner and only within 24 hours of vault start phase.',
    status: 200,
  })
  @UseGuards(AuthGuard)
  @Delete(':id/cancel')
  async cancelVaultByOwner(
    @Param('id', new ParseUUIDPipe()) vaultId: string,
    @Request() req: AuthRequest
  ): Promise<{ success: boolean }> {
    return this.vaultsService.cancelVaultByOwner(vaultId, req.user.sub);
  }

  @ApiDoc({
    summary: 'Delete drafted vault',
    description: 'Deletes a drafted vault owned by the authenticated user',
    status: 204,
  })
  @UseGuards(AuthGuard)
  @Delete(':id')
  @HttpCode(204)
  deleteDraftedVault(
    @Request() req: AuthRequest,
    @Param('id', new ParseUUIDPipe()) id: string
  ): Promise<{ success: boolean }> {
    const userId = req.user.sub;
    return this.draftVaultsService.deleteDraftedVault(userId, id);
  }

  @ApiDoc({
    summary: 'Get vault activity',
    description:
      'Returns paginated vault activity including transactions (createVault, contribute, acquire, updateVault), proposal events (created, started, ended), and phase transitions. Supports filtering by activity type.',
    status: 200,
  })
  @Get('activity/:id')
  async getVaultActivityById(
    @Param() params: GetVaultParamDto,
    @Query() query: GetVaultActivityDto
  ): Promise<PaginatedResponseDto<VaultActivityItem>> {
    return this.vaultsService.getVaultActivityById(
      params.id,
      query.page,
      query.limit,
      query.sortOrder,
      query.filter,
      query.isExport
    );
  }
}
