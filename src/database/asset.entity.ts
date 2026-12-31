import { Expose } from 'class-transformer';
import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  JoinColumn,
  BeforeInsert,
  BeforeUpdate,
  ValueTransformer,
} from 'typeorm';

import { acquireLovelace } from '../common/cardano/acquire-lovelace';
import { AssetType, AssetStatus, AssetOriginType } from '../types/asset.types';

import { ColumnNumericTransformer } from './column-numeric.transformer';
import { Transaction } from './transaction.entity';
import { User } from './user.entity';
import { Vault } from './vault.entity';

export const imageUrlTransformer: ValueTransformer = {
  to: (value: string) => value,
  from: (value: string) => {
    if (!value) return value;

    const protocol = process.env.NODE_ENV === 'dev' ? 'http://' : 'https://';
    const host = process.env.APP_HOST || 'localhost:3000';
    const baseUrl = `${protocol}${host}/api/v1/asset-image/`;

    if (!value.includes('/') && !value.includes(':')) {
      return `${baseUrl}${value}`;
    }

    if (value.startsWith('ipfs://')) {
      const cid = value.split('/').pop();
      return `${baseUrl}${cid}`;
    }

    return value;
  },
};

@Entity('assets')
export class Asset {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'vault_id', nullable: true })
  vault_id: string;

  @ManyToOne(() => Vault, vault => vault.assets)
  @JoinColumn({ name: 'vault_id' })
  vault: Vault; // nullable empty if joined to transaction

  @Expose({ name: 'policyId' })
  @Column({
    name: 'policy_id',
  })
  policy_id: string;

  @Expose({ name: 'assetId' }) // Asset name in hex
  @Column({
    name: 'asset_id',
  })
  asset_id: string;

  @Column({
    type: 'enum',
    enum: AssetType,
  })
  type: AssetType;

  /**
   * Raw quantity of the asset as stored in the database, not adjusted for decimals. For fungible tokens, this represents the total quantity.
   * For NFTs, this is typically 1. The actual value in human-readable form should be calculated using the 'decimals' field when applicable.
   *
   * Native asset unit contract:
   * - ADA rows store quantity in lovelace; older rows hold whole ADA. Read them through normalizedQuantity.
   * - ETH rows store quantity in wei (smallest unit, 1 ETH = 10^18 wei).
   */
  @Column({
    type: 'decimal',
    precision: 30,
    scale: 2,
    default: 0,
    transformer: new ColumnNumericTransformer(),
  })
  quantity: number;

  @Expose({ name: 'floorPrice' }) // Native-unit floor price: ADA for Cardano, ETH for Robinhood (EVM)
  @Column({
    name: 'floor_price',
    type: 'decimal',
    precision: 20,
    scale: 10,
    nullable: true,
    transformer: new ColumnNumericTransformer(),
  })
  floor_price?: number;

  @Expose({ name: 'dexPrice' }) // Native-unit DEX price per whole token: ADA for Cardano, ETH for Robinhood (EVM)
  @Column({
    name: 'dex_price',
    type: 'decimal',
    precision: 20,
    scale: 15,
    nullable: true,
    transformer: new ColumnNumericTransformer(),
  })
  dex_price?: number;

  @Column({ name: 'deleted', type: 'boolean', nullable: false, default: false })
  deleted: boolean;

  @Expose({ name: 'lastValuation' })
  @Column({
    name: 'last_valuation',
    type: 'timestamptz',
    nullable: true,
  })
  last_valuation?: Date;

  @Column({
    type: 'enum',
    enum: AssetStatus,
    default: AssetStatus.PENDING,
  })
  status: AssetStatus;

  @Expose({ name: 'lockedAt' })
  @Column({
    name: 'locked_at',
    type: 'timestamptz',
    nullable: true,
  })
  locked_at?: Date;

  @Expose({ name: 'releasedAt' })
  @Column({
    name: 'released_at',
    type: 'timestamptz',
    nullable: true,
  })
  released_at?: Date;

  @Expose({ name: 'originType' })
  @Column({
    name: 'origin_type',
    type: 'enum',
    enum: AssetOriginType,
    nullable: true,
    comment: 'Source or origin type of the asset (INVESTED, CONTRIBUTED)',
  })
  origin_type?: AssetOriginType;

  @Expose({ name: 'image' })
  @Column({ name: 'image', type: 'text', nullable: true, transformer: imageUrlTransformer })
  image?: string;

  @Expose({ name: 'decimals' })
  @Column({ name: 'decimals', type: 'int', nullable: true })
  decimals?: number;

  @Expose({ name: 'name' })
  @Column({ name: 'name', type: 'text', nullable: true })
  name?: string;

  @Expose({ name: 'description' })
  @Column({ name: 'description', type: 'text', nullable: true })
  description?: string;

  @Column({ type: 'jsonb', nullable: true })
  @Expose({ name: 'metadata' })
  metadata: any;

  @Expose({ name: 'listingMarket' })
  @Column({ name: 'listing_market', type: 'text', nullable: true })
  listing_market?: string;

  @Expose({ name: 'listingPrice' })
  @Column({
    name: 'listing_price',
    type: 'decimal',
    precision: 20,
    scale: 6,
    nullable: true,
    transformer: new ColumnNumericTransformer(),
  })
  listing_price?: number;

  /**
   * For LISTED assets: the marketplace listing tx hash (used for unlist/update).
   *
   * For OFFERED assets (origin_type=OFFERED): the WayUp offer placement tx hash (used for cancel-offer).
   */
  @Expose({ name: 'listingTxHash' })
  @Column({ name: 'listing_tx_hash', type: 'text', nullable: true })
  listing_tx_hash?: string;

  @Expose({ name: 'listedAt' })
  @Column({ name: 'listed_at', type: 'timestamptz', nullable: true })
  listed_at?: Date;

  /**
   * Numeric EVM chain ID (e.g. 46630 for Robinhood testnet).
   * Null for Cardano assets.
   *
   * EVM field mapping:
   *   policy_id → ERC-20 / ERC-721 / ERC-1155 contract address
   *   asset_id  → tokenId as string (ERC-721/1155); null for ERC-20 / native ETH
   */
  @Expose({ name: 'chainId' })
  @Column({ name: 'chain_id', type: 'bigint', nullable: true })
  chain_id?: number;

  @Expose({ name: 'transaction' })
  @ManyToOne(() => Transaction, (transaction: Transaction) => transaction.id)
  @JoinColumn({ name: 'transaction_id' })
  public transaction: Transaction;

  @Expose({ name: 'addedBy' })
  @ManyToOne(() => User, (addedBy: User) => addedBy.id, { nullable: true })
  @JoinColumn({ name: 'added_by' })
  public added_by: User | null;

  @Expose({ name: 'addedAt' })
  @Column({
    name: 'added_at',
    type: 'timestamptz',
    default: () => 'CURRENT_TIMESTAMP',
  })
  added_at: Date;

  @Expose({ name: 'updatedAt' })
  @Column({
    name: 'updated_at',
    type: 'timestamptz',
    default: () => 'CURRENT_TIMESTAMP',
  })
  updated_at: Date;

  @BeforeInsert()
  setAddedAt(): void {
    this.added_at = new Date();
    this.updated_at = new Date();
  }

  @BeforeUpdate()
  updateTimestamp(): void {
    this.updated_at = new Date();
  }

  /**
   * Get normalized (human-readable) quantity
   *
   * Storage formats:
   * - FT tokens: Stored in raw units (e.g., 3,000,000 base units) → normalize by decimals
   * - ADA: Stored in ADA units (e.g., 5250.00 ADA) → already normalized
   * - ETH: Stored in wei → convert to ETH externally when a display value is needed
   * - NFTs: Always 1 → no normalization needed
   *
   * @returns Normalized quantity (e.g., 3.0 tokens instead of 3,000,000 raw units)
   */
  get normalizedQuantity(): number {
    // ADA rows hold ADA or lovelace, depending on when they were written
    if (this.type === AssetType.ADA) {
      return acquireLovelace({ amount: this.quantity }) / 1_000_000;
    }

    // ETH is stored in wei; convert to ETH for API/display.
    if (this.type === AssetType.ETH) {
      return Number((this.quantity / 1_000_000_000_000_000_000).toFixed(6));
    }

    // NFTs are always quantity 1
    if (this.type === AssetType.NFT) {
      return 1;
    }

    // FTs need decimal normalization
    const decimals = this.decimals || 0;
    return decimals > 0 ? this.quantity / Math.pow(10, decimals) : this.quantity;
  }

  /**
   * Get the effective price for this asset
   * Prioritizes floor_price for NFTs, dex_price for FTs
   * ADA always has a price of 1 (1 ADA = 1 ADA)
   * NOTE: For ETH assets, this returns 0 if dex_price/floor_price are not set.
   * ETH assets require special handling with ethPriceInAda from the price service.
   *
   * @returns Price per normalized token in the chain's native unit (ADA for Cardano, ETH for EVM)
   */
  get effectivePrice(): number {
    // ADA is always priced at 1 (1 ADA = 1 ADA)
    if (this.type === AssetType.ADA) {
      return 1;
    }

    if (this.type === AssetType.NFT) {
      return this.floor_price || this.dex_price || 0;
    }
    // ETH is a special case: cannot use this getter for USD conversion.
    // Use ethPriceInAda from price service for proper valuation.
    return this.dex_price || this.floor_price || 0;
  }

  /**
   * Get the total value of this asset in ADA
   * Uses normalized quantity and effective price
   * NOTE: For ETH assets, this will return 0 if effectivePrice is not set.
   * Use service layer calculations with ethPriceInAda for proper USD conversion.
   *
   * NOTE: for EVM (Robinhood) assets prices are stored in ETH, so this returns the value in ETH.
   *
   * @returns Total value in the chain's native unit (ADA for Cardano)
   */
  get valueAda(): number {
    // ETH quantity is persisted in wei and must be converted to ETH for value.
    // WARNING: This getter returns 0 for ETH if dex_price/floor_price not set.
    // Use service layer for proper ETH valuation with current ethPrice.
    if (this.type === AssetType.ETH) {
      return (this.quantity / 1_000_000_000_000_000_000) * this.effectivePrice;
    }

    return this.normalizedQuantity * this.effectivePrice;
  }
}
