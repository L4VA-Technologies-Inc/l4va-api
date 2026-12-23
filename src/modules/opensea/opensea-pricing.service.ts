import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import NodeCache from 'node-cache';
import { isAddress, parseEther, zeroAddress, type Address } from 'viem';

import {
  OPENSEA_FEE_RECIPIENT,
  SEAPORT_1_6,
  type SeaportCriteriaResolverJson,
  type SeaportSignedOrderJson,
} from './seaport';

const OPENSEA_API = 'https://api.opensea.io/api/v2';
const DAY = 86_400;
/** Recent ETH sales needed before the market price is trusted for valuation. */
const MIN_SALES_FOR_PRICE = 5;
/**
 * Self-serve limits are 120 reads / 60 posts per minute, shared by every key on the account.
 * Stay under them on our side and retry a 429 instead of treating it as "no market data".
 */
const READS_PER_MINUTE = 100;
const POSTS_PER_MINUTE = 50;
const MAX_RETRIES = 3;

/** OpenSea did not answer (429 after retries, 5xx, network). Not the same as "no market data". */
export class OpenSeaUnavailableError extends Error {}

interface CollectionStats {
  floor: bigint | null;
  sales: bigint[];
}

export interface NftMarketData {
  /** Collection floor, wei. */
  floorWei: string | null;
  /** Median of recent sales (7–30 days), wei. */
  medianSaleWei: string | null;
  lastSaleWei: string | null;
  /** Best live offer for this token (token or collection offer), wei. */
  bestOfferWei: string | null;
  bestOfferHash: string | null;
  /** min(floor, median sales) × (1 − haircut). Null without a floor and enough recent sales. */
  conservativeWei: string | null;
  source: string;
}

/** Fees OpenSea applies to a collection's trades, in basis points of the price. */
export interface CollectionFees {
  marketplaceFeeBps: number;
  royaltyBps: number;
}

export interface OpenSeaFulfillment {
  order: SeaportSignedOrderJson;
  resolvers: SeaportCriteriaResolverJson[];
}

/**
 * NFT prices and orders from OpenSea (Robinhood Chain). Free API key, 5 min cache.
 *
 * Testnet has no OpenSea: every price comes from `EVM_TESTNET_NFT_PRICE_WEI` and there are no
 * OpenSea offers or listings (offers are made in the app instead).
 */
@Injectable()
export class OpenSeaPricingService {
  private readonly logger = new Logger(OpenSeaPricingService.name);
  private readonly cache = new NodeCache({ stdTTL: 300, checkperiod: 60 });
  private readonly apiKey: string | undefined;
  private readonly chain: string;
  private readonly haircutBps: bigint;
  private readonly testnetPriceWei: string | null;
  /** Start times of recent requests, per bucket (sliding one-minute window). */
  private readonly sent: Record<'GET' | 'POST', number[]> = { GET: [], POST: [] };
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(config: ConfigService) {
    this.apiKey = config.get<string>('OPENSEA_API_KEY') || undefined;
    this.chain = config.get<string>('OPENSEA_CHAIN') || 'robinhood';
    const haircut = BigInt(config.get<string>('NFT_PRICE_HAIRCUT_BPS') || '2000');
    if (haircut < 0n || haircut > 10_000n) throw new Error('NFT_PRICE_HAIRCUT_BPS must be within 0..10000');
    this.haircutBps = haircut;
    const isMainnet = Number(config.get('EVM_CHAIN_ID')) === 4663;
    const mock = config.get<string>('EVM_TESTNET_NFT_PRICE_WEI');
    this.testnetPriceWei = !isMainnet ? (mock ?? parseEther('0.01').toString()) : null;
  }

  get isMock(): boolean {
    return this.testnetPriceWei !== null;
  }

  /** Image URL OpenSea shows for one token, or null when unknown (testnet, no key, API error). */
  async getNftImageUrl(contract: string, tokenId: string): Promise<string | null> {
    if (this.isMock || !this.apiKey) return null;
    const key = `img:${contract.toLowerCase()}:${tokenId}`;
    const cached = this.cache.get<string | null>(key);
    if (cached !== undefined) return cached;
    try {
      const res = await this.get(`/chain/${this.chain}/contract/${contract}/nfts/${tokenId}`);
      const nft = res?.nft;
      const raw = nft?.image_url || nft?.display_image_url || null;
      const url = typeof raw === 'string' && raw.length > 0 ? raw : null;
      this.cache.set(key, url, 3600);
      return url;
    } catch (err) {
      this.logger.debug(`OpenSea image lookup ${contract}#${tokenId} failed: ${(err as Error).message}`);
      return null;
    }
  }

  /** Market data for one token, for valuation and for comparing offers. */
  async getMarket(contract: string, tokenId: string): Promise<NftMarketData> {
    if (this.testnetPriceWei !== null) {
      return {
        floorWei: this.testnetPriceWei,
        medianSaleWei: this.testnetPriceWei,
        lastSaleWei: null,
        bestOfferWei: null,
        bestOfferHash: null,
        conservativeWei: this.applyHaircut(BigInt(this.testnetPriceWei)).toString(),
        source: 'testnet-mock',
      };
    }
    const key = `market:${contract.toLowerCase()}:${tokenId}`;
    const hit = this.cache.get<NftMarketData>(key);
    if (hit) return hit;

    const slug = await this.getCollectionSlug(contract);
    const empty: NftMarketData = {
      floorWei: null,
      medianSaleWei: null,
      lastSaleWei: null,
      bestOfferWei: null,
      bestOfferHash: null,
      conservativeWei: null,
      source: 'opensea',
    };
    if (!slug) return empty;

    const [{ floor, sales }, best] = await Promise.all([
      this.getCollectionStats(slug),
      this.getBestOffer(slug, tokenId).catch(() => null),
    ]);
    const median = sales.length ? median_(sales) : null;
    // Valuation needs BOTH a floor and real trading: a floor alone is just someone's own listing,
    // and one or two sales are trivially wash-traded. Thin markets fall back to a manual price.
    const base =
      floor !== null && median !== null && sales.length >= MIN_SALES_FOR_PRICE
        ? floor < median
          ? floor
          : median
        : null;
    const data: NftMarketData = {
      floorWei: floor?.toString() ?? null,
      medianSaleWei: median?.toString() ?? null,
      lastSaleWei: sales[0]?.toString() ?? null,
      bestOfferWei: best?.priceWei ?? null,
      bestOfferHash: best?.orderHash ?? null,
      conservativeWei: base !== null ? this.applyHaircut(base).toString() : null,
      source: `opensea:${slug}`,
    };
    this.cache.set(key, data);
    return data;
  }

  /**
   * Conservative unit price (wei) for lock-time valuation, or null when the market is too thin.
   * Collection-level only (floor + sales), so a vault of many NFTs from one collection costs a
   * few requests, not three per token. Throws `OpenSeaUnavailableError` when OpenSea did not
   * answer, so the caller retries later instead of treating the NFT as unpriced.
   */
  async getConservativePriceWei(contract: string, _tokenId: string): Promise<{ wei: bigint; source: string } | null> {
    if (this.testnetPriceWei !== null) {
      return { wei: this.applyHaircut(BigInt(this.testnetPriceWei)), source: 'testnet-mock' };
    }
    const slug = await this.getCollectionSlug(contract);
    if (!slug) return null;
    const { floor, sales } = await this.getCollectionStats(slug);
    const median = sales.length ? median_(sales) : null;
    if (floor === null || median === null || sales.length < MIN_SALES_FOR_PRICE) return null;
    return { wei: this.applyHaircut(floor < median ? floor : median), source: `opensea:${slug}` };
  }

  /** Signed order + resolvers to fill an OpenSea offer as `fulfiller` (the adapter) for this token. */
  async getOfferFulfillment(
    orderHash: string,
    fulfiller: Address,
    nft: string,
    tokenId: string
  ): Promise<OpenSeaFulfillment> {
    const res = await this.post('/offers/fulfillment_data', {
      offer: { hash: orderHash, chain: this.chain, protocol_address: SEAPORT_1_6 },
      fulfiller: { address: fulfiller },
      consideration: { asset_contract_address: nft, token_id: tokenId },
    });
    return this.toFulfillment(res);
  }

  /** Signed listing to fill as `fulfiller` (the adapter). */
  async getListingFulfillment(orderHash: string, fulfiller: Address): Promise<OpenSeaFulfillment> {
    const res = await this.post('/listings/fulfillment_data', {
      listing: { hash: orderHash, chain: this.chain, protocol_address: SEAPORT_1_6 },
      fulfiller: { address: fulfiller },
    });
    return this.toFulfillment(res);
  }

  // ---------------------------------------------------------------------------

  /** OpenSea fee and creator royalties for the NFT's collection. Null on testnet or when unknown. */
  async getCollectionFees(contract: string): Promise<CollectionFees | null> {
    if (this.testnetPriceWei !== null) return null;
    const key = `fees:${contract.toLowerCase()}`;
    const hit = this.cache.get<CollectionFees>(key);
    if (hit) return hit;
    const slug = await this.getCollectionSlug(contract);
    if (!slug) return null;
    const res = await this.get(`/collections/${slug}`).catch(() => null);
    if (!Array.isArray(res?.fees)) return null;
    let marketplace = 0;
    let royalty = 0;
    for (const f of res.fees) {
      // `fee` is a percent (2.5 = 2.5%). Optional royalties are not charged by default.
      const bps = Math.round(Number(f?.fee) * 100);
      if (!Number.isFinite(bps) || bps <= 0) continue;
      const isOpenSea = String(f?.recipient ?? '').toLowerCase() === OPENSEA_FEE_RECIPIENT.toLowerCase();
      if (isOpenSea) marketplace += bps;
      else if (f?.required !== false) royalty += bps;
    }
    const fees = { marketplaceFeeBps: marketplace, royaltyBps: royalty };
    this.cache.set(key, fees, 3600);
    return fees;
  }

  /**
   * What an OpenSea listing of this collection must carry: the OpenSea fee plus every required
   * creator fee (`bps` of the price), and the zone that must approve each fill, if the collection
   * needs one. Null when unknown (or on testnet).
   */
  async getListingTerms(
    contract: string
  ): Promise<{ fees: { recipient: string; bps: number }[]; zone: Address | null } | null> {
    if (this.testnetPriceWei !== null) return null;
    const slug = await this.getCollectionSlug(contract);
    if (!slug) return null;
    const res = await this.get(`/collections/${slug}`).catch(() => null);
    if (!Array.isArray(res?.fees)) return null;
    const items: { recipient: string; bps: number }[] = [];
    for (const f of res.fees) {
      const bps = Math.round(Number(f?.fee) * 100);
      if (!Number.isFinite(bps) || bps <= 0 || !f?.recipient) continue;
      const isOpenSea = String(f.recipient).toLowerCase() === OPENSEA_FEE_RECIPIENT.toLowerCase();
      if (isOpenSea || f?.required !== false) items.push({ recipient: String(f.recipient), bps });
    }
    const zone = typeof res.required_zone === 'string' && isAddress(res.required_zone) ? res.required_zone : null;
    return { fees: items, zone: zone === zeroAddress ? null : zone };
  }

  /**
   * Posts a signed listing to OpenSea. The vault is a contract offerer (ERC-1271), so
   * `signature` is a placeholder the vault's `isValidSignature` accepts for the order digest.
   * Returns OpenSea's error text instead of throwing, so the caller can store it and retry.
   */
  async postListing(order: {
    parameters: Record<string, unknown>;
    signature: string;
  }): Promise<{ ok: true; orderHash: string | null } | { ok: false; error: string }> {
    if (!this.apiKey) return { ok: false, error: 'OPENSEA_API_KEY is not set' };
    await this.throttle('POST');
    try {
      const res = await fetch(`${OPENSEA_API}/orders/${this.chain}/seaport/listings`, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify({
          parameters: order.parameters,
          signature: order.signature,
          protocol_address: SEAPORT_1_6,
        }),
        signal: AbortSignal.timeout(20_000),
      });
      const text = await res.text();
      if (!res.ok) return { ok: false, error: `${res.status}: ${text.slice(0, 1000)}` };
      let hash: string | null = null;
      try {
        hash = JSON.parse(text)?.order?.order_hash ?? null;
      } catch {
        /* body is informational */
      }
      return { ok: true, orderHash: hash };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  private applyHaircut(wei: bigint): bigint {
    return (wei * (10_000n - this.haircutBps)) / 10_000n;
  }

  private async getCollectionSlug(contract: string): Promise<string | null> {
    const key = `slug:${contract.toLowerCase()}`;
    const hit = this.cache.get<string>(key);
    if (hit) return hit;
    const res = await this.get(`/chain/${this.chain}/contract/${contract}`).catch(err => {
      // 404: not an OpenSea collection. Anything else (bad key, outage) must not read as "unpriced".
      if (/→ 404$/.test((err as Error).message)) return null;
      throw err instanceof OpenSeaUnavailableError ? err : new OpenSeaUnavailableError((err as Error).message);
    });
    const slug: string | null = res?.collection ?? null;
    if (slug) this.cache.set(key, slug, 3600);
    return slug;
  }

  /** Floor and recent sales of a collection, cached 5 min. Failures are thrown, never cached. */
  private async getCollectionStats(slug: string): Promise<CollectionStats> {
    const key = `stats:${slug}`;
    const hit = this.cache.get<CollectionStats>(key);
    if (hit) return hit;
    const [floor, sales] = await Promise.all([this.getFloorWei(slug), this.getRecentSalesWei(slug)]);
    const stats = { floor, sales };
    this.cache.set(key, stats);
    return stats;
  }

  private async getFloorWei(slug: string): Promise<bigint | null> {
    const res = await this.get(`/collections/${slug}/stats`);
    const floor = res?.total?.floor_price;
    const symbol = String(res?.total?.floor_price_symbol ?? 'ETH').toUpperCase();
    if (symbol !== 'ETH' && symbol !== 'WETH') return null;
    // toFixed: small floats stringify as "1e-7", which parseEther rejects.
    return typeof floor === 'number' && Number.isFinite(floor) && floor > 0 ? parseEther(floor.toFixed(18)) : null;
  }

  /** Sale prices of the last 30 days, newest first. */
  private async getRecentSalesWei(slug: string): Promise<bigint[]> {
    const after = Math.floor(Date.now() / 1000) - 30 * DAY;
    const res = await this.get(`/events/collection/${slug}?event_type=sale&after=${after}&limit=50`);
    // Single-unit ETH/WETH sales only: a USDC quantity is in 6-decimal units and a bundle price
    // covers several items, either would skew the median.
    return (res?.asset_events ?? [])
      .filter((e: any) => {
        const sym = String(e?.payment?.symbol ?? '').toUpperCase();
        const units = Number(e?.quantity ?? 1);
        return (sym === 'ETH' || sym === 'WETH') && Number(e?.payment?.decimals ?? 18) === 18 && units === 1;
      })
      .map((e: any) => e?.payment?.quantity)
      .filter((q: unknown) => typeof q === 'string' && /^\d+$/.test(q as string))
      .map((q: string) => BigInt(q));
  }

  private async getBestOffer(slug: string, tokenId: string): Promise<{ priceWei: string; orderHash: string } | null> {
    const res = await this.get(`/offers/collection/${slug}/nfts/${tokenId}/best`).catch(() => null);
    const value = res?.price?.value;
    return value && res?.order_hash ? { priceWei: String(value), orderHash: res.order_hash } : null;
  }

  private toFulfillment(res: any): OpenSeaFulfillment {
    const fd = res?.fulfillment_data;
    const order = fd?.orders?.[0];
    if (!order?.parameters) throw new Error('OpenSea returned no fulfillable order');
    const input = fd?.transaction?.input_data ?? {};
    const extraData = input?.advancedOrder?.extraData ?? input?.order?.extraData ?? order.extraData ?? '0x';
    return {
      order: { parameters: order.parameters, signature: order.signature ?? '0x', extraData },
      resolvers: (input?.criteriaResolvers ?? []) as SeaportCriteriaResolverJson[],
    };
  }

  /** Concurrent identical GETs share one request. */
  private async get(path: string): Promise<any> {
    const running = this.inflight.get(path);
    if (running) return running;
    const p = this.request('GET', path).finally(() => this.inflight.delete(path));
    this.inflight.set(path, p);
    return p;
  }

  private async post(path: string, body: unknown): Promise<any> {
    return this.request('POST', path, body);
  }

  private async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
    if (!this.apiKey) throw new Error('OPENSEA_API_KEY is not set');
    for (let attempt = 0; ; attempt++) {
      await this.throttle(method);
      let res: Response;
      try {
        res = await fetch(`${OPENSEA_API}${path}`, {
          method,
          headers: { accept: 'application/json', 'content-type': 'application/json', 'x-api-key': this.apiKey },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(15_000),
        });
      } catch (err) {
        if (attempt < MAX_RETRIES) {
          await sleep(1000 * 2 ** attempt);
          continue;
        }
        throw new OpenSeaUnavailableError(`OpenSea ${method} ${path}: ${(err as Error).message}`);
      }
      if (res.ok) return res.json();
      if (res.status === 429 || res.status >= 500) {
        if (attempt < MAX_RETRIES) {
          const retryAfter = Number(res.headers.get('retry-after'));
          await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2000 * 2 ** attempt);
          continue;
        }
        this.logger.warn(`OpenSea ${method} ${path} → ${res.status} after ${MAX_RETRIES} retries`);
        throw new OpenSeaUnavailableError(`OpenSea ${method} ${path} → ${res.status}`);
      }
      throw new Error(`OpenSea ${method} ${path} → ${res.status}`);
    }
  }

  /** Waits until a request fits the per-minute budget of its bucket. */
  private async throttle(method: 'GET' | 'POST'): Promise<void> {
    const limit = method === 'GET' ? READS_PER_MINUTE : POSTS_PER_MINUTE;
    const log = this.sent[method];
    for (;;) {
      const now = Date.now();
      while (log.length && now - log[0] >= 60_000) log.shift();
      if (log.length < limit) {
        log.push(now);
        return;
      }
      await sleep(60_000 - (now - log[0]) + 50);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function median_(values: bigint[]): bigint {
  const s = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2n;
}
