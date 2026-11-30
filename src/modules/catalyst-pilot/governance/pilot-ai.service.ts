import { Injectable } from '@nestjs/common';

import { VaultView } from '../vault/pilot-vault.service';

import { MAX_FEE_BPS, isPaused } from './pilot-admin-tx.service';
import { PilotAction, PilotStrategy } from './pilot-governance.entities';

import { OpenAiClient } from '@/modules/ai/openai.client';

export interface AiDecision {
  action: PilotAction | null;
  rationale: string;
}

const SCHEMA = {
  name: 'pilot_vault_decision',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'fee_bps', 'rationale'],
    properties: {
      action: { type: 'string', enum: ['none', 'pause', 'unpause', 'set_fee'] },
      fee_bps: { type: ['integer', 'null'], description: 'Only for set_fee: new fee in basis points' },
      rationale: { type: 'string', description: 'One or two sentences for token holders' },
    },
  },
};

/**
 * Asks the model for at most one action inside the vault mandate. The answer is validated
 * against the strategy (permitted actions, fee limits); anything outside it becomes "none".
 * The AI never executes: proposals go to a holder vote first.
 */
@Injectable()
export class PilotAiService {
  constructor(private readonly openai: OpenAiClient) {}

  async decide(strategy: PilotStrategy, vault: VaultView, silverMovePct: number | null): Promise<AiDecision> {
    const turn = await this.openai.createChatTurn({
      jsonSchema: SCHEMA,
      messages: [
        {
          role: 'system',
          content:
            'You manage a silver-backed vault on Cardano within a mandate set by its token holders. ' +
            'Propose at most one action, only from the permitted list and within the limits. ' +
            'Prefer "none" unless the data clearly justifies a change. Never invent data.',
        },
        {
          role: 'user',
          content: JSON.stringify({
            mandate: {
              objectives: strategy.objectives,
              permitted_actions: strategy.permitted_actions,
              limits: strategy.limits,
            },
            vault: {
              paused: isPaused(vault.state),
              fee_bps: Number(vault.state.feeBps),
              nav_usd: vault.navUsd,
              silver_usd_per_oz: vault.xagUsd,
              usdcx_reserve_pct: vault.navUsd > 0 ? (Number(vault.usdcxHeld) / 1e6 / vault.navUsd) * 100 : 0,
              market_session: vault.marketSession ?? 'unknown',
              silver_move_since_last_proposal_pct: silverMovePct,
            },
          }),
        },
      ],
    });
    return validateDecision(strategy, JSON.parse(turn.content ?? '{}'), vault);
  }
}

/** Keeps only actions the mandate allows and that change something. */
export function validateDecision(
  strategy: PilotStrategy,
  raw: { action?: string; fee_bps?: number | null; rationale?: string },
  vault: Pick<VaultView, 'state'>
): AiDecision {
  const rationale = String(raw.rationale ?? '').slice(0, 1000) || 'No rationale given.';
  const none = (why?: string): AiDecision => ({ action: null, rationale: why ? `${rationale} (${why})` : rationale });
  const type = raw.action;
  if (!type || type === 'none') return none();
  if (!strategy.permitted_actions.includes(type as PilotAction['type'])) return none(`action ${type} not permitted`);

  const paused = isPaused(vault.state);
  if (type === 'pause') return paused ? none('already paused') : { action: { type: 'pause' }, rationale };
  if (type === 'unpause') return paused ? { action: { type: 'unpause' }, rationale } : none('not paused');

  const fee = Number(raw.fee_bps);
  const max = Math.min(strategy.limits.maxFeeBps, MAX_FEE_BPS);
  if (!Number.isInteger(fee) || fee < strategy.limits.minFeeBps || fee > max)
    return none(`fee ${raw.fee_bps} outside limits`);
  if (BigInt(fee) === vault.state.feeBps) return none('fee unchanged');
  return { action: { type: 'set_fee', feeBps: fee }, rationale };
}
