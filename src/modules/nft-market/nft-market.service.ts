import { randomBytes } from 'crypto';

import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { getAddress, toHex, verifyTypedData, zeroAddress, type Address, type Hex } from 'viem';

import { unverifiedEvmCollections } from './verified-collections';

import { Asset } from '@/database/asset.entity';
import { EvmContribution } from '@/database/evm-contribution.entity';
import { EvmExternalPosition, EvmPositionStatus } from '@/database/evm-external-position.entity';
import { EvmNftListing, EvmNftListingStatus } from '@/database/evm-nft-listing.entity';
import { EvmNftOffer, EvmNftOfferStatus } from '@/database/evm-nft-offer.entity';
import { TokenVerification } from '@/database/token-verification.entity';
import { Vault } from '@/database/vault.entity';
import { SystemSettingsService } from '@/modules/globals/system-settings/system-settings.service';
import { OpenSeaPricingService, type NftMarketData } from '@/modules/opensea/opensea-pricing.service';
import {
  ERC20_MIN_ABI,
  ERC721_MIN_ABI,
  OPENSEA_LISTING_CONDUIT_KEY,
  SEAPORT_1_6,
  encodeListingParams,
  type SeaportOrderParametersJson,
  SEAPORT_ABI,
  SEAPORT_EIP712_TYPES,
  SEAPORT_NFT_ADAPTER_ABI,
  defaultResolvers,
  encodeCloseParams,
  encodeOrderParams,
  inspectEthListing,
  inspectWethOffer,
  splitOrderFees,
  orderComponentsMessage,
  seaportDomain,
  seaportOrderHash,
  type SeaportSignedOrderJson,
} from '@/modules/opensea/seaport';
import { PriceService } from '@/modules/price/price.service';
import { ProposalConditionsChangedError } from '@/modules/vaults/phase-management/governance/proposal-errors';
import { SnapshotService } from '@/modules/vaults/phase-management/governance/snapshot.service';
import { EvmContractReader } from '@/modules/vaults/processing-tx/onchain/evm-contract-reader.service';
import {
  EvmAssetKind,
  EvmPositionService,
  buildOperationId,
  type ClosePositionParams,
  type OpenPositionParams,
  type SellNftParams,
} from '@/modules/vaults/processing-tx/onchain/evm-position.service';
import { EvmSwapService } from '@/modules/vaults/processing-tx/onchain/evm-swap.service';
import {
  isContractTransferBlocked,
  vaultSupportsNftListing,
} from '@/modules/vaults/processing-tx/onchain/nft-transfer-policy';
import { AssetOriginType, AssetStatus, AssetType } from '@/types/asset.types';
import { VaultArchetype } from '@/types/index-vault.types';
import { ChainType, VaultStatus } from '@/types/vault.types';

/** Marketplace-action `exec` values handled here (EVM vaults). */
export const NFT_SELL_OFFER = 'NFT_SELL_OFFER';
export const NFT_BUY = 'NFT_BUY';
/** Fixed-price listing of a vault NFT on OpenSea (vault = Seaport offerer via ERC-1271). */
export const NFT_LIST = 'NFT_LIST';
export const NFT_UNLIST = 'NFT_UNLIST';

export function isNftMarketAction(a: any): boolean {
  return a?.exec === NFT_SELL_OFFER || a?.exec === NFT_BUY || a?.exec === NFT_LIST || a?.exec === NFT_UNLIST;
}

const OFFER_BLOCKED_REASON =
  'This collection does not allow contracts to transfer its NFTs, so the vault cannot accept offers on it. ' +
  'Sell it with an OpenSea listing instead';

/** Holders vote on the price themselves, so this only keeps the fee split from rounding to zero. */
const LISTING_MIN_PRICE_WEI = 1_000_000_000_000n;
const LISTING_MIN_DURATION_SEC = 3600;
const LISTING_MAX_DURATION_SEC = 180 * 86_400;
const LISTING_DEFAULT_DURATION_SEC = 30 * 86_400;
const AssetStatusListed = 'listed';
const SEAPORT_ORDER_STATUS_ABI = [
  {
    type: 'function',
    name: 'getOrderStatus',
    stateMutability: 'view',
    inputs: [{ name: 'orderHash', type: 'bytes32' }],
    outputs: [
      { name: 'isValidated', type: 'bool' },
      { name: 'isCancelled', type: 'bool' },
      { name: 'totalFilled', type: 'uint256' },
      { name: 'totalSize', type: 'uint256' },
    ],
  },
] as const;
const AssetStatusSold = 'sold';
const AssetStatusLocked = 'locked';

/** OpenSea's default conduit (key 0x…7b02…0000): offers made on OpenSea approve WETH to it. */
const OPENSEA_CONDUIT_KEY = '0x0000007b02230091a7ed01230072f7006a004d60a8d4e71d599b8104250f0000';
const OPENSEA_CONDUIT: Address = '0x1E0049783F008A0085193E00003D00cd54003c71';
const ZERO_KEY = '0x0000000000000000000000000000000000000000000000000000000000000000';
const ROBINHOOD_MAINNET_WETH: Address = '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73';
const RECEIPT_PER_NFT = 10n ** 18n;
const MAX_ACTIVE_OFFERS_PER_BUYER = 5;
/** Execution must land within this window; Seaport orders and the vault both check it. */
const EXECUTION_DEADLINE_SEC = 3600n;

export type NftSellExecution =
  | { kind: 'sellNft'; params: SellNftParams; contributionIds: bigint[]; offer: EvmNftOffer }
  | { kind: 'closePosition'; params: ClosePositionParams; position: EvmExternalPosition; offer: EvmNftOffer };

export interface NftBuyExecution {
  params: OpenPositionParams;
  nft: Address;
  tokenId: bigint;
}

type MarketplaceVaultRef = Pick<Vault, 'id' | 'chain_type' | 'vault_archetype' | 'tokens_for_acquires'> &
  Partial<Pick<Vault, 'contract_address'>>;

/** Fees on a vault NFT trade, in basis points of the price. Null = unknown. */
export interface NftTradeFees {
  /** L4VA trade fee, kept by the vault from every sale, buy and position close. */
  tradeFeeBps: number | null;
  /** OpenSea marketplace fee. */
  marketplaceFeeBps: number | null;
  /** Collection creator royalties. */
  royaltyBps: number | null;
}

export interface CreateNftOfferInput {
  nftContract: string;
  tokenId: string;
  order: SeaportSignedOrderJson;
}

@Injectable()
export class NftMarketService {
  private readonly logger = new Logger(NftMarketService.name);
  private readonly chainId: number;
  private readonly weth: Address;
  private readonly adapter: Address | null;
  private readonly listingAdapter: Address | null;
  private readonly minOfferLifetimeSec: number;
  private readonly feeRecipients: string[];
  private readonly minOfferWei: bigint;
  private readonly tradeFeeCache = new Map<string, { bps: number; at: number }>();

  constructor(
    config: ConfigService,
    @InjectRepository(Vault) private readonly vaults: Repository<Vault>,
    @InjectRepository(EvmNftOffer) private readonly offers: Repository<EvmNftOffer>,
    @InjectRepository(EvmNftListing) private readonly listings: Repository<EvmNftListing>,
    @InjectRepository(Asset) private readonly assets: Repository<Asset>,
    @InjectRepository(EvmExternalPosition) private readonly positions: Repository<EvmExternalPosition>,
    @InjectRepository(EvmContribution) private readonly contributions: Repository<EvmContribution>,
    @InjectRepository(TokenVerification) private readonly verifications: Repository<TokenVerification>,
    private readonly reader: EvmContractReader,
    private readonly swapService: EvmSwapService,
    private readonly opensea: OpenSeaPricingService,
    private readonly snapshots: SnapshotService,
    private readonly events: EventEmitter2,
    private readonly systemSettings: SystemSettingsService,
    private readonly positionService: EvmPositionService,
    private readonly prices: PriceService
  ) {
    this.chainId = Number(config.get('EVM_CHAIN_ID') ?? 46630);
    this.weth = getAddress(config.get<string>('EVM_WETH_ADDRESS') ?? ROBINHOOD_MAINNET_WETH);
    const adapter = config.get<string>('EVM_NFT_SALE_ADAPTER_ADDRESS');
    this.adapter = adapter ? getAddress(adapter) : null;
    const listingAdapter = config.get<string>('EVM_NFT_LISTING_ADAPTER_ADDRESS');
    this.listingAdapter = listingAdapter ? getAddress(listingAdapter) : null;
    const isMainnet = this.chainId === 4663;
    this.minOfferLifetimeSec = Number(config.get('NFT_OFFER_MIN_LIFETIME_SEC') ?? (isMainnet ? 7 * 86_400 : 3600));
    // App offers may route part of the price only to these recipients (marketplace fee /
    // royalties). Unset = no fee items: otherwise a buyer could show a high price and send most
    // of it back to themselves as a "fee", and holders would vote on a misleading number.
    // Signing an offer is free, so without a floor anyone could spam holders with 1-wei offers.
    this.minOfferWei = BigInt(config.get<string>('NFT_OFFER_MIN_PRICE_WEI') || '1000000000000000');
    const fees = config.get<string>('NFT_OFFER_FEE_RECIPIENTS') ?? '';
    this.feeRecipients = fees
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
  }

  private get client(): any {
    return this.reader.publicClient;
  }

  get adapterAddress(): Address {
    if (!this.adapter)
      throw new BadRequestException('NFT marketplace is not configured (EVM_NFT_SALE_ADAPTER_ADDRESS)');
    return this.adapter;
  }

  /** Config the client needs to build and sign an offer. */
  getConfig() {
    return {
      chainId: this.chainId,
      seaport: SEAPORT_1_6,
      weth: this.weth,
      adapter: this.adapter,
      minOfferLifetimeSec: this.minOfferLifetimeSec,
      minOfferWei: this.minOfferWei.toString(),
      feeRecipients: this.feeRecipients,
    };
  }

  // ===========================================================================
  // Offers
  // ===========================================================================

  async createOffer(vaultId: string, input: CreateNftOfferInput, userId?: string): Promise<EvmNftOffer> {
    const vault = await this.requireRobinhoodVault(vaultId);
    const nft = parseAddress(input.nftContract);
    const tokenId = BigInt(input.tokenId);
    const order = input.order;
    const p = order?.parameters;
    if (!p || typeof order.signature !== 'string') {
      throw new BadRequestException('order.parameters and order.signature are required');
    }
    try {
      assertOrderShape(p);
    } catch (err) {
      throw new BadRequestException(`Invalid order: ${(err as Error).message}`);
    }
    // Seaport signs only the first `totalOriginalConsiderationItems` items; the rest are
    // fulfiller-paid tips. Our hash covers the whole array, so both must agree.
    if (
      p.totalOriginalConsiderationItems != null &&
      BigInt(p.totalOriginalConsiderationItems) !== BigInt(p.consideration.length)
    ) {
      throw new BadRequestException('totalOriginalConsiderationItems must equal the number of consideration items');
    }
    // FULL_OPEN / PARTIAL_OPEN only: restricted orders need a zone we do not run, and CONTRACT
    // orders are generated at fill time (the adapter rejects them too).
    if (![0, 1].includes(Number(p.orderType)) || p.zone.toLowerCase() !== zeroAddress) {
      throw new BadRequestException('Only open Seaport orders without a zone are accepted');
    }
    if (p.conduitKey.toLowerCase() !== ZERO_KEY) {
      throw new BadRequestException('App offers must approve WETH to Seaport directly (conduitKey 0)');
    }

    // Spam guard: offers notify every holder.
    const buyer = p.offerer.toLowerCase();
    const mine = await this.offers.find({
      where: { vault_id: vault.id, buyer, status: EvmNftOfferStatus.active },
    });
    if (mine.some(o => o.nft_contract === nft.toLowerCase() && o.token_id === tokenId.toString())) {
      throw new BadRequestException('You already have an active offer on this NFT; withdraw it first');
    }
    if (mine.length >= MAX_ACTIVE_OFFERS_PER_BUYER) {
      throw new BadRequestException(`At most ${MAX_ACTIVE_OFFERS_PER_BUYER} active offers per vault`);
    }

    if (!(await this.vaultHoldsNft(vault, nft, tokenId))) {
      throw new BadRequestException('This NFT is not held by the vault');
    }
    if (await this.offersBlocked(vault, nft, tokenId)) throw new BadRequestException(OFFER_BLOCKED_REASON);

    let summary;
    try {
      summary = inspectWethOffer(order, this.weth, nft, tokenId, this.feeRecipients);
    } catch (err) {
      throw new BadRequestException(`Invalid offer: ${(err as Error).message}`);
    }
    if (summary.sellerGross < this.minOfferWei) {
      throw new BadRequestException(`Offer is below the minimum of ${this.minOfferWei} wei`);
    }
    if (Number(p.consideration.find(c => Number(c.itemType) === 4)?.identifierOrCriteria ?? 0) !== 0) {
      throw new BadRequestException('Invalid offer: trait offers are not supported');
    }

    const now = Math.floor(Date.now() / 1000);
    if (Number(p.startTime) > now + 300) throw new BadRequestException('Offer starts in the future');
    if (Number(p.endTime) < now + this.minOfferLifetimeSec) {
      throw new BadRequestException(
        `Offer must stay valid at least ${Math.round(this.minOfferLifetimeSec / 3600)} h to cover voting and execution`
      );
    }

    const valid = await verifyTypedData({
      address: getAddress(p.offerer),
      domain: seaportDomain(this.chainId),
      types: SEAPORT_EIP712_TYPES,
      primaryType: 'OrderComponents',
      message: orderComponentsMessage(p),
      signature: order.signature as Hex,
    }).catch(() => false);
    if (!valid) throw new BadRequestException('Invalid offer signature');

    const orderHash = seaportOrderHash(p);
    const problem = await this.checkLiveness(order, orderHash, summary.price);
    if (problem) throw new BadRequestException(`Offer cannot be filled: ${problem}`);

    const existing = await this.offers.findOne({ where: { order_hash: orderHash } });
    if (existing) throw new BadRequestException('This offer was already submitted');

    const offer = await this.offers.save(
      this.offers.create({
        vault_id: vault.id,
        nft_contract: nft.toLowerCase(),
        token_id: tokenId.toString(),
        buyer: p.offerer.toLowerCase(),
        buyer_user_id: userId ?? null,
        price_wei: summary.price.toString(),
        seller_gross_wei: summary.sellerGross.toString(),
        payment_asset: this.weth.toLowerCase(),
        seaport_order: order as any,
        order_hash: orderHash,
        source: 'app',
        expires_at: new Date(Number(p.endTime) * 1000),
        status: EvmNftOfferStatus.active,
      })
    );

    const market = await this.opensea.getMarket(nft, tokenId.toString()).catch(() => null);
    // Lowball offers are listed but do not ping every holder.
    const floor = market?.floorWei ? BigInt(market.floorWei) : null;
    if (floor && summary.sellerGross * 2n < floor) return offer;
    const holderIds = await this.snapshots.getTokenHolderIdsFromLatestSnapshot(vault.id).catch(() => []);
    const ownerId = (vault as any).owner?.id as string | undefined;
    this.events.emit('nft_offer.received', {
      vaultId: vault.id,
      vaultName: vault.name,
      offerId: offer.id,
      nftContract: offer.nft_contract,
      tokenId: offer.token_id,
      priceWei: offer.seller_gross_wei,
      floorWei: market?.floorWei ?? null,
      diffPctVsFloor: diffPct(offer.seller_gross_wei, market?.floorWei ?? null),
      recipientIds: [...new Set([...holderIds, ...(ownerId ? [ownerId] : [])])],
    });
    return offer;
  }

  /**
   * Imports a live OpenSea offer (token, collection or trait offer) for a vault NFT so it can be
   * put to a SELL vote. The signed order is re-fetched from OpenSea at execution time, because
   * signed-zone orders need fresh zone data.
   */
  async importOpenSeaOffer(vaultId: string, orderHash: string, nftContract: string, tokenId: string) {
    const vault = await this.requireRobinhoodVault(vaultId);
    if (this.opensea.isMock) throw new BadRequestException('OpenSea is not available on testnet');
    if (!/^0x[0-9a-fA-F]{64}$/.test(orderHash)) throw new BadRequestException('Invalid order hash');
    const nft = parseAddress(nftContract);
    const id = BigInt(tokenId);
    if (!(await this.vaultHoldsNft(vault, nft, id))) throw new BadRequestException('This NFT is not held by the vault');
    if (await this.offersBlocked(vault, nft, id)) throw new BadRequestException(OFFER_BLOCKED_REASON);
    const existing = await this.offers.findOne({ where: { order_hash: orderHash.toLowerCase() } });
    if (existing) return existing;

    const f = await this.opensea.getOfferFulfillment(orderHash, this.adapterAddress, nft, tokenId);
    let summary;
    try {
      summary = inspectWethOffer(f.order, this.weth, nft, id, undefined, true);
    } catch (err) {
      throw new BadRequestException(`OpenSea offer cannot be filled by the vault: ${(err as Error).message}`);
    }
    return this.offers.save(
      this.offers.create({
        vault_id: vault.id,
        nft_contract: nft.toLowerCase(),
        token_id: id.toString(),
        buyer: f.order.parameters.offerer.toLowerCase(),
        price_wei: summary.price.toString(),
        seller_gross_wei: summary.sellerGross.toString(),
        payment_asset: this.weth.toLowerCase(),
        seaport_order: f.order as any,
        order_hash: orderHash.toLowerCase(),
        source: 'opensea',
        expires_at: new Date(Number(f.order.parameters.endTime) * 1000),
        status: EvmNftOfferStatus.active,
      })
    );
  }

  async listOffers(
    vaultId: string,
    filter: { nftContract?: string; tokenId?: string; status?: string }
  ): Promise<
    Array<
      EvmNftOffer & {
        market: NftMarketData | null;
        diffPctVsFloor: number | null;
        marketplaceFeeWei: string;
        royaltyFeeWei: string;
      }
    >
  > {
    const where: Record<string, unknown> = { vault_id: vaultId };
    if (filter.nftContract) where.nft_contract = filter.nftContract.toLowerCase();
    if (filter.tokenId) where.token_id = filter.tokenId;
    if (filter.status) {
      if (!Object.values(EvmNftOfferStatus).includes(filter.status as EvmNftOfferStatus)) {
        throw new BadRequestException('Unknown status');
      }
      where.status = filter.status;
    }
    const rows = await this.offers.find({ where, order: { created_at: 'DESC' }, take: 200 });
    const marketCache = new Map<string, NftMarketData | null>();
    const out = [];
    for (const r of rows) {
      const key = `${r.nft_contract}:${r.token_id}`;
      if (!marketCache.has(key)) {
        marketCache.set(key, await this.opensea.getMarket(r.nft_contract, r.token_id).catch(() => null));
      }
      const market = marketCache.get(key) ?? null;
      // Compared on what the vault would receive, not on the headline price.
      out.push({
        ...r,
        market,
        diffPctVsFloor: diffPct(r.seller_gross_wei, market?.floorWei ?? null),
        ...feeSplitOrZero(r.seaport_order as SeaportSignedOrderJson, null),
      });
    }
    return out;
  }

  /** Off-chain cancel by the buyer. The order stays signed; a real cancel is `Seaport.cancel`. */
  async cancelOffer(vaultId: string, offerId: string, userId: string, userAddress?: string): Promise<EvmNftOffer> {
    const offer = await this.offers.findOne({ where: { id: offerId, vault_id: vaultId } });
    if (!offer) throw new NotFoundException('Offer not found');
    const mine =
      offer.buyer_user_id === userId || (userAddress && userAddress.toLowerCase() === offer.buyer.toLowerCase());
    if (!mine) throw new BadRequestException('Only the buyer can cancel this offer');
    if (offer.status !== EvmNftOfferStatus.active) return offer;
    offer.status = EvmNftOfferStatus.cancelled;
    return this.offers.save(offer);
  }

  /**
   * Fees for a trade of this vault: our trade fee (protocol setting, read on-chain) and, for a
   * given collection, the OpenSea fee and creator royalties.
   */
  async getTradeFees(vaultId: string, nftContract?: string): Promise<NftTradeFees> {
    const vault = await this.vaults.findOne({
      where: { id: vaultId },
      select: ['id', 'chain_type', 'contract_address'],
    });
    if (!vault) throw new NotFoundException('Vault not found');
    if (nftContract) parseAddress(nftContract);
    const [tradeFeeBps, collection] = await Promise.all([
      this.tradeFeeBpsOf(vault.contract_address),
      nftContract ? this.opensea.getCollectionFees(nftContract).catch(() => null) : Promise.resolve(null),
    ]);
    return {
      tradeFeeBps,
      marketplaceFeeBps: collection?.marketplaceFeeBps ?? null,
      royaltyBps: collection?.royaltyBps ?? null,
    };
  }

  /** Trade fee of a vault in bps, cached for 5 min. Null when it cannot be read. */
  private async tradeFeeBpsOf(vaultAddress?: string | null): Promise<number | null> {
    if (!vaultAddress) return null;
    const key = vaultAddress.toLowerCase();
    const hit = this.tradeFeeCache.get(key);
    if (hit && Date.now() - hit.at < 300_000) return hit.bps;
    try {
      const bps = await this.swapService.tradeFeeBps(vaultAddress as Address);
      this.tradeFeeCache.set(key, { bps, at: Date.now() });
      return bps;
    } catch (err) {
      this.logger.warn(`Trade fee read failed for ${vaultAddress}: ${(err as Error).message}`);
      return null;
    }
  }

  async getMarket(nftContract: string, tokenId: string): Promise<NftMarketData> {
    return this.opensea.getMarket(nftContract, tokenId);
  }

  /** Every 10 min: expire, cancel or invalidate active offers that can no longer be filled. */
  @Cron(CronExpression.EVERY_10_MINUTES)
  async refreshActiveOffers(): Promise<void> {
    if (!this.adapter) return;
    const active = await this.offers.find({ where: { status: EvmNftOfferStatus.active }, take: 500 });
    for (const offer of active) {
      try {
        await this.revalidate(offer);
      } catch (err) {
        this.logger.warn(`Offer ${offer.id} revalidation failed: ${(err as Error).message}`);
      }
    }
  }

  /** Re-checks one active offer and persists a terminal status if it died. Returns the reason, or null. */
  async revalidate(offer: EvmNftOffer): Promise<string | null> {
    if (offer.status !== EvmNftOfferStatus.active) return `offer is ${offer.status}`;
    const order = offer.seaport_order as SeaportSignedOrderJson;
    let status = EvmNftOfferStatus.invalid;
    let reason: string | null = null;

    if (offer.expires_at.getTime() <= Date.now()) {
      status = EvmNftOfferStatus.expired;
      reason = 'expired';
    } else {
      reason = await this.checkLiveness(order, offer.order_hash as Hex, BigInt(offer.price_wei));
      if (reason === 'cancelled on-chain') status = EvmNftOfferStatus.cancelled;
      if (reason === 'already filled') status = EvmNftOfferStatus.filled;
      if (!reason) {
        const vault = await this.vaults.findOne({ where: { id: offer.vault_id } });
        if (vault && !(await this.vaultHoldsNft(vault, getAddress(offer.nft_contract), BigInt(offer.token_id)))) {
          reason = 'NFT is no longer held by the vault';
        }
      }
    }
    if (!reason) return null;

    await this.offers.update({ id: offer.id }, { status, invalid_reason: reason });
    this.events.emit('nft_offer.invalidated', {
      vaultId: offer.vault_id,
      offerId: offer.id,
      nftContract: offer.nft_contract,
      tokenId: offer.token_id,
      reason,
    });
    return reason;
  }

  // ===========================================================================
  // Proposals
  // ===========================================================================

  /**
   * Validates the NFT actions of a new MARKETPLACE_ACTION proposal. Offers must outlive the vote
   * by an hour; listings must exist and cost no more than `maxPriceWei`.
   */
  async validateProposalActions(
    vault: MarketplaceVaultRef,
    actions: any[],
    votingEnd?: Date | null,
    totalActions = actions.length
  ): Promise<void> {
    if (!actions.length) return;
    this.assertMarketplaceEnabled(vault);
    void this.adapterAddress; // throws when the marketplace is not configured
    // One proposal = one offer / listing (D12). With several, a failure after the first fill
    // would leave the proposal half done and every retry failing on the filled order.
    if (actions.length !== 1 || totalActions !== 1) {
      throw new BadRequestException('An NFT buy/sell proposal must contain exactly one NFT action');
    }
    const mustLiveUntil = (votingEnd?.getTime() ?? Date.now()) + 3600_000;
    const tradeFeeBps = await this.tradeFeeBpsOf(vault.contract_address);
    const seen = new Set<string>();
    for (const a of actions) {
      if (a.exec === NFT_SELL_OFFER) {
        const offer = await this.offers.findOne({ where: { id: a.offerId, vault_id: vault.id } });
        if (!offer) throw new BadRequestException(`Offer ${a.offerId} not found for this vault`);
        if (offer.status !== EvmNftOfferStatus.active) throw new BadRequestException(`Offer is ${offer.status}`);
        if (offer.expires_at.getTime() < mustLiveUntil) {
          throw new BadRequestException('Offer expires before the vote ends; ask the buyer for a longer offer');
        }
        const reason = await this.revalidate(offer);
        if (reason) throw new BadRequestException(`Offer is no longer valid: ${reason}`);
        if (await this.offersBlocked(vault, getAddress(offer.nft_contract), BigInt(offer.token_id))) {
          throw new BadRequestException(OFFER_BLOCKED_REASON);
        }
        const key = `${offer.nft_contract}:${offer.token_id}`;
        if (seen.has(key)) throw new BadRequestException('One proposal can sell each NFT only once');
        seen.add(key);
        // Snapshot for display: the vote is on this exact offer.
        a.nftContract = offer.nft_contract;
        a.tokenId = offer.token_id;
        a.priceWei = offer.price_wei;
        a.sellerGrossWei = offer.seller_gross_wei;
        Object.assign(a, feeSplitOrZero(offer.seaport_order as SeaportSignedOrderJson, null));
        a.tradeFeeBps = tradeFeeBps;
        a.market = await this.opensea.getMarket(offer.nft_contract, offer.token_id).catch(() => null);
      } else if (a.exec === NFT_LIST) {
        await this.validateListAction(vault, a, tradeFeeBps);
      } else if (a.exec === NFT_UNLIST) {
        const listing = await this.activeListing(vault.id, a.nftContract, a.tokenId);
        if (!listing) throw new BadRequestException('This NFT has no active listing');
        a.nftContract = listing.nft_contract;
        a.tokenId = listing.token_id;
        a.listingId = listing.id;
        a.priceWei = listing.price_wei;
      } else if (a.exec === NFT_BUY) {
        if (!a.maxPriceWei || BigInt(a.maxPriceWei) <= 0n) throw new BadRequestException('maxPriceWei is required');
        const order = await this.resolveListing(a);
        let listing;
        try {
          if (![0, 1, 2, 3].includes(Number(order.parameters.orderType)))
            throw new Error('contract orders are not supported');
          listing = inspectEthListing(order);
        } catch (err) {
          throw new BadRequestException(`Invalid listing: ${(err as Error).message}`);
        }
        if (a.nftContract && getAddress(a.nftContract) !== getAddress(listing.nft)) {
          throw new BadRequestException('Listing is for a different collection');
        }
        if (a.tokenId != null && BigInt(a.tokenId) !== listing.tokenId) {
          throw new BadRequestException('Listing is for a different token');
        }
        const [unverified] = await unverifiedEvmCollections(this.verifications, this.chainId, [listing.nft]);
        if (unverified) {
          throw new BadRequestException(
            `Collection ${listing.nft} is not on the verified list; only verified collections can be bought`
          );
        }
        if (await this.offersBlocked(vault, getAddress(listing.nft), listing.tokenId)) {
          throw new BadRequestException(
            'This collection does not allow contracts to transfer its NFTs, so the vault could not sell it later'
          );
        }
        if (listing.price > BigInt(a.maxPriceWei)) {
          throw new BadRequestException(`Listing price ${listing.price} is above maxPriceWei`);
        }
        if (Number(order.parameters.endTime) * 1000 < mustLiveUntil) {
          throw new BadRequestException('Listing expires before the vote ends');
        }
        a.nftContract = listing.nft.toLowerCase();
        a.tokenId = listing.tokenId.toString();
        a.listingPriceWei = listing.price.toString();
        Object.assign(a, feeSplitOrZero(order, order.parameters.offerer));
        a.tradeFeeBps = tradeFeeBps;
        a.market = await this.opensea.getMarket(listing.nft, listing.tokenId.toString()).catch(() => null);
      } else {
        throw new BadRequestException(`Unknown NFT action ${a.exec}`);
      }
    }
  }

  /** Vault-call parameters to fill a voted SELL offer. Revalidates the offer first. */
  async buildSellExecution(vault: Vault, proposalId: string, index: number, action: any): Promise<NftSellExecution> {
    this.assertMarketplaceEnabled(vault);
    const adapter = this.adapterAddress;
    const offer = await this.offers.findOne({ where: { id: action.offerId, vault_id: vault.id } });
    if (!offer) throw new Error(`offer ${action.offerId} not found`);
    const reason = await this.revalidate(offer);
    if (reason) {
      // A filled offer may be our own sale whose receipt was lost, so it is not a rejection.
      if (/filled/.test(reason)) throw new Error(`offer ${offer.id} is no longer valid: ${reason}`);
      throw new ProposalConditionsChangedError(`The offer this proposal accepts is no longer valid: ${reason}`);
    }

    const nft = getAddress(offer.nft_contract);
    const tokenId = BigInt(offer.token_id);
    if (await this.offersBlocked(vault, nft, tokenId)) throw new ProposalConditionsChangedError(OFFER_BLOCKED_REASON);
    let order = offer.seaport_order as SeaportSignedOrderJson;
    let resolvers = defaultResolvers(order, tokenId);
    if (offer.source === 'opensea') {
      const f = await this.opensea.getOfferFulfillment(offer.order_hash, adapter, nft, tokenId.toString());
      inspectWethOffer(f.order, this.weth, nft, tokenId, undefined, true);
      order = f.order;
      resolvers = f.resolvers.length ? f.resolvers : defaultResolvers(order, tokenId);
    }
    const feeBps = BigInt(await this.swapService.tradeFeeBps(vault.contract_address as Address));
    const minNet = (BigInt(offer.seller_gross_wei) * (10_000n - feeBps)) / 10_000n;
    const deadline = BigInt(Math.floor(Date.now() / 1000)) + EXECUTION_DEADLINE_SEC;

    const owner = await this.ownerOf(nft, tokenId);
    if (owner && owner.toLowerCase() === vault.contract_address.toLowerCase()) {
      const contribs = await this.contributions.find({
        where: { vault_id: vault.id, asset: In([nft, nft.toLowerCase()]), token_id: tokenId.toString() },
      });
      return {
        kind: 'sellNft',
        offer,
        contributionIds: contribs.map(c => BigInt(c.on_chain_contribution_id)),
        params: {
          operationId: buildOperationId(vault.id, proposalId, index),
          adapter,
          nftContract: nft,
          tokenId,
          quantity: 1n,
          kind: EvmAssetKind.ERC721,
          paymentAsset: zeroAddress,
          minNetProceeds: minNet,
          deadline,
          protocolParams: encodeOrderParams(order, resolvers),
        },
      };
    }

    // Bought earlier through the adapter: the NFT sits in the vault's holder, sold via closePosition.
    // Receipts are fungible within a vault and the adapter sells whatever NFT sits in the vault's
    // holder, so any open position of this adapter can carry the sale. Prefer the mapped one; fall
    // back to an unmapped one (e.g. a buy whose receipt was lost before the mapping was saved).
    const holder = await this.holderOf(vault);
    if (!owner || !holder || owner.toLowerCase() !== holder.toLowerCase()) {
      throw new Error(`${nft}#${tokenId} is neither in the vault nor in its NFT holder`);
    }
    const open = await this.positions.find({
      where: { vault_id: vault.id, status: EvmPositionStatus.active },
    });
    const ours = open.filter(r => r.adapter.toLowerCase() === adapter.toLowerCase());
    // Never borrow the position of another NFT the holder still has: closing it would mark that
    // NFT sold in the DB while it stays in custody (and leave this one listed as held).
    let position =
      ours.find(r => r.nft_contract === nft.toLowerCase() && r.nft_token_id === tokenId.toString()) ??
      ours.find(r => !r.nft_contract);
    if (!position) {
      for (const r of ours) {
        const o = await this.ownerOf(getAddress(r.nft_contract!), BigInt(r.nft_token_id!));
        if (!o || o.toLowerCase() !== holder.toLowerCase()) {
          position = r;
          break;
        }
      }
    }
    if (!position) throw new Error(`no open NFT position of adapter ${adapter} for this vault`);
    return {
      kind: 'closePosition',
      offer,
      position,
      params: {
        positionId: BigInt(position.on_chain_position_id),
        minUnderlyingReturned: minNet,
        deadline,
        protocolParams: encodeCloseParams(nft, tokenId, order, resolvers),
      },
    };
  }

  /** Vault-call parameters to buy a voted listing. Fetches a fresh order and re-checks the price. */
  async buildBuyExecution(vault: Vault, proposalId: string, index: number, action: any): Promise<NftBuyExecution> {
    this.assertMarketplaceEnabled(vault);
    const adapter = this.adapterAddress;
    const fresh = await this.resolveListing(action, adapter);
    const listing = inspectEthListing(fresh.order ?? fresh);
    const order = (fresh as any).order ?? fresh;
    const resolvers = (fresh as any).resolvers ?? [];
    if (getAddress(listing.nft) !== getAddress(action.nftContract) || listing.tokenId !== BigInt(action.tokenId)) {
      throw new Error('listing no longer matches the voted NFT');
    }
    const max = BigInt(action.maxPriceWei);
    if (listing.price > max) throw new Error(`listing price ${listing.price} is above the voted max ${max}`);
    if (Number(order.parameters.endTime) * 1000 <= Date.now()) throw new Error('listing expired');

    const feeBps = BigInt(await this.swapService.tradeFeeBps(vault.contract_address as Address));
    return {
      nft: listing.nft,
      tokenId: listing.tokenId,
      params: {
        operationId: buildOperationId(vault.id, proposalId, index),
        adapter,
        protocol: SEAPORT_1_6,
        inputAsset: zeroAddress,
        // The vault sends the voted max; the adapter returns the change.
        maxInputAmount: max,
        expectedPositionAsset: adapter,
        minExpectedOutput: (RECEIPT_PER_NFT * (10_000n - feeBps)) / 10_000n,
        deadline: BigInt(Math.floor(Date.now() / 1000)) + EXECUTION_DEADLINE_SEC,
        protocolParams: encodeOrderParams(order, resolvers),
      },
    };
  }

  async markOfferFilled(offerId: string): Promise<void> {
    await this.offers.update({ id: offerId }, { status: EvmNftOfferStatus.filled, invalid_reason: null });
  }

  // ===========================================================================
  // Listings (fixed price, OpenSea)
  // ===========================================================================

  get listingAdapterAddress(): Address {
    if (!this.listingAdapter) {
      throw new BadRequestException('NFT listings are not configured (EVM_NFT_LISTING_ADAPTER_ADDRESS)');
    }
    return this.listingAdapter;
  }

  async activeListing(vaultId: string, nftContract?: string, tokenId?: string | number): Promise<EvmNftListing | null> {
    if (!nftContract || tokenId == null) return null;
    return this.listings.findOne({
      where: {
        vault_id: vaultId,
        nft_contract: String(nftContract).toLowerCase(),
        token_id: String(tokenId),
        status: EvmNftListingStatus.active,
      },
    });
  }

  async listListings(vaultId: string, status?: EvmNftListingStatus): Promise<EvmNftListing[]> {
    return this.listings.find({
      where: { vault_id: vaultId, ...(status ? { status } : {}) },
      order: { created_at: 'DESC' },
    });
  }

  /**
   * NFT_LIST { nftContract, tokenId, priceWei, durationSec? }. Only NFTs the vault holds directly
   * (contributed) can be listed; bought NFTs sit in the adapter's holder and sell through offers.
   */
  private async validateListAction(vault: MarketplaceVaultRef, a: any, tradeFeeBps: number | null): Promise<void> {
    void this.listingAdapterAddress;
    if (!a.nftContract || !ADDR.test(String(a.nftContract))) throw new BadRequestException('nftContract is required');
    if (a.tokenId == null || !UINT.test(String(a.tokenId))) throw new BadRequestException('tokenId is required');
    if (!a.priceWei || !UINT.test(String(a.priceWei)) || BigInt(a.priceWei) < LISTING_MIN_PRICE_WEI) {
      throw new BadRequestException(`priceWei must be at least ${LISTING_MIN_PRICE_WEI}`);
    }
    const duration = Number(a.durationSec ?? LISTING_DEFAULT_DURATION_SEC);
    if (!Number.isInteger(duration) || duration < LISTING_MIN_DURATION_SEC || duration > LISTING_MAX_DURATION_SEC) {
      throw new BadRequestException('durationSec must be between 1 hour and 180 days');
    }
    const nft = getAddress(a.nftContract);
    const owner = await this.ownerOf(nft, BigInt(a.tokenId));
    if (!owner || !vault.contract_address || owner.toLowerCase() !== vault.contract_address.toLowerCase()) {
      throw new BadRequestException('Only NFTs held directly by the vault can be listed');
    }
    if (!(await vaultSupportsNftListing(this.client, getAddress(vault.contract_address), this.listingAdapter!))) {
      throw new BadRequestException(
        'This vault cannot list NFTs: it predates NFT listings or uses another listing contract version'
      );
    }
    if (await this.activeListing(vault.id, nft, a.tokenId)) {
      throw new BadRequestException('This NFT is already listed; unlist it first');
    }
    const split = await this.listingSplit(nft, BigInt(a.priceWei));
    a.nftContract = nft.toLowerCase();
    a.tokenId = String(a.tokenId);
    a.durationSec = duration;
    a.sellerGrossWei = split.sellerGross.toString();
    a.marketplaceFeeBps = split.marketplaceFeeBps;
    a.royaltyBps = split.royaltyBps;
    a.tradeFeeBps = tradeFeeBps;
    a.market = await this.opensea.getMarket(nft, a.tokenId).catch(() => null);
  }

  /** Fee items of a listing at `price` and what is left for the vault. */
  private async listingSplit(nft: Address, price: bigint) {
    const terms = await this.opensea.getListingTerms(nft);
    // Without the terms OpenSea would refuse the order, and it cannot be changed once on-chain.
    if (!terms) throw new BadRequestException('OpenSea listing terms of this collection are not available; try again');
    const items = terms.fees;
    let feeTotal = 0n;
    let marketplaceFeeBps = 0;
    let royaltyBps = 0;
    const fees = items.map(f => {
      const amount = (price * BigInt(f.bps)) / 10_000n;
      feeTotal += amount;
      if (f.recipient.toLowerCase() === '0x0000a26b00c1f0df003000390027140000faa719') marketplaceFeeBps += f.bps;
      else royaltyBps += f.bps;
      return { recipient: getAddress(f.recipient), amount };
    });
    if (feeTotal >= price) throw new BadRequestException('Listing price does not cover the collection fees');
    return { fees, zone: terms.zone, sellerGross: price - feeTotal, marketplaceFeeBps, royaltyBps };
  }

  /** Executes a voted NFT_LIST: `Vault.listNft`, then posts the order to OpenSea. */
  async executeList(vault: Vault, proposalId: string, index: number, action: any): Promise<EvmNftListing> {
    this.assertMarketplaceEnabled(vault);
    const adapter = this.listingAdapterAddress;
    const vaultAddress = getAddress(vault.contract_address);
    const nft = getAddress(action.nftContract);
    const tokenId = BigInt(action.tokenId);
    const price = BigInt(action.priceWei);

    const owner = await this.ownerOf(nft, tokenId);
    if (!owner || owner.toLowerCase() !== vaultAddress.toLowerCase()) throw new Error('NFT is no longer in the vault');
    if (await this.activeListing(vault.id, nft, action.tokenId)) throw new Error('NFT is already listed');

    // Contributions in a Locked cycle cannot be refunded; release their hold on the slot.
    const contribs = await this.contributions.find({
      where: { vault_id: vault.id, asset: In([nft, nft.toLowerCase()]), token_id: tokenId.toString() },
    });
    for (const c of contribs) {
      await this.positionService
        .releaseNftRefundable(vault.id, BigInt(c.on_chain_contribution_id))
        .catch(err =>
          this.logger.debug(`releaseNftRefundable(${c.on_chain_contribution_id}) skipped — ${err.message}`)
        );
    }

    const split = await this.listingSplit(nft, price);
    const counter: bigint = await this.client.readContract({
      address: SEAPORT_1_6,
      abi: SEAPORT_ABI,
      functionName: 'getCounter',
      args: [vaultAddress],
    });
    const now = Math.floor(Date.now() / 1000);
    const endTime = now + Number(action.durationSec ?? LISTING_DEFAULT_DURATION_SEC);
    const native = (amount: bigint, recipient: Address) => ({
      itemType: 0,
      token: zeroAddress,
      identifierOrCriteria: '0',
      startAmount: amount.toString(),
      endAmount: amount.toString(),
      recipient,
    });
    // OpenSea requires the first item to pay the offerer, i.e. the vault itself.
    const consideration = [
      native(split.sellerGross, vaultAddress),
      ...split.fees.map(f => native(f.amount, f.recipient)),
    ];
    const parameters: SeaportOrderParametersJson = {
      offerer: vaultAddress,
      zone: split.zone ?? zeroAddress,
      offer: [{ itemType: 2, token: nft, identifierOrCriteria: tokenId.toString(), startAmount: '1', endAmount: '1' }],
      consideration,
      // FULL_RESTRICTED when OpenSea's zone must approve the fill, else FULL_OPEN.
      orderType: split.zone ? 2 : 0,
      startTime: String(now - 300),
      endTime: String(endTime),
      zoneHash: ZERO_KEY,
      salt: BigInt(toHex(randomBytes(32))).toString(),
      conduitKey: OPENSEA_LISTING_CONDUIT_KEY,
      counter: counter.toString(),
      totalOriginalConsiderationItems: consideration.length,
    };
    const orderHash = seaportOrderHash(parameters);
    const operationId = buildOperationId(vault.id, proposalId, index);

    const res = await this.positionService.sendNftListingTx(
      vault.id,
      'listNft',
      [operationId, adapter, nft, tokenId, split.sellerGross, BigInt(endTime), encodeListingParams(parameters)],
      'NftListed',
      { nftContract: nft, tokenId: tokenId.toString(), priceWei: price.toString(), orderHash }
    );

    const listing = await this.listings.save(
      this.listings.create({
        vault_id: vault.id,
        proposal_id: proposalId,
        nft_contract: nft.toLowerCase(),
        token_id: tokenId.toString(),
        price_wei: price.toString(),
        seller_gross_wei: split.sellerGross.toString(),
        adapter: adapter.toLowerCase(),
        order_components: parameters as any,
        order_hash: orderHash,
        expires_at: new Date(endTime * 1000),
        status: EvmNftListingStatus.active,
        list_tx_hash: res.txHash,
      })
    );
    await this.setAssetListing(vault.id, nft, tokenId, AssetStatusListed, Number(price) / 1e18);
    await this.postListingToOpenSea(listing);
    return listing;
  }

  /**
   * Posts an active listing to OpenSea. The vault signs through ERC-1271, so any placeholder
   * signature works on-chain; OpenSea's own validation decides which form it accepts.
   */
  async postListingToOpenSea(listing: EvmNftListing): Promise<void> {
    const errors: string[] = [];
    for (const signature of ['0x', '0x00']) {
      const res = await this.opensea.postListing({ parameters: listing.order_components, signature });
      if (res.ok) {
        await this.listings.update({ id: listing.id }, { opensea_posted: true, opensea_error: null });
        this.logger.log(`Listing ${listing.id} posted to OpenSea (signature ${signature})`);
        return;
      }
      errors.push(`sig ${signature}: ${(res as { error: string }).error}`);
    }
    const error = errors.join(' | ').slice(0, 2000);
    await this.listings.update({ id: listing.id }, { opensea_posted: false, opensea_error: error });
    this.logger.warn(`Listing ${listing.id} not accepted by OpenSea: ${error}`);
  }

  /** Executes a voted NFT_UNLIST: `Vault.cancelNftListing`. */
  async executeUnlist(vault: Vault, action: any): Promise<void> {
    this.assertMarketplaceEnabled(vault);
    const listing = await this.activeListing(vault.id, action.nftContract, action.tokenId);
    if (!listing) throw new Error('no active listing for this NFT');
    await this.cancelListing(vault, listing);
  }

  private async cancelListing(vault: Vault, listing: EvmNftListing): Promise<void> {
    const nft = getAddress(listing.nft_contract);
    const tokenId = BigInt(listing.token_id);
    const res = await this.positionService.sendNftListingTx(
      vault.id,
      'cancelNftListing',
      [nft, tokenId, encodeListingParams(listing.order_components as SeaportOrderParametersJson)],
      'NftListingCancelled',
      { nftContract: nft, tokenId: listing.token_id, listingId: listing.id }
    );
    await this.listings.update(
      { id: listing.id },
      { status: EvmNftListingStatus.cancelled, close_tx_hash: res.txHash }
    );
    const owner = await this.ownerOf(nft, tokenId);
    const backInVault = !!owner && owner.toLowerCase() === vault.contract_address!.toLowerCase();
    // Written off on-chain (left without a sale): no longer a vault asset.
    await this.setAssetListing(vault.id, nft, tokenId, backInVault ? AssetStatusLocked : 'released', null);
  }

  /**
   * Every minute: books proceeds of filled listings (`Vault.settleNftListing`) and withdraws
   * expired ones so the NFT is back in custody.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async processActiveListings(): Promise<void> {
    if (!this.listingAdapter) return;
    const active = await this.listings.find({ where: { status: EvmNftListingStatus.active }, take: 200 });
    for (const listing of active) {
      try {
        const vault = await this.vaults.findOne({ where: { id: listing.vault_id } });
        if (!vault?.contract_address) continue;
        const nft = getAddress(listing.nft_contract);
        const tokenId = BigInt(listing.token_id);
        // Filled is what Seaport says about the order, not who holds the NFT now (the vault
        // settles on the same rule, so a buyer handing the NFT back cannot undo the sale).
        const status = await this.seaportOrderStatus(listing.order_hash as Hex);
        if (!status) continue;
        const owner = await this.ownerOf(nft, tokenId);
        const inVault = !!owner && owner.toLowerCase() === vault.contract_address.toLowerCase();

        if (status.filled) {
          const res = await this.positionService.sendNftListingTx(
            vault.id,
            'settleNftListing',
            [nft, tokenId],
            'NftListingSettled',
            { nftContract: nft, tokenId: listing.token_id, listingId: listing.id, buyer: owner }
          );
          const gross = (res.event?.grossProceeds as bigint | undefined) ?? 0n;
          await this.listings.update(
            { id: listing.id },
            { status: EvmNftListingStatus.sold, close_tx_hash: res.txHash, proceeds_wei: gross.toString() }
          );
          // Sold, then handed back before settlement: the vault holds it again.
          await this.setAssetListing(vault.id, nft, tokenId, inVault ? AssetStatusLocked : AssetStatusSold, null);
          await this.adjustProceedsRow(vault.id, (res.event?.net as bigint | undefined) ?? gross);
          this.events.emit('nft_listing.sold', {
            vaultId: vault.id,
            listingId: listing.id,
            nftContract: listing.nft_contract,
            tokenId: listing.token_id,
            buyer: owner,
            proceedsWei: gross.toString(),
            txHash: res.txHash,
          });
          this.logger.log(`Listing ${listing.id} sold to ${owner}; booked ${gross} wei tx=${res.txHash}`);
        } else if (!inVault || listing.expires_at.getTime() <= Date.now()) {
          // Expired, or the NFT left without a sale (seized or burned): the vault writes it off.
          await this.cancelListing(vault, listing);
          this.logger.log(
            `Listing ${listing.id} ${inVault ? 'expired; NFT back in custody' : 'closed; NFT left without a sale'}`
          );
        } else if (!listing.opensea_posted && Date.now() - listing.created_at.getTime() < 3600_000) {
          // OpenSea may lag behind the listNft block; retry posting for the first hour.
          await this.postListingToOpenSea(listing);
        }
      } catch (err) {
        this.logger.warn(`Listing ${listing.id} processing failed: ${(err as Error).message}`);
      }
    }
  }

  /**
   * Sale proceeds stay in the vault as ETH: keep them as an asset row so the Assets tab and TVL
   * show them (one row per vault: topped up on every sale, reduced by NFT buys).
   */
  /** Books ETH an executed NFT sale brought into the vault. */
  async recordSaleProceeds(vaultId: string, wei: bigint): Promise<void> {
    await this.adjustProceedsRow(vaultId, wei);
  }

  private async adjustProceedsRow(vaultId: string, wei: bigint): Promise<void> {
    if (wei === 0n) return;
    try {
      const where = {
        vault: { id: vaultId },
        type: AssetType.ETH,
        origin_type: AssetOriginType.BOUGHT,
        status: AssetStatus.LOCKED,
        deleted: false,
      };
      const existing = await this.assets.findOne({ where: where as any });
      if (existing) {
        // One SQL update, so concurrent sales and buys cannot overwrite each other.
        await this.assets
          .createQueryBuilder()
          .update()
          .set({ quantity: () => 'GREATEST(quantity + CAST(:delta AS numeric), 0)' } as any)
          .where('id = :id', { id: existing.id })
          .setParameters({ delta: wei.toString() })
          .execute();
      } else if (wei > 0n) {
        await this.assets.save(
          this.assets.create({
            vault: { id: vaultId } as any,
            type: AssetType.ETH,
            policy_id: zeroAddress,
            asset_id: 'eth',
            name: 'ETH',
            decimals: 18,
            quantity: wei.toString() as any,
            status: AssetStatus.LOCKED,
            origin_type: AssetOriginType.BOUGHT,
          })
        );
      }
    } catch (err) {
      this.logger.warn(`Recording sale proceeds for vault ${vaultId} failed: ${(err as Error).message}`);
    }
  }

  /** A contributed NFT sold through `Vault.sellNft` (offer fill) left the vault. */
  async markNftSold(vaultId: string, nft: Address, tokenId: bigint): Promise<void> {
    await this.setAssetListing(vaultId, nft, tokenId, AssetStatusSold, null);
  }

  private async setAssetListing(
    vaultId: string,
    nft: Address,
    tokenId: bigint,
    status: string,
    priceEth: number | null
  ): Promise<void> {
    await this.assets
      .createQueryBuilder()
      .update()
      .set({
        status: status as any,
        listing_market: priceEth != null && status === AssetStatusListed ? 'opensea' : null,
        listing_price: status === AssetStatusListed ? priceEth : null,
        listed_at: status === AssetStatusListed ? new Date() : null,
      } as any)
      .where('vault_id = :vaultId', { vaultId })
      .andWhere('LOWER(policy_id) = :nft', { nft: nft.toLowerCase() })
      .andWhere('asset_id = :tokenId', { tokenId: tokenId.toString() })
      .andWhere('deleted = false')
      .execute()
      .catch(err => this.logger.warn(`Asset row update for ${nft}#${tokenId} failed: ${(err as Error).message}`));
  }

  /** Records which NFT an NFT-buy position holds (the receipt does not say). */
  async recordBoughtNft(
    vault: Vault,
    positionId: bigint,
    nft: Address,
    tokenId: bigint,
    open: { txHash: string; amountConsumed: bigint; positionAmount: bigint; operationId: string }
  ): Promise<void> {
    const where = { vault_id: vault.id, on_chain_position_id: positionId.toString() };
    const existing = await this.positions.findOne({ where });
    if (existing) {
      await this.positions.update(
        { id: existing.id },
        { nft_contract: nft.toLowerCase(), nft_token_id: tokenId.toString() }
      );
      return;
    }
    await this.adjustProceedsRow(vault.id, -open.amountConsumed);
    await this.positions.save(
      this.positions.create({
        ...where,
        adapter: this.adapterAddress,
        protocol: SEAPORT_1_6,
        underlying_asset: zeroAddress,
        amount_deposited: open.amountConsumed.toString(),
        position_asset: this.adapterAddress,
        position_amount: open.positionAmount.toString(),
        status: EvmPositionStatus.active,
        operation_id: open.operationId,
        open_tx_hash: open.txHash,
        nft_contract: nft.toLowerCase(),
        nft_token_id: tokenId.toString(),
      })
    );
  }

  /** NFTs the vault bought through the adapter and still holds. */
  async listBoughtNfts(vaultId: string) {
    const rows = await this.positions.find({
      where: { vault_id: vaultId, status: EvmPositionStatus.active },
      order: { created_at: 'DESC' },
    });
    const held = rows.filter(r => r.nft_contract);
    const ethUsd = await this.prices.getEthPrice().catch(() => 0);
    const images = await Promise.all(
      held.map(r => this.opensea.getNftImageUrl(r.nft_contract!, r.nft_token_id!).catch(() => null))
    );
    return held.map((r, i) => ({
      image: images[i],
      costUsd: ethUsd > 0 && r.amount_deposited ? (Number(r.amount_deposited) / 1e18) * ethUsd : null,
      positionId: r.on_chain_position_id,
      nftContract: r.nft_contract,
      tokenId: r.nft_token_id,
      costWei: r.amount_deposited,
      adapter: r.adapter,
      openTxHash: r.open_tx_hash,
    }));
  }

  // ===========================================================================
  // Internals
  // ===========================================================================

  private async requireRobinhoodVault(vaultId: string): Promise<Vault> {
    const vault = await this.vaults.findOne({ where: { id: vaultId }, relations: ['owner'] });
    if (!vault) throw new NotFoundException('Vault not found');
    if (vault.chain_type !== ChainType.robinhood || !vault.contract_address) {
      throw new BadRequestException('NFT offers are only available on Robinhood vaults');
    }
    this.assertMarketplaceEnabled(vault);
    if (![VaultStatus.locked, VaultStatus.govern].includes(vault.vault_status as VaultStatus)) {
      throw new BadRequestException('Offers can be made once the vault is locked');
    }
    return vault;
  }

  /**
   * Feature flag + vault type gate. Standard Robinhood vaults trade NFTs, with or without an
   * acquire phase; index vaults never do.
   */
  isMarketplaceVault(vault: MarketplaceVaultRef): boolean {
    return (
      this.systemSettings.evmNftMarketplaceEnabled &&
      vault.chain_type === ChainType.robinhood &&
      vault.vault_archetype !== VaultArchetype.index_weighted
    );
  }

  private assertMarketplaceEnabled(vault: MarketplaceVaultRef): void {
    if (!this.systemSettings.evmNftMarketplaceEnabled) {
      throw new BadRequestException('NFT marketplace is disabled');
    }
    if (!this.isMarketplaceVault(vault)) {
      throw new BadRequestException('NFT marketplace is not available on this vault');
    }
  }

  /** The collection refuses transfers sent by a contract, which is how every offer sale moves the NFT. */
  private async offersBlocked(vault: MarketplaceVaultRef, nft: Address, tokenId: bigint): Promise<boolean> {
    if (!vault.contract_address) return false;
    return isContractTransferBlocked(this.client, nft, tokenId, getAddress(vault.contract_address));
  }

  /** Seaport state of a listing order, or null when it cannot be read. */
  private async seaportOrderStatus(orderHash: Hex): Promise<{ filled: boolean; cancelled: boolean } | null> {
    try {
      const [, isCancelled, totalFilled, totalSize] = (await this.client.readContract({
        address: SEAPORT_1_6,
        abi: SEAPORT_ORDER_STATUS_ABI,
        functionName: 'getOrderStatus',
        args: [orderHash],
      })) as readonly [boolean, boolean, bigint, bigint];
      return { filled: totalSize > 0n && totalFilled >= totalSize, cancelled: isCancelled };
    } catch {
      return null;
    }
  }

  private async ownerOf(nft: Address, tokenId: bigint): Promise<Address | null> {
    return this.client
      .readContract({ address: nft, abi: ERC721_MIN_ABI, functionName: 'ownerOf', args: [tokenId] })
      .catch(() => null);
  }

  private async holderOf(vault: Vault): Promise<Address | null> {
    if (!this.adapter) return null;
    const holder: Address = await this.client.readContract({
      address: this.adapter,
      abi: SEAPORT_NFT_ADAPTER_ABI,
      functionName: 'holderOf',
      args: [vault.contract_address as Address],
    });
    return holder === zeroAddress ? null : holder;
  }

  /** Held directly (contributed) or in the vault's NftHolder (bought). */
  async vaultHoldsNft(vault: Vault, nft: Address, tokenId: bigint): Promise<boolean> {
    const owner = await this.ownerOf(nft, tokenId);
    if (!owner) return false;
    const o = owner.toLowerCase();
    if (o === vault.contract_address.toLowerCase()) return true;
    const holder = await this.holderOf(vault);
    return !!holder && o === holder.toLowerCase();
  }

  /**
   * An inline listing is user JSON: check its shape and the seller's signature up front, so holders
   * never vote on an order that can only revert at execution.
   */
  private async assertSignedListing(order: SeaportSignedOrderJson): Promise<void> {
    const p = order.parameters;
    try {
      assertOrderShape(p);
    } catch (err) {
      throw new BadRequestException(`Invalid listing: ${(err as Error).message}`);
    }
    if (typeof order.signature !== 'string' || !/^0x[0-9a-fA-F]*$/.test(order.signature)) {
      throw new BadRequestException('Invalid listing: signature is required');
    }
    if (
      p.totalOriginalConsiderationItems != null &&
      BigInt(p.totalOriginalConsiderationItems) !== BigInt(p.consideration.length)
    ) {
      throw new BadRequestException('Invalid listing: totalOriginalConsiderationItems must equal consideration length');
    }
    const valid = await verifyTypedData({
      address: getAddress(p.offerer),
      domain: seaportDomain(this.chainId),
      types: SEAPORT_EIP712_TYPES,
      primaryType: 'OrderComponents',
      message: orderComponentsMessage(p),
      signature: order.signature as Hex,
    }).catch(() => false);
    if (!valid) throw new BadRequestException('Invalid listing signature');
    const [, isCancelled, totalFilled, totalSize] = (await this.client.readContract({
      address: SEAPORT_1_6,
      abi: SEAPORT_ABI,
      functionName: 'getOrderStatus',
      args: [seaportOrderHash(p)],
    })) as [boolean, boolean, bigint, bigint];
    if (isCancelled || (totalSize > 0n && totalFilled >= totalSize)) {
      throw new BadRequestException('Listing is cancelled or already filled');
    }
  }

  /** Why the offer cannot be filled right now, or null. */
  private async checkLiveness(order: SeaportSignedOrderJson, orderHash: Hex, price: bigint): Promise<string | null> {
    const p = order.parameters;
    const now = Math.floor(Date.now() / 1000);
    if (Number(p.endTime) <= now) return 'expired';

    const [, isCancelled, totalFilled, totalSize] = (await this.client.readContract({
      address: SEAPORT_1_6,
      abi: SEAPORT_ABI,
      functionName: 'getOrderStatus',
      args: [orderHash],
    })) as [boolean, boolean, bigint, bigint];
    if (isCancelled) return 'cancelled on-chain';
    if (totalSize > 0n && totalFilled >= totalSize) return 'already filled';

    const counter = (await this.client.readContract({
      address: SEAPORT_1_6,
      abi: SEAPORT_ABI,
      functionName: 'getCounter',
      args: [p.offerer as Address],
    })) as bigint;
    if (counter !== BigInt(p.counter)) return 'cancelled on-chain';

    const spender =
      p.conduitKey.toLowerCase() === ZERO_KEY
        ? SEAPORT_1_6
        : p.conduitKey.toLowerCase() === OPENSEA_CONDUIT_KEY
          ? OPENSEA_CONDUIT
          : null;
    const [balance, allowance] = await Promise.all([
      this.client.readContract({
        address: this.weth,
        abi: ERC20_MIN_ABI,
        functionName: 'balanceOf',
        args: [p.offerer as Address],
      }) as Promise<bigint>,
      spender
        ? (this.client.readContract({
            address: this.weth,
            abi: ERC20_MIN_ABI,
            functionName: 'allowance',
            args: [p.offerer as Address, spender],
          }) as Promise<bigint>)
        : Promise.resolve(price),
    ]);
    if (balance < price) return 'buyer WETH balance is below the offer';
    if (allowance < price) return 'buyer WETH allowance is below the offer';
    return null;
  }

  /**
   * The listing a BUY action points at: an OpenSea order hash (fetched fresh for `fulfiller`), or
   * an inline signed order (testnet and non-OpenSea Seaport listings).
   */
  private async resolveListing(a: any, fulfiller?: Address): Promise<any> {
    if (a.listingOrder?.parameters) {
      const order = a.listingOrder as SeaportSignedOrderJson;
      await this.assertSignedListing(order);
      return order;
    }
    if (a.listingOrderHash) {
      if (this.opensea.isMock) throw new BadRequestException('OpenSea is not available on testnet; pass listingOrder');
      const f = await this.opensea.getListingFulfillment(a.listingOrderHash, fulfiller ?? this.adapterAddress);
      return fulfiller ? f : f.order;
    }
    throw new BadRequestException('NFT_BUY needs listingOrderHash (OpenSea) or listingOrder');
  }
}

function feeSplitOrZero(order: SeaportSignedOrderJson | null | undefined, seller: string | null) {
  try {
    if (order?.parameters) return splitOrderFees(order, seller);
  } catch {
    // Malformed stored order: show no fee split rather than failing the listing.
  }
  return { marketplaceFeeWei: '0', royaltyFeeWei: '0' };
}

function diffPct(priceWei: string, floorWei: string | null): number | null {
  if (!floorWei || BigInt(floorWei) === 0n) return null;
  return Number(((BigInt(priceWei) - BigInt(floorWei)) * 10_000n) / BigInt(floorWei)) / 100;
}

const UINT = /^\d{1,78}$/;
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const B32 = /^0x[0-9a-fA-F]{64}$/;

/** Rejects malformed order JSON before it reaches BigInt / viem, where it would surface as a 500. */
function assertOrderShape(p: any): void {
  const uint = (v: unknown, f: string): void => {
    if (!UINT.test(String(v))) throw new Error(`${f} must be a uint`);
  };
  const addr = (v: unknown, f: string): void => {
    if (typeof v !== 'string' || !ADDR.test(v)) throw new Error(`${f} must be an address`);
  };
  addr(p.offerer, 'offerer');
  addr(p.zone, 'zone');
  if (typeof p.zoneHash !== 'string' || !B32.test(p.zoneHash)) throw new Error('zoneHash must be bytes32');
  if (typeof p.conduitKey !== 'string' || !B32.test(p.conduitKey)) throw new Error('conduitKey must be bytes32');
  for (const f of ['orderType', 'startTime', 'endTime', 'salt', 'counter']) uint(p[f], f);
  if (!Array.isArray(p.offer) || !Array.isArray(p.consideration)) throw new Error('offer/consideration must be arrays');
  if (p.offer.length > 4 || p.consideration.length > 8) throw new Error('too many items');
  for (const i of [...p.offer, ...p.consideration]) {
    addr(i?.token, 'item.token');
    for (const f of ['itemType', 'identifierOrCriteria', 'startAmount', 'endAmount']) uint(i?.[f], `item.${f}`);
  }
  for (const c of p.consideration) addr(c.recipient, 'item.recipient');
  if (p.totalOriginalConsiderationItems != null) {
    uint(p.totalOriginalConsiderationItems, 'totalOriginalConsiderationItems');
  }
}

function parseAddress(value: string): Address {
  try {
    return getAddress(value);
  } catch {
    throw new BadRequestException(`Invalid address ${value}`);
  }
}
