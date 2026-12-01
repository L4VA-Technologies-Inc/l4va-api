import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import NodeCache from 'node-cache';
import { parseEther, type Address } from 'viem';

import { SEAPORT_1_6, type SeaportCriteriaResolverJson, type SeaportSignedOrderJson } from './seaport';

const OPENSEA_API = 'https://api.opensea.io/api/v2';
const DAY = 86_400;

export interface NftMarketData {
  /** Collection floor, wei. */
  floorWei: string | null;
  /** Median of recent sales (7–30 days), wei. */
  medianSaleWei: string | null;
  lastSaleWei: string | null;
  /** Best live offer for this token (token or collection offer), wei. */
  bestOfferWei: string | null;
  bestOfferHash: string | null;
  /** min(floor, median sales) × (1 − haircut). Null when there is no market data. */
  conservativeWei: string | null;
  source: string;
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

  constructor(config: ConfigService) {
    this.apiKey = config.get<string>('OPENSEA_API_KEY') || undefined;
    this.chain = config.get<string>('OPENSEA_CHAIN') || 'robinhood';
    this.haircutBps = BigInt(config.get<string>('NFT_PRICE_HAIRCUT_BPS') || '2000');
    const isMainnet = Number(config.get('EVM_CHAIN_ID')) === 4663;
    const mock = config.get<string>('EVM_TESTNET_NFT_PRICE_WEI');
    this.testnetPriceWei = !isMainnet ? (mock ?? parseEther('0.01').toString()) : null;
  }

  get isMock(): boolean {
    return this.testnetPriceWei !== null;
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

    const [floor, sales, best] = await Promise.all([
      this.getFloorWei(slug),
      this.getRecentSalesWei(slug),
      this.getBestOffer(slug, tokenId),
    ]);
    const median = sales.length ? median_(sales) : null;
    const base = floor !== null && median !== null ? (floor < median ? floor : median) : (floor ?? median);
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

  /** Conservative unit price (wei) for lock-time valuation, or null when unknown. */
  async getConservativePriceWei(contract: string, tokenId: string): Promise<{ wei: bigint; source: string } | null> {
    try {
      const m = await this.getMarket(contract, tokenId);
      return m.conservativeWei ? { wei: BigInt(m.conservativeWei), source: m.source } : null;
    } catch (err) {
      this.logger.warn(`OpenSea price ${contract}#${tokenId} failed: ${(err as Error).message}`);
      return null;
    }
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

  private applyHaircut(wei: bigint): bigint {
    return (wei * (10_000n - this.haircutBps)) / 10_000n;
  }

  private async getCollectionSlug(contract: string): Promise<string | null> {
    const key = `slug:${contract.toLowerCase()}`;
    const hit = this.cache.get<string>(key);
    if (hit) return hit;
    const res = await this.get(`/chain/${this.chain}/contract/${contract}`).catch(() => null);
    const slug: string | null = res?.collection ?? null;
    if (slug) this.cache.set(key, slug, 3600);
    return slug;
  }

  private async getFloorWei(slug: string): Promise<bigint | null> {
    const res = await this.get(`/collections/${slug}/stats`).catch(() => null);
    const floor = res?.total?.floor_price;
    return typeof floor === 'number' && floor > 0 ? parseEther(floor.toString()) : null;
  }

  /** Sale prices of the last 30 days, newest first. */
  private async getRecentSalesWei(slug: string): Promise<bigint[]> {
    const after = Math.floor(Date.now() / 1000) - 30 * DAY;
    const res = await this.get(`/events/collection/${slug}?event_type=sale&after=${after}&limit=50`).catch(() => null);
    return (res?.asset_events ?? [])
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

  private async get(path: string): Promise<any> {
    return this.request('GET', path);
  }

  private async post(path: string, body: unknown): Promise<any> {
    return this.request('POST', path, body);
  }

  private async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
    if (!this.apiKey) throw new Error('OPENSEA_API_KEY is not set');
    const res = await fetch(`${OPENSEA_API}${path}`, {
      method,
      headers: { accept: 'application/json', 'content-type': 'application/json', 'x-api-key': this.apiKey },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`OpenSea ${method} ${path} → ${res.status}`);
    return res.json();
  }
}

function median_(values: bigint[]): bigint {
  const s = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2n;
}
