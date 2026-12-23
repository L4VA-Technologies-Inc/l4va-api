import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsBoolean, IsObject, IsString } from 'class-validator';

import { PilotAdminGuard } from '../pilot-admin.guard';
import { PilotEnabledGuard } from '../pilot-enabled';
import { PilotVaultRegistryService } from '../registry/pilot-vault-registry.service';

import { PilotAction, PilotProposal } from './pilot-governance.entities';
import { PilotGovernanceService } from './pilot-governance.service';
import { PILOT_KIND, pythFeedKey } from './pilot-snapshot.service';

import { AiDecisionLog } from '@/modules/ai-governance/ai-governance.entities';
import {
  AiGovernanceService,
  macroInputs,
  MandateInput,
  RunResult,
} from '@/modules/ai-governance/ai-governance.service';
import { MandateView, RegimeRule, RegimeStatus } from '@/modules/ai-governance/ai-governance.types';
import { MarketDataService, PricePoint } from '@/modules/ai-governance/market-data.service';
import { regimeStatus } from '@/modules/ai-governance/trigger-engine';
import { AuthGuard } from '@/modules/auth/auth.guard';

// The API's ValidationPipe drops body fields without a decorator: every field needs one.

class VoteBody {
  @IsBoolean()
  support: boolean;
}

class AdminProposalBody {
  @IsObject()
  action: PilotAction;
  @IsString()
  rationale: string;
}

const MAX_HISTORY_HOURS = 24 * 90;

@ApiTags('Catalyst Pilot')
@Controller('catalyst-pilot/vaults/:vault')
@UseGuards(PilotEnabledGuard)
export class PilotGovernanceController {
  constructor(
    private readonly gov: PilotGovernanceService,
    private readonly ai: AiGovernanceService,
    private readonly market: MarketDataService,
    private readonly registry: PilotVaultRegistryService
  ) {}

  @Get('mandate')
  @ApiOperation({ summary: 'Vault mandate in force: objectives, rules, limits, permitted actions' })
  async getMandate(@Param('vault') key: string): Promise<MandateView | null> {
    return this.gov.getMandate(await this.registry.get(key));
  }

  @Get('regime')
  @ApiOperation({ summary: 'Current regime, its signals and target weights; null when the mandate has no regime rule' })
  async regime(@Param('vault') key: string): Promise<{ regime: RegimeStatus | null }> {
    const mandate = await this.gov.getMandate(await this.registry.get(key));
    const rule = mandate?.rules.find((r): r is RegimeRule => r.type === 'regime');
    if (!rule) return { regime: null };
    const view = await this.market.view('', 0, [], Date.now(), macroInputs([rule]));
    return { regime: regimeStatus(rule, view) };
  }

  @Get('mandate/versions')
  @ApiOperation({ summary: 'Every version of the mandate, newest first' })
  async versions(@Param('vault') key: string): Promise<Awaited<ReturnType<PilotGovernanceService['mandateVersions']>>> {
    return this.gov.mandateVersions(await this.registry.get(key));
  }

  @Put('mandate')
  @UseGuards(PilotAdminGuard)
  @ApiOperation({
    summary:
      'Propose a new mandate (admin). With outside holders it goes to a holder vote and applies only if it passes; before that it applies directly',
  })
  async setMandate(
    @Param('vault') key: string,
    @Body() body: MandateInput & { rationale?: string }
  ): Promise<{ mandate?: MandateView; proposal?: PilotProposal }> {
    const { rationale, ...input } = body;
    return this.gov.saveMandate(await this.registry.get(key), input as MandateInput, 'admin', rationale);
  }

  @Get('decisions')
  @ApiOperation({ summary: 'AI decision log: what the AI saw, answered and why' })
  async decisions(@Param('vault') key: string, @Query('limit') limit?: string): Promise<AiDecisionLog[]> {
    const v = await this.registry.get(key);
    return this.ai.decisionLog(PILOT_KIND, v.scriptHash, Number(limit) || 50);
  }

  @Get('prices/history')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: "Stored samples (5 min) of the vault asset's Pyth feed, for the chart" })
  async history(@Param('vault') key: string, @Query('hours') hours?: string): Promise<PricePoint[]> {
    const v = await this.registry.get(key);
    const h = Math.min(Math.max(Number(hours) || 168, 1), MAX_HISTORY_HOURS);
    const points = await this.market.history(pythFeedKey(v.asset.feedId), Date.now() - h * 3_600_000);
    // At most ~500 points: keep every n-th sample.
    const step = Math.max(1, Math.ceil(points.length / 500));
    return points.filter((_, i) => i % step === 0 || i === points.length - 1);
  }

  @Get('proposals')
  @ApiOperation({ summary: 'Vault proposals (AI or admin) with vote totals' })
  async proposals(@Param('vault') key: string): Promise<PilotProposal[]> {
    return this.gov.list(await this.registry.get(key));
  }

  @Post('proposals/ai')
  @UseGuards(PilotAdminGuard)
  @ApiOperation({ summary: 'Run the AI against the mandate now; opens a proposal if it suggests an action' })
  async aiPropose(@Param('vault') key: string): Promise<RunResult> {
    return this.gov.aiPropose(await this.registry.get(key));
  }

  @Post('proposals')
  @UseGuards(PilotAdminGuard)
  @ApiOperation({ summary: 'Open a proposal manually (admin)' })
  async adminPropose(@Param('vault') key: string, @Body() body: AdminProposalBody): Promise<PilotProposal> {
    return this.gov.adminPropose(await this.registry.get(key), body.action, body.rationale);
  }

  @Post('proposals/:id/vote')
  @UseGuards(AuthGuard)
  @ApiOperation({ summary: 'Vote with the VT held by the connected stake key (team wallets excluded)' })
  vote(
    @Req() req: { user: { sub: string } },
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: VoteBody
  ): Promise<PilotProposal> {
    // The proposal row knows its vault; the :vault segment is only for URL shape.
    return this.gov.vote(req.user.sub, id, body.support === true);
  }
}
