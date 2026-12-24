import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { ActionSpec, AiAction, MandateView, MarketView, Trigger, VaultSnapshot } from './ai-governance.types';

import { OpenAiClient, ReasoningEffort } from '@/modules/ai/openai.client';

export interface AiAnswer {
  action: AiAction | null;
  rationale: string;
  raw: unknown;
}

/**
 * Vault and market as the model sees them (pure). Times are given as "hours ago": models misread
 * raw timestamps. A basket has no single price, so it gets one entry per asset instead.
 */
export function vaultFacts(s: VaultSnapshot, m: MarketView, nowMs: number): { vault: object; market: object } {
  const { lastTradeAtMs, assetPrice, lotUsd, priceFeed, ...rest } = s;
  const prices = (x: Pick<MarketView, 'price' | 'changePct'>): object => ({
    price: x.price,
    change_24h_pct: x.changePct(24),
    change_7d_pct: x.changePct(168),
  });
  return {
    vault: {
      ...rest,
      ...(s.assets ? {} : { assetPrice, lotUsd, priceFeed }),
      hoursSinceLastTrade: lastTradeAtMs === null ? null : Math.round((nowMs - lastTradeAtMs) / 360_000) / 10,
    },
    market: s.assets ? { assets: Object.fromEntries((m.assets ?? []).map(a => [a.key, prices(a)])) } : prices(m),
  };
}

/**
 * Asks the model for at most one action from the adapter's catalog. The model
 * never executes anything: the answer is validated by the adapter, then voted on.
 */
@Injectable()
export class AiDeciderService {
  private readonly model: string;
  private readonly effort: ReasoningEffort;
  private readonly maxOutputTokens: number;

  constructor(
    private readonly openai: OpenAiClient,
    config: ConfigService
  ) {
    // Separate from the chat assistant's model (OPENAI_CHAT_MODEL).
    this.model = config.get<string>('AI_GOVERNANCE_MODEL') || 'gpt-6.2-sol';
    this.effort = config.get<ReasoningEffort>('AI_GOVERNANCE_REASONING_EFFORT') || 'medium';
    this.maxOutputTokens = Number(config.get<string>('AI_GOVERNANCE_MAX_OUTPUT_TOKENS') || '16000');
  }

  async decide(p: {
    mandate: MandateView;
    snapshot: VaultSnapshot;
    market: MarketView;
    triggers: Trigger[];
    catalog: ActionSpec[];
  }): Promise<AiAnswer> {
    const types = p.catalog.map(a => a.type);
    const schema = {
      name: 'vault_decision',
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['action', 'side', 'amount_usd', 'fee_bps', 'hours', 'rule_id', 'rationale'],
        properties: {
          action: { type: 'string', enum: ['none', ...types] },
          side: { type: ['string', 'null'], enum: ['buy', 'sell', null] },
          amount_usd: { type: ['number', 'null'], description: 'Trade size in USD (rebalance only)' },
          fee_bps: { type: ['integer', 'null'], description: 'New fee in basis points (set_fee only)' },
          hours: { type: ['integer', 'null'], description: 'Pause length in hours (pause only)' },
          rule_id: { type: ['string', 'null'], description: 'The trigger this acts on, if any' },
          rationale: { type: 'string', description: 'Two or three plain sentences for token holders' },
        },
      },
    };
    const turn = await this.openai.createChatTurn({
      model: this.model,
      reasoningEffort: this.effort,
      maxOutputTokens: this.maxOutputTokens,
      jsonSchema: schema,
      messages: [
        {
          role: 'system',
          content:
            'You manage a tokenised vault within a mandate set for its token holders. ' +
            'Propose at most one action from the catalog, within the limits. Token holders vote on it. ' +
            'When a trigger fired, either act on it with a size no larger than its maxTradeUsd, or answer "none" and say why. ' +
            'Without a trigger, prefer "none" unless the data clearly calls for a pause or fee change. ' +
            'Use only the numbers given; never invent data. Write the rationale for non-experts.',
        },
        {
          role: 'user',
          content: JSON.stringify({
            mandate: {
              objectives: p.mandate.objectives,
              rules: p.mandate.rules,
              limits: p.mandate.limits,
            },
            ...vaultFacts(p.snapshot, p.market, Date.now()),
            triggers: p.triggers,
            catalog: p.catalog,
          }),
        },
      ],
    });
    const raw = JSON.parse(turn.content ?? '{}') as {
      action?: string;
      side?: 'buy' | 'sell' | null;
      amount_usd?: number | null;
      fee_bps?: number | null;
      hours?: number | null;
      rule_id?: string | null;
      rationale?: string;
    };
    const rationale = String(raw.rationale ?? '').slice(0, 1500) || 'No rationale given.';
    if (!raw.action || raw.action === 'none' || !types.includes(raw.action)) return { action: null, rationale, raw };
    return {
      action: {
        type: raw.action,
        side: raw.side ?? undefined,
        amountUsd: raw.amount_usd ?? undefined,
        feeBps: raw.fee_bps ?? undefined,
        hours: raw.hours ?? undefined,
        ruleId: raw.rule_id ?? undefined,
      },
      rationale,
      raw,
    };
  }
}
