import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Between, LessThanOrEqual, MoreThanOrEqual, Repository } from 'typeorm';

import { AiMarketPrice } from './ai-governance.entities';
import { MarketView } from './ai-governance.types';

export interface PricePoint {
  t: number;
  price: number;
  session: string | null;
}

/** A sample older than the window start by at most this much still counts as the window start. */
const START_TOLERANCE_MS = 2 * 3_600_000;

/**
 * Macro feeds (DXY, yields, ETFs) do not trade at weekends / holidays: a window start or the
 * current value may fall back up to this far to the last session. Older = stale = no action.
 */
const MACRO_MAX_AGE_MS = 80 * 3_600_000;

/** Stored price history (filled by each adapter's sampler) and window maths. */
@Injectable()
export class MarketDataService {
  constructor(@InjectRepository(AiMarketPrice) private readonly prices: Repository<AiMarketPrice>) {}

  async record(feed: string, price: number, sampledAt: Date, confidence?: number, session?: string): Promise<boolean> {
    // One row per feed and publisher time: re-sampling an unchanged price is a no-op.
    const exists = await this.prices.exist({ where: { feed, sampled_at: sampledAt } });
    if (exists) return false;
    await this.prices.insert({
      feed,
      price: String(price),
      confidence: confidence === undefined ? null : String(confidence),
      market_session: session ?? null,
      sampled_at: sampledAt,
    });
    return true;
  }

  async history(feed: string, fromMs: number, toMs = Date.now()): Promise<PricePoint[]> {
    const rows = await this.prices.find({
      where: { feed, sampled_at: Between(new Date(fromMs), new Date(toMs)) },
      order: { sampled_at: 'ASC' },
      take: 20_000,
    });
    return rows.map(r => ({ t: r.sampled_at.getTime(), price: Number(r.price), session: r.market_session }));
  }

  /** Price at or just before `atMs`; null when the nearest older sample is too far back. */
  async priceAt(feed: string, atMs: number, toleranceMs = START_TOLERANCE_MS): Promise<number | null> {
    const row = await this.prices.findOne({
      where: { feed, sampled_at: LessThanOrEqual(new Date(atMs)) },
      order: { sampled_at: 'DESC' },
    });
    if (!row || atMs - row.sampled_at.getTime() > toleranceMs) return null;
    return Number(row.price);
  }

  /** Time of the newest stored sample of a feed, POSIX ms (null = never sampled). */
  async lastSampleAt(feed: string): Promise<number | null> {
    const row = await this.prices.findOne({ where: { feed }, order: { sampled_at: 'DESC' } });
    return row ? row.sampled_at.getTime() : null;
  }

  async firstSampleAt(feed: string): Promise<number | null> {
    const row = await this.prices.findOne({
      where: { feed, sampled_at: MoreThanOrEqual(new Date(0)) },
      order: { sampled_at: 'ASC' },
    });
    return row ? row.sampled_at.getTime() : null;
  }

  /**
   * Market view for the trigger engine: current price plus % change over any
   * window the mandate's rules use (null when history does not reach back).
   */
  async view(
    feed: string,
    price: number,
    windowsHours: number[],
    nowMs = Date.now(),
    macro: { feed: string; windowHours: number }[] = []
  ): Promise<MarketView> {
    const changes = new Map<number, number | null>();
    for (const h of new Set(windowsHours)) {
      const start = await this.priceAt(feed, nowMs - h * 3_600_000);
      changes.set(h, start && start > 0 ? ((price - start) / start) * 100 : null);
    }
    const macroChanges = new Map<string, number | null>();
    for (const m of macro) {
      const key = `${m.feed}|${m.windowHours}`;
      if (macroChanges.has(key)) continue;
      // Latest sample must be recent (macro feeds pause at weekends; the market guard covers those).
      const now = await this.priceAt(m.feed, nowMs, MACRO_MAX_AGE_MS);
      const start = await this.priceAt(m.feed, nowMs - m.windowHours * 3_600_000, MACRO_MAX_AGE_MS);
      macroChanges.set(key, now !== null && start && start > 0 ? ((now - start) / start) * 100 : null);
    }
    return {
      price,
      changePct: h => changes.get(h) ?? null,
      feedChangePct: (f, h) => macroChanges.get(`${f}|${h}`) ?? null,
    };
  }
}
