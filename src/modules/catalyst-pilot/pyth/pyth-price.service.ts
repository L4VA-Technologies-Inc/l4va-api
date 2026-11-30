import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

import { PilotConfigService } from '../pilot-config.service';
import { PYTH_FEED, PYTH_PRO_REST_URL } from '../pilot.constants';

export type PythChannel = 'real_time' | 'fixed_rate@50ms' | 'fixed_rate@200ms' | 'fixed_rate@1000ms';

export interface ParsedFeed {
  priceFeedId: number;
  price?: string;
  exponent?: number;
  confidence?: string | number;
  marketSession?: string;
}

export interface PythLatest {
  timestampUs: bigint;
  feeds: ParsedFeed[];
  /** Signed update in the "solana" format (hex), to put in the Pyth withdraw redeemer. */
  signedUpdateHex: string;
}

export interface DisplayPrice {
  feedId: number;
  price: number;
  marketSession?: string;
  timestampMs: number;
}

/** Max age of an off-chain price we are willing to show or build a tx with. */
const MAX_STALENESS_MS = 30_000;
const CACHE_MS = 2_000;

/**
 * Pyth Pro over REST (no SDK: the lazer SDK requires Node 24, the API runs 22).
 * GET {base}/{channel}/price?... with Authorization: Bearer <token>.
 */
@Injectable()
export class PythPriceService {
  private readonly logger = new Logger(PythPriceService.name);

  /** Short cache so page views do not each spend a Pyth request. */
  private cache = new Map<string, { at: number; value: Promise<PythLatest> }>();

  constructor(private readonly cfg: PilotConfigService) {}

  /** Signed update for on-chain use + parsed values, for the pilot feeds. */
  async getLatest(
    feedIds: number[] = [PYTH_FEED.XAG_USD, PYTH_FEED.ADA_USD],
    channel: PythChannel = 'fixed_rate@1000ms'
  ): Promise<PythLatest> {
    const key = `${channel}:${feedIds.join(',')}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
    const value = this.fetchLatest(feedIds, channel);
    this.cache.set(key, { at: Date.now(), value });
    value.catch(() => this.cache.delete(key));
    return value;
  }

  private async fetchLatest(feedIds: number[], channel: PythChannel): Promise<PythLatest> {
    const token = this.cfg.pythToken;
    if (!token) throw new ServiceUnavailableException('PYTH_PRO_ACCESS_TOKEN is not configured');

    const qs = new URLSearchParams();
    feedIds.forEach(id => qs.append('priceFeedIds', String(id)));
    // Only what the validator reads, to keep the update (and tx cost) small.
    // The validator requires marketSession and feedUpdateTimestamp.
    ['price', 'exponent', 'confidence', 'marketSession', 'feedUpdateTimestamp'].forEach(p =>
      qs.append('properties', p)
    );
    qs.append('formats', 'solana');
    qs.set('jsonBinaryEncoding', 'hex');
    qs.set('parsed', 'true');

    const res = await fetch(`${PYTH_PRO_REST_URL}/${channel}/price?${qs}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
    if (!res.ok) {
      this.logger.warn(`Pyth Pro request failed: ${res.status}`);
      throw new ServiceUnavailableException(`Pyth Pro request failed: ${res.status}`);
    }
    const body = (await res.json()) as {
      parsed?: { timestampUs: string; priceFeeds: ParsedFeed[] };
      solana?: { data: string };
    };
    if (!body.parsed || !body.solana?.data) throw new ServiceUnavailableException('Pyth Pro response is missing data');

    const latest: PythLatest = {
      timestampUs: BigInt(body.parsed.timestampUs),
      feeds: body.parsed.priceFeeds,
      signedUpdateHex: body.solana.data,
    };
    this.assertFresh(latest);
    return latest;
  }

  /** Human-readable prices for UI / AI. */
  async getDisplayPrices(feedIds?: number[]): Promise<DisplayPrice[]> {
    const latest = await this.getLatest(feedIds);
    return toDisplay(latest);
  }

  private assertFresh(latest: PythLatest): void {
    const ageMs = Date.now() - Number(latest.timestampUs / 1000n);
    if (ageMs > MAX_STALENESS_MS) {
      throw new ServiceUnavailableException(`Pyth price is stale (${Math.round(ageMs / 1000)}s old)`);
    }
  }
}

export function toDisplay(latest: PythLatest): DisplayPrice[] {
  const ts = Number(latest.timestampUs / 1000n);
  return latest.feeds
    .filter(f => f.price !== undefined && f.exponent !== undefined)
    .map(f => ({
      feedId: f.priceFeedId,
      price: Number(f.price) * 10 ** (f.exponent as number),
      marketSession: f.marketSession,
      timestampMs: ts,
    }));
}
