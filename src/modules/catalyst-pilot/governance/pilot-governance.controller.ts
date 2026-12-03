import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { PilotAction, PilotProposal, PilotStrategy } from './pilot-governance.entities';
import { PilotGovernanceService, StrategyInput } from './pilot-governance.service';

import { AdminGuard } from '@/modules/auth/admin.guard';
import { AuthGuard } from '@/modules/auth/auth.guard';

class VoteBody {
  support: boolean;
}

class AdminProposalBody {
  action: PilotAction;
  rationale: string;
}

@ApiTags('Catalyst Pilot')
@Controller('catalyst-pilot')
export class PilotGovernanceController {
  constructor(private readonly gov: PilotGovernanceService) {}

  @Get('strategy')
  @ApiOperation({ summary: 'Pilot vault mandate: objectives, limits, permitted actions' })
  getStrategy(): Promise<PilotStrategy | null> {
    return this.gov.getStrategy();
  }

  @Put('strategy')
  @UseGuards(AdminGuard)
  @ApiOperation({ summary: 'Set the pilot vault mandate (admin)' })
  setStrategy(@Body() body: StrategyInput): Promise<PilotStrategy> {
    return this.gov.upsertStrategy(body);
  }

  @Get('proposals')
  @ApiOperation({ summary: 'Pilot vault proposals (AI or admin) with vote totals' })
  proposals(): Promise<PilotProposal[]> {
    return this.gov.list();
  }

  @Post('proposals/ai')
  @UseGuards(AdminGuard)
  @ApiOperation({ summary: 'Run the AI against the mandate; opens a proposal if it suggests an action' })
  aiPropose(): Promise<{ proposal: PilotProposal | null; rationale: string }> {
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
  @ApiOperation({ summary: 'Vote with the VT held by the connected stake key' })
  vote(
    @Req() req: { user: { sub: string } },
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: VoteBody
  ): Promise<PilotProposal> {
    return this.gov.vote(req.user.sub, id, body.support === true);
  }
}
