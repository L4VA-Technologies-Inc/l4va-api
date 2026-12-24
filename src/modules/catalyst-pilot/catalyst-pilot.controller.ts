import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsArray, IsIn, IsInt, IsNumber, IsObject, IsOptional, IsString } from 'class-validator';
import type { Request } from 'express';

import { AdoptionReport, AdoptionService } from './adoption/adoption.service';
import { BASKETS, BASKET_TEMPLATE } from './basket/basket-templates';
import type { InKindQuote } from './basket/basket.math';
import type { CreateVaultInput } from './create/create-vault.input';
import { DeployView, PilotVaultCreateService } from './create/pilot-vault-create.service';
import { PilotAdminTxService } from './governance/pilot-admin-tx.service';
import { PilotGovernanceService } from './governance/pilot-governance.service';
import { PilotMonitorService, VaultHealth } from './monitor/pilot-monitor.service';
import { PilotAccess, PilotAccessService, PilotAdmin, PilotAdminGuard } from './pilot-admin.guard';
import { PilotEnabledGuard } from './pilot-enabled';
import { MACRO_FEEDS, PYTH_FEED } from './pilot.constants';
import { BackfillResult, PilotHistoryBackfill } from './pyth/pilot-history.backfill';
import { DisplayPrice, PythPriceService } from './pyth/pyth-price.service';
import { PilotVaultRegistryService, RegisterVaultInput } from './registry/pilot-vault-registry.service';
import { PilotVaultStatus } from './registry/pilot-vault.entity';
import { publicRef } from './registry/pilot-vault.ref';
import { BuyQuote, RedeemQuote } from './vault/liquid-vault.math';
import { BuiltTx, PilotTxStatus, PilotVaultService } from './vault/pilot-vault.service';
import { RWA_ASSETS, VAULT_TEMPLATES } from './vault/vault-templates';

// The API's ValidationPipe drops body fields without a decorator: every field needs one.

class SubmitBody {
  /** Unsigned tx CBOR returned by /vault/buy or /vault/redeem. */
  @IsString()
  txCbor: string;
  /** Witness set from CIP-30 signTx(txCbor, true). */
  @IsString()
  witness: string;
}

class TradeBody {
  /** User bech32 address (change address of the connected wallet). */
  @IsString()
  address: string;
  /** Base units as a decimal string: USDCx (6 dec) for buy, VT for redeem. */
  @IsString()
  amount: string;
}

class RegisterBody implements RegisterVaultInput {
  @IsString()
  slug: string;
  @IsString()
  name: string;
  /** Single-asset vaults: RWA_ASSETS id. */
  @IsOptional()
  @IsString()
  assetId?: string;
  /** Basket vaults: BASKETS id (deploy-basket-vault.ts prints the whole body). */
  @IsOptional()
  @IsString()
  basketId?: string;
  @IsOptional()
  @IsString()
  template?: RegisterVaultInput['template'];
  @IsOptional()
  @IsString()
  strategy?: RegisterVaultInput['strategy'];
  @IsString()
  scriptHash: string;
  @IsString()
  scriptAddress: string;
  @IsString()
  refScript: string;
  @IsOptional()
  @IsInt()
  sort?: number;
  @IsOptional()
  @IsObject()
  manifest?: Record<string, unknown>;
}

class BackfillBody {
  /** Feed ids; default = macro signals + feeds of live vaults. */
  @IsOptional()
  @IsInt({ each: true })
  feeds?: number[];
  /** Days back, 1..120; default 35 (30-day rule window + margin). */
  @IsOptional()
  @IsInt()
  days?: number;
}

class StatusBody {
  @IsIn(['active', 'hidden', 'retired'])
  status: PilotVaultStatus;
}

class WeightCapsBody {
  /** Basket vaults: one cap per asset, percent of NAV after a purchase (0..100), in basket order. */
  @IsArray()
  @IsNumber({}, { each: true })
  capsPct: number[];
}

/**
 * Cardano vault factory: every vault is one registered instance of a curated template.
 * Per-vault routes take the vault slug (or id): /catalyst-pilot/vaults/:vault/...
 */
@ApiTags('Catalyst Pilot')
@Controller('catalyst-pilot')
@UseGuards(PilotEnabledGuard)
export class CatalystPilotController {
  constructor(
    private readonly adoption: AdoptionService,
    private readonly pyth: PythPriceService,
    private readonly vault: PilotVaultService,
    private readonly registry: PilotVaultRegistryService,
    private readonly gov: PilotGovernanceService,
    private readonly monitor: PilotMonitorService,
    private readonly history: PilotHistoryBackfill,
    private readonly adminTx: PilotAdminTxService,
    private readonly access: PilotAccessService,
    private readonly creator: PilotVaultCreateService
  ) {}

  @Get('admin/me')
  @ApiOperation({ summary: 'What the signed-in wallet may do on the vault admin page' })
  me(@Req() req: Request): Promise<PilotAccess> {
    return this.access.of(req);
  }

  @Get('admin/create/options')
  @UseGuards(PilotAdminGuard)
  @ApiOperation({ summary: 'Create form: assets with live prices, limits, and why creating is off here (admin)' })
  createOptions(): Promise<Record<string, unknown>> {
    return this.creator.options();
  }

  @Get('admin/create')
  @UseGuards(PilotAdminGuard)
  @ApiOperation({ summary: 'Latest vaults created from the form, with their progress (admin)' })
  creates(): Promise<DeployView[]> {
    return this.creator.list();
  }

  @Post('admin/create')
  @UseGuards(PilotAdminGuard)
  @ApiOperation({ summary: 'Create a vault: deploy, first funding and registration, in the background (preprod)' })
  create(@Body() body: CreateVaultInput, @PilotAdmin() who: string): Promise<DeployView> {
    return this.creator.create(body, who);
  }

  @Get('admin/create/:id')
  @UseGuards(PilotAdminGuard)
  @ApiOperation({ summary: 'Progress of one vault being created (admin)' })
  createStatus(@Param('id', ParseUUIDPipe) id: string): Promise<DeployView> {
    return this.creator.get(id);
  }

  @Post('admin/create/:id/continue')
  @UseGuards(PilotAdminGuard)
  @ApiOperation({ summary: 'Go on with a vault that stopped half way (admin)' })
  continueCreate(@Param('id', ParseUUIDPipe) id: string): Promise<DeployView> {
    return this.creator.resume(id);
  }

  @Get('adoption')
  @UseGuards(PilotAdminGuard)
  @ApiOperation({ summary: 'Catalyst adoption counter: counted fees per integration and epoch (all vaults)' })
  getAdoption(): Promise<AdoptionReport> {
    return this.adoption.report();
  }

  @Get('prices')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({ summary: 'Pyth Pro prices of every listed vault asset, plus ADA/USD' })
  async getPrices(): Promise<DisplayPrice[]> {
    const feeds = new Set<number>([PYTH_FEED.ADA_USD]);
    for (const v of await this.registry.list()) for (const a of v.assets) feeds.add(a.feedId);
    return this.pyth.getDisplayPrices([...feeds].sort((a, b) => a - b));
  }

  @Get('assets')
  @ApiOperation({ summary: 'Curated RWA assets and templates the factory can deploy' })
  assets(): { assets: Record<string, unknown>[]; templates: string[]; baskets: Record<string, unknown>[] } {
    return {
      assets: Object.values(RWA_ASSETS).map(a => ({
        id: a.id,
        label: a.label,
        feedId: a.feedId,
        feedUnit: a.feedUnit,
        strategies: a.strategies,
        template: a.template,
        mainnetReady: a.dueDiligence === 'done' && !!a.mainnet,
      })),
      templates: [...Object.keys(VAULT_TEMPLATES), BASKET_TEMPLATE],
      baskets: Object.values(BASKETS).map(b => ({
        id: b.id,
        label: b.label,
        assets: b.assets,
        maxWeightsPct: b.maxWeightsBps.map(w => Number(w) / 100),
        strategies: b.strategies,
      })),
    };
  }

  @Get('vaults')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({ summary: 'Listed vaults (registry only, no chain reads)' })
  async vaults(): Promise<Record<string, unknown>[]> {
    return (await this.registry.list()).map(publicRef);
  }

  @Get('admin/health')
  @UseGuards(PilotAdminGuard)
  @ApiOperation({ summary: 'Monitor results per vault (also alerted to Slack); ?refresh=1 runs a check now' })
  async health(@Query('refresh') refresh?: string): Promise<VaultHealth[]> {
    return refresh === '1' ? this.monitor.check() : this.monitor.health();
  }

  @Post('admin/backfill')
  @UseGuards(PilotAdminGuard)
  @ApiOperation({
    summary:
      'Fill stored price history from Pyth Pro (hourly closes); default: macro signals + live vault feeds, 35 days',
  })
  async backfill(@Body() body: BackfillBody): Promise<BackfillResult[]> {
    const feeds = new Set<number>(body.feeds?.length ? body.feeds : [...MACRO_FEEDS]);
    if (!body.feeds?.length) for (const v of await this.registry.live()) for (const a of v.assets) feeds.add(a.feedId);
    return this.history.backfill([...feeds], body.days ?? 35);
  }

  @Get('admin/vaults')
  @UseGuards(PilotAdminGuard)
  @ApiOperation({ summary: 'Every registered vault, any status (admin)' })
  async allVaults(): Promise<Record<string, unknown>[]> {
    return (await this.registry.list(true)).map(publicRef);
  }

  @Post('admin/vaults')
  @UseGuards(PilotAdminGuard)
  @ApiOperation({ summary: 'Register a deployed vault; its datum is checked against the asset registry (admin)' })
  async register(@Body() body: RegisterBody): Promise<Record<string, unknown>> {
    const v = await this.registry.register(body);
    // Starting mandate for the strategy, AI off until an admin reviews it.
    const mandate = await this.gov.ensureDefaultMandate(v).catch(() => null);
    return { ...publicRef(v), defaultMandateVersion: mandate?.version ?? null };
  }

  @Patch('admin/vaults/:vault/status')
  @UseGuards(PilotAdminGuard)
  @ApiOperation({ summary: 'active (listed) / hidden (by link) / retired (read only) (admin)' })
  async setStatus(@Param('vault') key: string, @Body() body: StatusBody): Promise<Record<string, unknown>> {
    return publicRef(await this.registry.setStatus(key, body.status));
  }

  @Post('admin/vaults/:vault/weight-caps')
  @UseGuards(PilotAdminGuard)
  @ApiOperation({ summary: 'Basket vaults: set the on-chain weight caps (admin config, any 0..100%) (admin)' })
  async setWeightCaps(
    @Param('vault') key: string,
    @Body() body: WeightCapsBody
  ): Promise<{ txHash: string; validToMs: number }> {
    const v = await this.registry.get(key);
    try {
      return await this.adminTx.setBasketWeightCaps(v, body.capsPct ?? []);
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : String(err));
    }
  }

  @Get('vaults/:vault')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({ summary: 'One vault: registry entry, treasury, NAV from Pyth, VT price' })
  async getVault(@Param('vault') key: string): Promise<Record<string, unknown>> {
    const v = await this.registry.get(key);
    return { ...publicRef(v), ...jsonSafe(await this.vault.viewAny(v)) };
  }

  @Post('vaults/:vault/buy')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Build an unsigned buy tx (USDCx -> VT) for the user wallet' })
  async buy(@Param('vault') key: string, @Body() body: TradeBody): Promise<Jsonify<BuiltTx<BuyQuote>>> {
    const v = await this.registry.tradable(key);
    return jsonSafe(await this.vault.buildBuy(v, body.address, parseAmount(body.amount)));
  }

  @Post('vaults/:vault/redeem')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Build an unsigned redeem tx (VT -> USDCx) for the user wallet' })
  async redeem(@Param('vault') key: string, @Body() body: TradeBody): Promise<Jsonify<BuiltTx<RedeemQuote>>> {
    // Redeem stays open on retired vaults: holders must always be able to exit.
    const v = await this.registry.get(key);
    return jsonSafe(await this.vault.buildRedeem(v, body.address, parseAmount(body.amount)));
  }

  @Post('vaults/:vault/redeem-in-kind')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Basket vaults: build an unsigned tx that burns VT for a share of every asset (no price)' })
  async redeemInKind(
    @Param('vault') key: string,
    @Body() body: TradeBody
  ): Promise<Jsonify<{ txCbor: string; quote: InKindQuote; validToMs: number }>> {
    // Open on retired and paused vaults: this is the exit that must always work.
    const v = await this.registry.get(key);
    return jsonSafe(await this.vault.buildRedeemInKind(v, body.address, parseAmount(body.amount)));
  }

  @Get('tx/:hash')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'Status of a submitted pilot tx: confirmed, pending, or expired (safe to retry)' })
  txStatus(@Param('hash') hash: string, @Query('validTo') validTo: string): Promise<{ status: PilotTxStatus }> {
    return this.vault.txStatus(hash, Number(validTo));
  }

  @Post('vaults/:vault/assemble')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: "Attach the wallet signature; returns the signed tx for the wallet's own submitTx" })
  async assemble(@Param('vault') key: string, @Body() body: SubmitBody): Promise<{ txCbor: string; txHash: string }> {
    const v = await this.registry.get(key);
    return this.vault.assemble(v, body.txCbor, body.witness);
  }

  @Post('vaults/:vault/submit')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Attach the wallet signature and submit a tx of this vault' })
  async submit(@Param('vault') key: string, @Body() body: SubmitBody): Promise<{ txHash: string }> {
    const v = await this.registry.get(key);
    return this.vault.submit(v, body.txCbor, body.witness);
  }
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
