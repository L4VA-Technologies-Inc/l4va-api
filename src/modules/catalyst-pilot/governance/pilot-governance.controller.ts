import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import { PilotConfigService } from '../pilot-config.service';
import { PYTH_FEED } from '../pilot.constants';

import { PilotAction, PilotProposal } from './pilot-governance.entities';
import { PilotGovernanceService } from './pilot-governance.service';
import { PILOT_KIND, pythFeedKey } from './pilot-snapshot.service';

import { AiDecisionLog } from '@/modules/ai-governance/ai-governance.entities';
import { AiGovernanceService, MandateInput, RunResult } from '@/modules/ai-governance/ai-governance.service';
import { MandateView } from '@/modules/ai-governance/ai-governance.types';
import { MarketDataService, PricePoint } from '@/modules/ai-governance/market-data.service';
import { AdminGuard } from '@/modules/auth/admin.guard';
import { AuthGuard } from '@/modules/auth/auth.guard';

class VoteBody {
  support: boolean;
}

class AdminProposalBody {
  action: PilotAction;
  rationale: string;
}

const MAX_HISTORY_HOURS = 24 * 90;

@ApiTags('Catalyst Pilot')
@Controller('catalyst-pilot')
export class PilotGovernanceController {
  constructor(
    private readonly gov: PilotGovernanceService,
    private readonly ai: AiGovernanceService,
    private readonly market: MarketDataService,
    private readonly cfg: PilotConfigService
  ) {}

  @Get('mandate')
  @ApiOperation({ summary: 'Pilot vault mandate in force: objectives, rules, limits, permitted actions' })
  getMandate(): Promise<MandateView | null> {
    return this.gov.getMandate();
  }

  @Get('mandate/versions')
  @ApiOperation({ summary: 'Every version of the mandate, newest first' })
  versions(): ReturnType<PilotGovernanceService['mandateVersions']> {
    return this.gov.mandateVersions();
  }

  @Put('mandate')
  @UseGuards(AdminGuard)
  @ApiOperation({ summary: 'Save a new mandate version (admin)' })
  setMandate(@Body() body: MandateInput): Promise<MandateView> {
    return this.gov.saveMandate(body, 'admin');
  }

  @Get('decisions')
  @ApiOperation({ summary: 'AI decision log: what the AI saw, answered and why' })
  decisions(@Query('limit') limit?: string): Promise<AiDecisionLog[]> {
    return this.ai.decisionLog(PILOT_KIND, this.cfg.vaultScriptHash, Number(limit) || 50);
  }

  @Get('prices/history')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'Stored XAG/USD samples (5 min) for the chart' })
  async history(@Query('hours') hours?: string): Promise<PricePoint[]> {
    const h = Math.min(Math.max(Number(hours) || 168, 1), MAX_HISTORY_HOURS);
    const points = await this.market.history(pythFeedKey(PYTH_FEED.XAG_USD), Date.now() - h * 3_600_000);
    // At most ~500 points: keep every n-th sample.
    const step = Math.max(1, Math.ceil(points.length / 500));
    return points.filter((_, i) => i % step === 0 || i === points.length - 1);
  }

  @Get('proposals')
  @ApiOperation({ summary: 'Pilot vault proposals (AI or admin) with vote totals' })
  proposals(): Promise<PilotProposal[]> {
    return this.gov.list();
  }

  @Post('proposals/ai')
  @UseGuards(AdminGuard)
  @ApiOperation({ summary: 'Run the AI against the mandate now; opens a proposal if it suggests an action' })
  aiPropose(): Promise<RunResult> {
    return this.gov.aiPropose();
  }

  @Post('proposals')
  @UseGuards(AdminGuard)
  @ApiOperation({ summary: 'Open a proposal manually (admin)' })
  adminPropose(@Body() body: AdminProposalBody): Promise<PilotProposal> {
    return this.gov.adminPropose(body.action, body.rationale);
  }

  @Post('proposals/:id/vote')
  @UseGuards(AuthGuard)
  @ApiOperation({ summary: 'Vote with the VT held by the connected stake key (team wallets excluded)' })
  vote(
    @Req() req: { user: { sub: string } },
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: VoteBody
  ): Promise<PilotProposal> {
    return this.gov.vote(req.user.sub, id, body.support === true);
  }
}
