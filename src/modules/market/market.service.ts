import { Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository, SelectQueryBuilder } from 'typeorm';

import { transformImageToUrl } from '../../helpers';

import { GetMarketsResponse, MarketItem, MarketItemWithOHLCV } from './dto/get-markets-response.dto';
import { Currency, GetMarketsDto, MarketSortField, SortOrder } from './dto/get-markets.dto';
import { MarketOhlcvSeries } from './dto/market-ohlcv.dto';

import { Market } from '@/database/market.entity';
import { Vault } from '@/database/vault.entity';
import { DexHunterPricingClient } from '@/modules/dexhunter/dexhunter-pricing.client';
import { SystemSettingsService } from '@/modules/globals/system-settings/system-settings.service';
import { PriceService } from '@/modules/price/price.service';
import { TapToolsClient } from '@/modules/taptools/taptools.client';
import { MarketTokenKind, MarketType } from '@/types/market.types';
import { ChainType, VAULT_STATUSES_WITH_VT_TOKENS } from '@/types/vault.types';

interface Cardano24hStats {
  volumeAda: number;
  highAda: number | null;
  lowAda: number | null;
  sparklineAda: number[];
}

@Injectable()
export class MarketService implements OnModuleInit {
  private readonly logger = new Logger(MarketService.name);
  private isMainnet: boolean;

  constructor(
    @InjectRepository(Market)
    private readonly marketRepository: Repository<Market>,
    @InjectRepository(Vault)
    private readonly vaultRepository: Repository<Vault>,
    private readonly configService: ConfigService,
    private readonly systemSettingsService: SystemSettingsService,
    private readonly priceService: PriceService,
    private readonly tapToolsClient: TapToolsClient,
    private readonly dexHunterClient: DexHunterPricingClient
  ) {}

  onModuleInit(): void {
    this.isMainnet = this.configService.get<string>('CARDANO_NETWORK') === 'mainnet';
  }

  async listRobinhoodTokens(tokenKind: MarketTokenKind): Promise<Market[]> {
    return this.marketRepository.find({
      where: {
        type: MarketType.robinhood_token,
        token_kind: tokenKind,
      },
      order: { score: 'DESC' },
    });
  }

  async findRobinhoodTokenByContract(address: string): Promise<Market | null> {
    return this.marketRepository.findOne({
      where: {
        type: MarketType.robinhood_token,
        contract_address: address.toLowerCase(),
      },
    });
  }

  /** Vault tokens for the public Tokens table. Mainnet requires a DEX LP; testnet uses our NAV. */
  async listVaultLpTokens(chainType: ChainType) {
    const [adaPrice, ethPrice] = await Promise.all([this.priceService.getAdaPrice(), this.priceService.getEthPrice()]);

    if (!this.isMainnet) {
      return this.listTestnetVaultTokens(chainType, adaPrice, ethPrice);
    }

    const queryBuilder = this.createBaseQuery()
      .andWhere('market.type = :type', { type: MarketType.vault_token })
      .andWhere('vault.has_active_lp = true')
      // A terminating / burned vault's VT is being redeemed and burned — no longer a listed token.
      .andWhere('vault.vault_status IN (:...vtStatuses)', { vtStatuses: VAULT_STATUSES_WITH_VT_TOKENS })
      .andWhere('vault.chain_type = :chainType', { chainType });

    const hiddenIds = this.systemSettingsService.hiddenMainnetVaultIds;
    if (hiddenIds.length > 0) {
      queryBuilder.andWhere('market.vault_id NOT IN (:...hiddenIds)', { hiddenIds });
    }

    const items = await queryBuilder.getMany();
    const [holders, stats] = await Promise.all([
      this.holderCountsByVault(items.map(item => item.vault_id)),
      Promise.all(items.map(item => this.getCardano24hStats(item))),
    ]);
    return items.map((item, i) =>
      this.mapVaultMarketToTokenRow(item, adaPrice, ethPrice, holders.get(item.vault_id), stats[i])
    );
  }

  /**
   * 24h volume / high / low / sparkline (all in ADA) from DexHunter hourly candles.
   * Only for mainnet Cardano vaults with an active LP; null when DexHunter has no candles.
   */
  private async getCardano24hStats(item: Market): Promise<Cardano24hStats | null> {
    const vault = item.vault;
    if (!this.isMainnet || !vault?.has_active_lp || vault.chain_type !== ChainType.cardano) return null;
    if (!vault.script_hash || !vault.asset_vault_name) return null;
    try {
      const candles = await this.dexHunterClient.getTokenOHLCV(vault.script_hash, vault.asset_vault_name, '1h', 24);
      if (!candles?.length) return null;
      const highs = candles.map(c => Number(c.high)).filter(v => Number.isFinite(v) && v > 0);
      const lows = candles.map(c => Number(c.low)).filter(v => Number.isFinite(v) && v > 0);
      return {
        volumeAda: candles.reduce((sum, c) => sum + (Number(c.volume) || 0), 0),
        highAda: highs.length ? Math.max(...highs) : null,
        lowAda: lows.length ? Math.min(...lows) : null,
        sparklineAda: candles.map(c => Number(c.close)).filter(v => Number.isFinite(v)),
      };
    } catch (error) {
      this.logger.warn(`24h stats unavailable for vault ${item.vault_id}: ${(error as Error).message}`);
      return null;
    }
  }

  /**
   * Holders per vault from its latest snapshot — the same count the vault page shows
   * (`tokenHolders`): addresses with a positive VT balance. EVM snapshots exclude the vault and
   * pool; Uniswap position owners (`lp_balances`) count, like `countSnapshotRecipients`. Vaults without a snapshot are left out.
   */
  private async holderCountsByVault(vaultIds: string[]): Promise<Map<string, number>> {
    const ids = [...new Set(vaultIds.filter(Boolean))];
    if (!ids.length) return new Map();
    try {
      const rows: Array<{ vault_id: string; holders: string }> = await this.marketRepository.query(
        `SELECT DISTINCT ON (s.vault_id) s.vault_id,
                (SELECT COUNT(DISTINCT lower(trim(b.key)))
                   FROM (SELECT * FROM jsonb_each_text(s.address_balances)
                         UNION ALL
                         SELECT * FROM jsonb_each_text(COALESCE(s.lp_balances, '{}'::jsonb))) b
                  WHERE trim(b.key) <> '' AND b.value ~ '^[0-9]+(\\.[0-9]+)?$' AND b.value::numeric > 0) AS holders
           FROM snapshot s
          WHERE s.vault_id = ANY($1::uuid[])
          ORDER BY s.vault_id, s.created_at DESC`,
        [ids]
      );
      return new Map(rows.map(row => [row.vault_id, Number(row.holders)]));
    } catch (error) {
      // Holders are a display stat; the token list must still load without them.
      this.logger.warn(`Holder counts unavailable: ${(error as Error).message}`);
      return new Map();
    }
  }

  /** Preprod has no DexHunter/TapTools index for VT — list locked vaults with NAV from our TVL. */
  private async listTestnetVaultTokens(chainType: ChainType, adaPrice: number, ethPrice: number) {
    const vaults = await this.vaultRepository
      .createQueryBuilder('vault')
      .leftJoinAndSelect('vault.social_links', 'social_links')
      .leftJoinAndSelect('vault.vault_image', 'vault_image')
      .leftJoinAndSelect('vault.ft_token_img', 'ft_token_img')
      .leftJoinAndSelect('vault.tags', 'tags')
      .where('vault.chain_type = :chainType', { chainType })
      .andWhere('vault.vault_status IN (:...statuses)', { statuses: VAULT_STATUSES_WITH_VT_TOKENS })
      .andWhere('(vault.vault_token_ticker IS NOT NULL OR vault.script_hash IS NOT NULL)')
      .getMany();

    if (vaults.length === 0) return [];

    const markets = await this.marketRepository.find({
      where: { vault_id: In(vaults.map(vault => vault.id)) },
    });
    const marketByVaultId = new Map(markets.map(market => [market.vault_id, market]));
    const holders = await this.holderCountsByVault(vaults.map(vault => vault.id));

    return vaults.map(vault => {
      const existing = marketByVaultId.get(vault.id);
      const item = existing
        ? Object.assign(existing, { vault })
        : this.marketRepository.create({
            id: vault.id,
            vault_id: vault.id,
            type: MarketType.vault_token,
            vault,
          });
      return this.mapVaultMarketToTokenRow(item, adaPrice, ethPrice, holders.get(vault.id));
    });
  }

  /** Single vault token in the same shape as the Tokens table, including swap/copy identity. */
  async getVaultTokenById(id: string) {
    const rawItem = await this.getRawMarketByVaultIdWithRelations(id);
    const [adaPrice, ethPrice, holders, stats] = await Promise.all([
      this.priceService.getAdaPrice(),
      this.priceService.getEthPrice(),
      this.holderCountsByVault([rawItem.vault_id]),
      this.getCardano24hStats(rawItem),
    ]);
    return this.mapVaultMarketToTokenRow(rawItem, adaPrice, ethPrice, holders.get(rawItem.vault_id), stats);
  }

  async getMarkets(query: GetMarketsDto): Promise<GetMarketsResponse> {
    const { page = 1, limit = 10 } = query;
    const adaPrice = await this.priceService.getAdaPrice();
    const ethPrice = await this.priceService.getEthPrice();

    const queryBuilder = this.createBaseQuery();

    this.applyVisibilityFilters(queryBuilder, query.type);
    this.applySearchAndRangeFilters(queryBuilder, query, adaPrice, ethPrice);
    this.applySorting(queryBuilder, query.sortBy, query.sortOrder, query.currency);

    queryBuilder.skip((page - 1) * limit).take(limit);

    const [items, total] = await queryBuilder.getManyAndCount();

    return {
      items: items.map(item => this.mapMarketToItem(item, adaPrice)),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async getMarketById(vaultId: string): Promise<MarketItem> {
    const rawItem = await this.getRawMarketByVaultIdWithRelations(vaultId);
    const adaPrice = await this.priceService.getAdaPrice();
    return this.mapMarketToItem(rawItem, adaPrice);
  }

  async getMarketByIdWithOHLCV(vaultId: string, interval: string = '1h'): Promise<MarketItemWithOHLCV> {
    const rawMarket = await this.getRawMarketByVaultId(vaultId);
    const adaPrice = await this.priceService.getAdaPrice();
    const baseMarketData = this.mapMarketToItem(rawMarket, adaPrice);

    const vaultScriptHash = rawMarket.vault?.script_hash;
    const vaultAssetName = rawMarket.vault?.asset_vault_name;
    const hasDexIdentity = Boolean(vaultScriptHash && vaultAssetName);
    const shouldFetchDex = this.isMainnet && Boolean(rawMarket.vault?.has_active_lp) && hasDexIdentity;
    let ohlcv = null;

    if (shouldFetchDex) {
      ohlcv = await this.tapToolsClient.getTokenOHLCV(vaultScriptHash, vaultAssetName, interval);

      if (!ohlcv) {
        ohlcv = await this.dexHunterClient.getTokenOHLCV(vaultScriptHash, vaultAssetName, interval);

        if (ohlcv) {
          this.logger.log(`DexHunter OHLCV fallback successful for vault ${vaultId}`);
        } else {
          this.logger.warn(`Both TapTools and DexHunter OHLCV unavailable for vault ${vaultId}`);
        }
      }
    } else if (hasDexIdentity && !shouldFetchDex) {
      this.logger.debug(`Skipping DEX OHLCV for vault ${vaultId} (testnet or no active LP)`);
    }
    const {
      id,
      vault_id,
      type,
      name,
      ticker,
      token_image,
      chain_type,
      contract_address,
      script_hash,
      asset_vault_name,
      supply,
      price_change_24h,
      price_change_7d,
      price_change_30d,
      price_ada,
      price_usd,
      tvl_ada,
      tvl_usd,
      fdv_ada,
      fdv_usd,
      delta,
    } = baseMarketData;

    const vault = rawMarket.vault;
    const supplyValue =
      supply != null ? Number(supply) : vault?.ft_token_supply != null ? Number(vault.ft_token_supply) : null;
    const derivedPriceAda = this.deriveNavPriceAda(
      price_ada != null ? Number(price_ada) : null,
      fdv_ada,
      tvl_ada,
      supplyValue
    );

    if ((!ohlcv || ohlcv.length === 0) && derivedPriceAda && derivedPriceAda > 0) {
      ohlcv = this.buildFallbackOhlcv(derivedPriceAda, interval, vault?.locked_at || vault?.created_at);
    }

    const resolvedPriceAda = derivedPriceAda ?? price_ada;
    const resolvedPriceUsd = resolvedPriceAda != null && adaPrice > 0 ? resolvedPriceAda * adaPrice : price_usd;

    return {
      id,
      vault_id,
      type,
      name,
      ticker,
      token_image,
      chain_type,
      contract_address,
      script_hash,
      asset_vault_name,
      supply,
      mcap: rawMarket.mcap,
      price_change_24h,
      price_change_7d,
      price_change_30d,
      price_ada: resolvedPriceAda,
      price_usd: resolvedPriceUsd,
      tvl_ada,
      tvl_usd,
      fdv_ada,
      fdv_usd,
      adaPrice,
      fdv_tvl: delta,
      ohlcv: ohlcv || [],
    };
  }

  /** Flat NAV series used when DexHunter/TapTools have no candles (typical on preprod). */
  private buildFallbackOhlcv(priceAda: number, interval: string, createdAt?: Date): MarketOhlcvSeries {
    const now = Math.floor(Date.now() / 1000);
    const stepByInterval: Record<string, number> = {
      '1h': 3600,
      '1d': 86400,
      '1w': 86400 * 7,
    };
    const countByInterval: Record<string, number> = {
      '1h': 48,
      '1d': 90,
      '1w': 52,
    };
    const step = stepByInterval[interval] || 86400;
    const count = countByInterval[interval] || 30;
    const end = Math.floor(now / step) * step;
    const created = createdAt ? Math.floor(new Date(createdAt).getTime() / 1000) : NaN;
    const earliest = Number.isFinite(created) ? created : end - count * step;
    let start = Math.max(earliest, end - (count - 1) * step);
    start = Math.floor(start / step) * step;
    const points: MarketOhlcvSeries = [];

    for (let time = start; time <= end; time += step) {
      points.push({
        time,
        open: priceAda,
        high: priceAda,
        low: priceAda,
        close: priceAda,
        volume: 0,
      });
    }

    if (points.length === 0) {
      points.push({ time: end || now, open: priceAda, high: priceAda, low: priceAda, close: priceAda, volume: 0 });
    }

    return points;
  }

  private toFiniteNumber(value: unknown): number | null {
    if (value == null || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  private deriveNavPriceAda(priceAda: number | null, fdvAda: unknown, tvlAda: unknown, supply: unknown): number | null {
    if (priceAda != null && priceAda > 0) return priceAda;
    const supplyNum = this.toFiniteNumber(supply);
    if (!(supplyNum && supplyNum > 0)) return priceAda;
    const fdv = this.toFiniteNumber(fdvAda);
    if (fdv && fdv > 0) return fdv / supplyNum;
    const tvl = this.toFiniteNumber(tvlAda);
    if (tvl && tvl > 0) return tvl / supplyNum;
    return priceAda;
  }

  private createBaseQuery(): SelectQueryBuilder<Market> {
    return this.marketRepository
      .createQueryBuilder('market')
      .leftJoinAndSelect('market.vault', 'vault')
      .leftJoinAndSelect('vault.social_links', 'social_links')
      .leftJoinAndSelect('vault.vault_image', 'vault_image')
      .leftJoinAndSelect('vault.ft_token_img', 'ft_token_img')
      .leftJoinAndSelect('vault.tags', 'tags');
  }

  private applyVisibilityFilters(queryBuilder: SelectQueryBuilder<Market>, type?: MarketType): void {
    if (type === MarketType.robinhood_token) {
      queryBuilder.andWhere('market.type = :type', { type });
    } else {
      queryBuilder
        .andWhere('vault.has_active_lp = true')
        .andWhere('vault.vault_status IN (:...vtStatuses)', { vtStatuses: VAULT_STATUSES_WITH_VT_TOKENS });
      if (type) {
        queryBuilder.andWhere('market.type = :type', { type });
      }
    }

    if (this.isMainnet) {
      const hiddenIds = this.systemSettingsService.hiddenMainnetVaultIds;
      if (hiddenIds.length > 0) {
        queryBuilder.andWhere('(market.vault_id IS NULL OR market.vault_id NOT IN (:...hiddenIds))', { hiddenIds });
      }
    }
  }

  private applySearchAndRangeFilters(
    queryBuilder: SelectQueryBuilder<Market>,
    query: GetMarketsDto,
    adaPrice: number,
    ethPrice: number
  ): void {
    const { ticker, currency = Currency.ADA } = query;

    if (ticker) {
      queryBuilder.andWhere('(vault.vault_token_ticker ILIKE :ticker OR market.symbol ILIKE :ticker)', {
        ticker: `%${ticker}%`,
      });
    }

    // Price columns (vt_price, fdv, fdv_per_asset) are stored in ADA.
    // priceDivider converts the requested-currency input back to ADA.
    // tvlDivider converts the requested-currency TVL input to the tvlField's currency.
    let priceDivider = 1;
    let tvlField = 'vault.total_assets_cost_ada';
    const tvlDivider = 1;

    switch (currency) {
      case Currency.USD:
        priceDivider = adaPrice > 0 ? adaPrice : 1;
        tvlField = 'vault.total_assets_cost_usd';
        break;
      case Currency.ETH:
        // Price columns are ADA-denominated with no ETH column; convert ETH input back to ADA.
        priceDivider = ethPrice > 0 && adaPrice > 0 ? adaPrice / ethPrice : 1;
        // TVL has a dedicated ETH column, so the input is compared directly.
        tvlField = 'vault.total_assets_cost_eth';
        break;
      case Currency.ADA:
      default:
        // Defaults already set: priceDivider = 1, tvlField = ADA column.
        break;
    }

    this.addRangeCondition(queryBuilder, 'vault.vt_price', 'Price', query.minPrice, query.maxPrice, priceDivider);
    this.addRangeCondition(queryBuilder, 'vault.fdv', 'Fdv', query.minFdv, query.maxFdv, priceDivider);
    this.addRangeCondition(queryBuilder, tvlField, 'Tvl', query.minTvl, query.maxTvl, tvlDivider);
    this.addRangeCondition(queryBuilder, 'vault.fdv_tvl', 'Delta', query.minDelta, query.maxDelta);
    this.addRangeCondition(
      queryBuilder,
      'market.fdv_per_asset',
      'FdvPerAsset',
      query.minFdvPerAsset,
      query.maxFdvPerAsset,
      priceDivider
    );
  }

  private addRangeCondition(
    queryBuilder: SelectQueryBuilder<Market>,
    dbField: string,
    paramName: string,
    min?: number,
    max?: number,
    divider: number = 1
  ): void {
    const minVal = min != null ? min / divider : null;
    const maxVal = max != null ? max / divider : null;

    if (minVal != null && maxVal != null) {
      queryBuilder.andWhere(`${dbField} BETWEEN :min${paramName} AND :max${paramName}`, {
        [`min${paramName}`]: minVal,
        [`max${paramName}`]: maxVal,
      });
    } else if (minVal != null) {
      queryBuilder.andWhere(`${dbField} >= :min${paramName}`, { [`min${paramName}`]: minVal });
    } else if (maxVal != null) {
      queryBuilder.andWhere(`${dbField} <= :max${paramName}`, { [`max${paramName}`]: maxVal });
    }
  }

  private applySorting(
    queryBuilder: SelectQueryBuilder<Market>,
    sortBy?: MarketSortField,
    sortOrder: SortOrder = SortOrder.DESC,
    currency: Currency = Currency.ADA
  ): void {
    if (!sortBy) {
      queryBuilder.orderBy('market.created_at', sortOrder);
      return;
    }

    const tvlField = currency === Currency.USD ? 'vault.total_assets_cost_usd' : 'vault.total_assets_cost_ada';

    const sortFieldMap: Record<MarketSortField, string> = {
      [MarketSortField.ticker]: 'COALESCE(vault.vault_token_ticker, market.symbol)',
      [MarketSortField.price]: 'vault.vt_price',
      [MarketSortField.tvl]: tvlField,
      [MarketSortField.fdv]: 'vault.fdv',
      [MarketSortField.supply]: 'vault.ft_token_supply',
      [MarketSortField.fdvPerAsset]: 'market.fdv_per_asset',
      [MarketSortField.priceChange1h]: 'market.price_change_1h',
      [MarketSortField.priceChange24h]: 'market.price_change_24h',
      [MarketSortField.priceChange7d]: 'market.price_change_7d',
      [MarketSortField.priceChange30d]: 'market.price_change_30d',
      [MarketSortField.delta]: 'vault.fdv_tvl',
      [MarketSortField.createdAt]: 'market.created_at',
      [MarketSortField.updatedAt]: 'market.updated_at',
    };

    const dbField = sortFieldMap[sortBy] || 'market.created_at';
    queryBuilder.orderBy(dbField, sortOrder);
  }

  /** Minimal load: only market + vault. Use for OHLCV endpoint where relations are not needed. */
  private async getRawMarketByVaultId(vaultId: string): Promise<Market> {
    return this.findRawMarket(vaultId, false);
  }

  /** Full load: vault + social_links, vault_image, ft_token_img, tags. Use for getMarketById. */
  private async getRawMarketByVaultIdWithRelations(vaultId: string): Promise<Market> {
    return this.findRawMarket(vaultId, true);
  }

  private async findRawMarket(id: string, withRelations: boolean): Promise<Market> {
    const queryBuilder = withRelations
      ? this.createBaseQuery()
      : this.marketRepository.createQueryBuilder('market').leftJoinAndSelect('market.vault', 'vault');

    // `id` is bound as uuid for market.id / vault_id. A second text param is required for LOWER(),
    // otherwise Postgres infers uuid and throws `function lower(uuid) does not exist` (HTTP 500).
    const item = await queryBuilder
      .where(
        "(market.vault_id = :id OR market.id = :id OR LOWER(COALESCE(market.contract_address, '')) = LOWER(:contractId))",
        { id, contractId: id }
      )
      .getOne();

    if (item) {
      return item;
    }

    const vaultQuery = withRelations
      ? this.vaultRepository
          .createQueryBuilder('vault')
          .leftJoinAndSelect('vault.social_links', 'social_links')
          .leftJoinAndSelect('vault.vault_image', 'vault_image')
          .leftJoinAndSelect('vault.ft_token_img', 'ft_token_img')
          .leftJoinAndSelect('vault.tags', 'tags')
      : this.vaultRepository.createQueryBuilder('vault');

    const vault = await vaultQuery.where('vault.id = :id', { id }).getOne();
    if (!vault) {
      throw new NotFoundException(`Market not found for ${id}`);
    }

    return this.marketRepository.create({
      id: vault.id,
      vault_id: vault.id,
      type: MarketType.vault_token,
      vault,
    });
  }

  private mapVaultMarketToTokenRow(
    item: Market,
    adaPrice: number,
    ethPrice: number,
    holdersCount?: number,
    stats?: Cardano24hStats | null
  ) {
    const mapped = this.mapMarketToItem(item, adaPrice);
    const priceUsd = mapped.price_usd;
    const fdvUsd = mapped.fdv_usd;
    // `markets.mcap` defaults to 0 when no source knows circulating supply — fall back to FDV then.
    const mcapAda = item.mcap != null && Number(item.mcap) > 0 ? Number(item.mcap) : null;
    const mcapUsd = mcapAda != null && adaPrice > 0 ? mcapAda * adaPrice : fdvUsd;
    const liqAda = item.totalAdaLiquidity != null ? Number(item.totalAdaLiquidity) : mapped.tvl_ada;
    const liqUsd = liqAda != null && adaPrice > 0 ? liqAda * adaPrice : mapped.tvl_usd;
    const priceEth = priceUsd != null && ethPrice > 0 ? priceUsd / ethPrice : null;
    const fdvEth = fdvUsd != null && ethPrice > 0 ? fdvUsd / ethPrice : null;
    const mcapEth = mcapUsd != null && ethPrice > 0 ? mcapUsd / ethPrice : null;
    const adaToUsd = (v: number | null | undefined) => (v != null && adaPrice > 0 ? v * adaPrice : null);
    const usdToEth = (v: number | null) => (v != null && ethPrice > 0 ? v / ethPrice : null);
    const volume24hUsd = adaToUsd(stats?.volumeAda);
    const high24hUsd = adaToUsd(stats?.highAda);
    const low24hUsd = adaToUsd(stats?.lowAda);
    const liqEth = liqUsd != null && ethPrice > 0 ? liqUsd / ethPrice : null;
    // FDV/TVL from the same FDV and vault TVL the row shows (works for EVM vaults, which never
    // get the stored ratio outside index revaluation); stored vault.fdv_tvl is the fallback.
    const fdvAdaNum = mapped.fdv_ada != null ? Number(mapped.fdv_ada) : null;
    const tvlAdaNum = mapped.tvl_ada != null ? Number(mapped.tvl_ada) : null;
    const storedFdvTvl =
      item.vault?.fdv_tvl != null && Number(item.vault.fdv_tvl) > 0 ? Number(item.vault.fdv_tvl) : null;
    const fdvTvl =
      fdvAdaNum != null && fdvAdaNum > 0 && tvlAdaNum != null && tvlAdaNum > 0 ? fdvAdaNum / tvlAdaNum : storedFdvTvl;

    return {
      id: mapped.vault_id,
      vault_id: mapped.vault_id,
      symbol: mapped.ticker,
      name: mapped.name || mapped.ticker,
      image: mapped.token_image || mapped.vault_image,
      price_usd: priceUsd,
      price_ada: mapped.price_ada,
      price_eth: priceEth,
      market_cap: mcapUsd,
      market_cap_ada: mcapAda ?? mapped.fdv_ada,
      market_cap_eth: mcapEth,
      fdv: fdvUsd,
      fdv_ada: mapped.fdv_ada,
      fdv_eth: fdvEth,
      fdv_tvl: fdvTvl,
      volume_24h: volume24hUsd,
      volume_24h_ada: stats?.volumeAda ?? null,
      volume_24h_eth: usdToEth(volume24hUsd),
      liquidity_usd: liqUsd,
      liquidity_ada: liqAda,
      liquidity_eth: liqEth,
      change_24h: mapped.price_change_24h,
      high_24h: high24hUsd,
      high_24h_ada: stats?.highAda ?? null,
      high_24h_eth: usdToEth(high24hUsd),
      low_24h: low24hUsd,
      low_24h_ada: stats?.lowAda ?? null,
      low_24h_eth: usdToEth(low24hUsd),
      sparkline: adaPrice > 0 ? (stats?.sparklineAda ?? []).map(v => v * adaPrice) : ([] as number[]),
      holders_count: holdersCount ?? null,
      source: 'vault' as const,
      asset_class: 'vault_token' as const,
      chain_type: mapped.chain_type,
      contract_address: mapped.contract_address,
      script_hash: mapped.script_hash ?? null,
      asset_vault_name: mapped.asset_vault_name ?? null,
      has_active_lp: Boolean(item.vault?.has_active_lp),
      tags: (item.vault?.tags ?? []).map(tag => tag.name),
      // Vault tokens are minted when the vault locks; the market row is a fallback for older vaults.
      minted_at: item.vault?.locked_at ?? item.created_at ?? null,
    };
  }

  private mapMarketToItem(item: Market, adaPrice: number = 0): MarketItem {
    const vault = item.vault;
    const hasAdaPrice = adaPrice > 0;

    const standalonePriceUsd = item.price_usd != null ? Number(item.price_usd) : null;
    const standaloneFdvUsd = item.fdv != null ? Number(item.fdv) : null;
    const listedPriceAda =
      vault?.vt_price != null && Number(vault.vt_price) > 0
        ? Number(vault.vt_price)
        : standalonePriceUsd != null && hasAdaPrice
          ? standalonePriceUsd / adaPrice
          : null;
    const fdvAda = vault?.fdv ?? (standaloneFdvUsd != null && hasAdaPrice ? standaloneFdvUsd / adaPrice : null);
    const tvlAda = vault?.total_assets_cost_ada ?? null;
    const tvlUsd = vault?.total_assets_cost_usd ?? (item.liquidity_usd != null ? Number(item.liquidity_usd) : null);
    const supply = vault?.ft_token_supply ?? (item.totalSupply != null ? Number(item.totalSupply) : undefined);
    const priceAda = this.deriveNavPriceAda(listedPriceAda, fdvAda, tvlAda, supply);
    const fdvPerAssetAda = item.fdv_per_asset ?? null;

    const ticker = vault?.vault_token_ticker || item.symbol || null;
    const tokenImage = vault?.ft_token_img ? transformImageToUrl(vault.ft_token_img as any) : item.image_url || null;
    const mappedPriceUsd = priceAda != null && hasAdaPrice ? priceAda * adaPrice : standalonePriceUsd;
    const mappedFdvUsd = fdvAda != null && hasAdaPrice ? fdvAda * adaPrice : standaloneFdvUsd;

    return {
      id: item.id,
      vault_id: item.vault_id,
      type: item.type,
      token_kind: item.token_kind,
      name: item.name || vault?.name || null,
      contract_address: item.contract_address || vault?.contract_address || null,
      supply,
      price_change_1h: item.price_change_1h,
      price_change_24h: item.price_change_24h,
      price_change_7d: item.price_change_7d,
      price_change_30d: item.price_change_30d,
      delta: vault?.fdv_tvl ?? item.delta ?? null,
      fdv_per_asset_ada: fdvPerAssetAda,
      fdv_per_asset_usd: fdvPerAssetAda != null && hasAdaPrice ? fdvPerAssetAda * adaPrice : null,
      created_at: item.created_at,
      updated_at: item.updated_at,

      ticker,
      price_ada: priceAda,
      price_usd: mappedPriceUsd,
      tvl_ada: tvlAda,
      tvl_usd: tvlUsd,
      fdv_ada: fdvAda,
      fdv_usd: mappedFdvUsd,
      chain_type: vault?.chain_type ?? null,
      script_hash: vault?.script_hash ?? null,
      asset_vault_name: vault?.asset_vault_name ?? null,

      vault_image: vault?.vault_image ? transformImageToUrl(vault.vault_image as any) : item.image_url || null,
      token_image: tokenImage,
      social_links: vault?.social_links || [],
      tags: vault?.tags || [],
    };
  }
}
