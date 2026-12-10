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

/** Stored price history (filled by each adapter's sampler) and window maths. */
@Injectable()
export class MarketDataService {
  constructor(@InjectRepository(AiMarketPrice) private readonly prices: Repository<AiMarketPrice>) {}

  async record(feed: string, price: number, sampledAt: Date, confidence?: number, session?: string): Promise<void> {
    // One row per feed and publisher time: re-sampling an unchanged price is a no-op.
    const exists = await this.prices.exist({ where: { feed, sampled_at: sampledAt } });
    if (exists) return;
    await this.prices.insert({
      feed,
      price: String(price),
      confidence: confidence === undefined ? null : String(confidence),
      market_session: session ?? null,
      sampled_at: sampledAt,
    });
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
  async priceAt(feed: string, atMs: number): Promise<number | null> {
    const row = await this.prices.findOne({
      where: { feed, sampled_at: LessThanOrEqual(new Date(atMs)) },
      order: { sampled_at: 'DESC' },
    });
    if (!row || atMs - row.sampled_at.getTime() > START_TOLERANCE_MS) return null;
    return Number(row.price);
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
  async view(feed: string, price: number, windowsHours: number[], nowMs = Date.now()): Promise<MarketView> {
    const changes = new Map<number, number | null>();
    for (const h of new Set(windowsHours)) {
      const start = await this.priceAt(feed, nowMs - h * 3_600_000);
      changes.set(h, start && start > 0 ? ((price - start) / start) * 100 : null);
    }
    return { price, changePct: h => changes.get(h) ?? null };
  }
}
