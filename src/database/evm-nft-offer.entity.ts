import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

import { ColumnBigintStringTransformer } from './column-bigint-string.transformer';
import { Vault } from './vault.entity';

export enum EvmNftOfferStatus {
  active = 'active',
  cancelled = 'cancelled',
  expired = 'expired',
  invalid = 'invalid',
  filled = 'filled',
}

/**
 * A buyer's signed Seaport 1.6 offer (WETH) for an NFT a Robinhood vault holds. No escrow: the
 * WETH stays in the buyer's wallet until a SELL proposal fills the order on-chain.
 */
@Entity('evm_nft_offers')
@Index(['vault_id', 'status'])
@Index(['nft_contract', 'token_id'])
@Index(['order_hash'], { unique: true })
export class EvmNftOffer {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @ManyToOne(() => Vault, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'vault_id' })
  vault: Vault;

  @Column({ name: 'vault_id', type: 'uuid' })
  vault_id: string;

  /** Lower-cased. */
  @Column({ name: 'nft_contract', type: 'varchar', length: 42 })
  nft_contract: string;

  @Column({ name: 'token_id', type: 'varchar' })
  token_id: string;

  /** Offerer (lower-cased). */
  @Column({ name: 'buyer', type: 'varchar', length: 42 })
  buyer: string;

  @Column({ name: 'buyer_user_id', type: 'uuid', nullable: true })
  buyer_user_id?: string | null;

  /** Total WETH the buyer pays. */
  @Column({
    name: 'price_wei',
    type: 'numeric',
    precision: 78,
    scale: 0,
    transformer: new ColumnBigintStringTransformer(),
  })
  price_wei: string;

  /** What the vault receives before its trade fee: price minus fee / royalty items. */
  @Column({
    name: 'seller_gross_wei',
    type: 'numeric',
    precision: 78,
    scale: 0,
    transformer: new ColumnBigintStringTransformer(),
  })
  seller_gross_wei: string;

  @Column({ name: 'payment_asset', type: 'varchar', length: 42 })
  payment_asset: string;

  /** `{ parameters, signature }` as signed (Seaport OrderComponents incl. counter). */
  @Column({ name: 'seaport_order', type: 'jsonb' })
  seaport_order: Record<string, any>;

  @Column({ name: 'order_hash', type: 'varchar', length: 66 })
  order_hash: string;

  /** 'app' for offers made in L4VA, 'opensea' for imported ones. */
  @Column({ name: 'source', type: 'varchar', default: 'app' })
  source: string;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expires_at: Date;

  @Column({ name: 'status', type: 'enum', enum: EvmNftOfferStatus, default: EvmNftOfferStatus.active })
  status: EvmNftOfferStatus;

  @Column({ name: 'invalid_reason', type: 'varchar', nullable: true })
  invalid_reason?: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  created_at: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updated_at: Date;
}
