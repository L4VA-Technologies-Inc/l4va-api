import { Injectable, Logger } from '@nestjs/common';

import { pythFeedKey } from '../governance/pilot-snapshot.service';
import { PilotConfigService } from '../pilot-config.service';
import { PYTH_PRO_HISTORY_URL, PYTH_SYMBOL } from '../pilot.constants';

import { MarketDataService } from '@/modules/ai-governance/market-data.service';

/** TradingView-style history answer. */
interface TvHistory {
  s: 'ok' | 'no_data' | 'error';
  t?: number[];
  c?: number[];
  errmsg?: string;
}

export interface BackfillResult {
  feedId: number;
  symbol: string;
  candles: number;
  stored: number;
  from: string | null;
  to: string | null;
  error?: string;
}

const MAX_CANDLES = 500;

/**
 * Splits [from, to) into windows of at most `maxCandles` bars of `stepS` seconds (pure).
 */
export function historyWindows(
  fromS: number,
  toS: number,
  stepS: number,
  maxCandles = MAX_CANDLES
): [number, number][] {
  const out: [number, number][] = [];
  const span = stepS * maxCandles;
  for (let a = fromS; a < toS; a += span) out.push([a, Math.min(a + span, toS)]);
  return out;
}

/**
 * One-off fill of the stored price history (ai_market_price) from Pyth Pro's history API,
 * so rules with long windows (the macro regime: 30 days) work from day one instead of
 * after a month of sampling. Each hourly candle's close is stored at the candle's end.
 * Re-running is safe: a (feed, time) pair already stored is skipped.
 */
@Injectable()
export class PilotHistoryBackfill {
  private readonly logger = new Logger(PilotHistoryBackfill.name);

  constructor(
    private readonly cfg: PilotConfigService,
    private readonly market: MarketDataService
  ) {}

  async backfill(feedIds: number[], days: number, nowMs = Date.now()): Promise<BackfillResult[]> {
    const token = this.cfg.pythToken;
    if (!token) throw new Error('PYTH_PRO_ACCESS_TOKEN is not configured');
    if (!(days >= 1 && days <= 120)) throw new Error('days must be 1..120');
    const stepS = 3600;
    const toS = Math.floor(nowMs / 1000 / stepS) * stepS;
    const fromS = toS - days * 86_400;

    const results: BackfillResult[] = [];
    for (const feedId of feedIds) {
      const symbol = PYTH_SYMBOL[feedId];
      const r: BackfillResult = { feedId, symbol: symbol ?? '?', candles: 0, stored: 0, from: null, to: null };
      results.push(r);
      if (!symbol) {
        r.error = 'no Pyth symbol known for this feed';
        continue;
      }
      try {
        for (const [a, b] of historyWindows(fromS, toS, stepS)) {
          const bars = await this.fetch(token, symbol, a, b);
          for (const [t, close] of bars) {
            const at = (t + stepS) * 1000; // close of the bar = its end
            if (at > nowMs) continue;
            r.candles++;
            if (await this.market.record(pythFeedKey(feedId), close, new Date(at))) r.stored++;
            r.from ??= new Date(at).toISOString();
            r.to = new Date(at).toISOString();
          }
        }
      } catch (err) {
        r.error = err instanceof Error ? err.message : String(err);
      }
      this.logger.log(
        `backfill ${symbol}: ${r.stored} stored of ${r.candles} candles${r.error ? ` (${r.error})` : ''}`
      );
    }
    return results;
  }

  private async fetch(token: string, symbol: string, fromS: number, toS: number): Promise<[number, number][]> {
    const q = new URLSearchParams({ symbol, resolution: '60', from: String(fromS), to: String(toS) });
    const res = await fetch(`${PYTH_PRO_HISTORY_URL}/fixed_rate@200ms/history?${q}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`Pyth history ${res.status}`);
    const body = (await res.json()) as TvHistory;
    if (body.s === 'no_data') return [];
    if (body.s !== 'ok' || !body.t || !body.c) throw new Error(`Pyth history: ${body.errmsg ?? body.s}`);
    return body.t.map((t, i) => [t, Number(body.c![i])] as [number, number]).filter(([, c]) => Number.isFinite(c));
  }
}
