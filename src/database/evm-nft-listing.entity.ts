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

export enum EvmNftListingStatus {
  /** `Vault.listNft` confirmed; the order is live. */
  active = 'active',
  /** A buyer filled it; proceeds booked by `Vault.settleNftListing`. */
  sold = 'sold',
  /** Withdrawn through `Vault.cancelNftListing` (unlist proposal or expiry). */
  cancelled = 'cancelled',
}

/**
 * A fixed-price Seaport listing of a vault NFT (`SeaportNftListingAdapter`). The vault itself is
 * the offerer (ERC-1271), so the NFT stays in the vault until a buyer fills the order.
 */
@Entity('evm_nft_listings')
@Index(['vault_id', 'status'])
@Index(['nft_contract', 'token_id'])
@Index(['order_hash'], { unique: true })
export class EvmNftListing {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @ManyToOne(() => Vault, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'vault_id' })
  vault: Vault;

  @Column({ name: 'vault_id', type: 'uuid' })
  vault_id: string;

  @Column({ name: 'proposal_id', type: 'uuid', nullable: true })
  proposal_id?: string | null;

  /** Lower-cased. */
  @Column({ name: 'nft_contract', type: 'varchar', length: 42 })
  nft_contract: string;

  @Column({ name: 'token_id', type: 'varchar' })
  token_id: string;

  /** Price the buyer pays (wei), marketplace fee and royalties included. */
  @Column({
    name: 'price_wei',
    type: 'numeric',
    precision: 78,
    scale: 0,
    transformer: new ColumnBigintStringTransformer(),
  })
  price_wei: string;

  /** Part of the price paid to the vault (before the L4VA trade fee). */
  @Column({
    name: 'seller_gross_wei',
    type: 'numeric',
    precision: 78,
    scale: 0,
    transformer: new ColumnBigintStringTransformer(),
  })
  seller_gross_wei: string;

  @Column({ name: 'adapter', type: 'varchar', length: 42 })
  adapter: string;

  /** Seaport `OrderComponents` (JSON, string numbers). */
  @Column({ name: 'order_components', type: 'jsonb' })
  order_components: Record<string, any>;

  @Column({ name: 'order_hash', type: 'varchar', length: 66 })
  order_hash: string;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expires_at: Date;

  @Column({ name: 'status', type: 'enum', enum: EvmNftListingStatus, default: EvmNftListingStatus.active })
  status: EvmNftListingStatus;

  /** Whether OpenSea accepted the order (the listing is fillable on-chain either way). */
  @Column({ name: 'opensea_posted', type: 'boolean', default: false })
  opensea_posted: boolean;

  @Column({ name: 'opensea_error', type: 'text', nullable: true })
  opensea_error?: string | null;

  @Column({ name: 'list_tx_hash', type: 'varchar', length: 66, nullable: true })
  list_tx_hash?: string | null;

  @Column({ name: 'close_tx_hash', type: 'varchar', length: 66, nullable: true })
  close_tx_hash?: string | null;

  /** Native booked by the settle (may be 0 when an earlier settle swept it). */
  @Column({ name: 'proceeds_wei', type: 'numeric', precision: 78, scale: 0, nullable: true })
  proceeds_wei?: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  created_at: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updated_at: Date;
}
