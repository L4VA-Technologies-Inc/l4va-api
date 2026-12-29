import { Expose } from 'class-transformer';
import {
  Check,
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  OneToMany,
  CreateDateColumn,
  JoinColumn,
} from 'typeorm';

import {
  MarketplaceActionDto,
  FungibleTokenDto,
  NonFungibleTokenDto,
} from '../modules/vaults/phase-management/governance/dto/create-proposal.req';
import {
  DistributionMetadata,
  EvmDistributionMetadata,
} from '../modules/vaults/phase-management/governance/dto/distribution.dto';
import { IndexTarget } from '../types/index-vault.types';
import { ProposalStatus, ProposalType } from '../types/proposal.types';

import { Claim } from './claim.entity';
import { Snapshot } from './snapshot.entity';
import { User } from './user.entity';
import { Vault } from './vault.entity';
import { Vote } from './vote.entity';

import type { LpMigrationConfig, LpMigrationState } from '@/types/lp-migration.types';

/** Only AI vault proposals (AI_PROPOSAL_TYPES) may have no creator: the AI or the vault admin opens them. */
@Entity()
@Check(
  'CHK_proposal_creator',
  `"creator_id" IS NOT NULL OR "proposal_type"::text IN ('ai_rebalance', 'mandate_change', 'pause', 'unpause', 'set_fee')`
)
export class Proposal {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Expose({ name: 'title' })
  @Column()
  title: string;

  @Expose({ name: 'description' })
  @Column('text')
  description: string;

  @Expose({ name: 'status' })
  @Column({
    name: 'status',
    type: 'enum',
    nullable: false,
    enum: ProposalStatus,
  })
  status: ProposalStatus;

  @Expose({ name: 'proposalType' })
  @Column({
    name: 'proposal_type',
    type: 'enum',
    nullable: false,
    enum: ProposalType,
  })
  proposalType: ProposalType;

  @Expose({ name: 'ipfsHash' })
  @Column({ name: 'ipfsHash', nullable: true })
  ipfsHash: string;

  @Expose({ name: 'externalLink' })
  @Column({ name: 'external_link', nullable: true })
  externalLink: string;

  @Expose({ name: 'startDate' })
  @Column({ name: 'start_date', nullable: true, type: 'timestamptz' })
  startDate?: Date;

  @Expose({ name: 'endDate' })
  @Column({ name: 'end_date', nullable: true, type: 'timestamptz' })
  endDate?: Date;

  @Expose({ name: 'executionDate' })
  @Column({ name: 'execution_date', nullable: true, type: 'timestamptz' })
  executionDate?: Date;

  @Expose({ name: 'snapshot' })
  @ManyToOne(() => Snapshot, snapshot => snapshot.proposals, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'snapshot_id' })
  snapshot: Snapshot;

  @Expose({ name: 'snapshotId' })
  @Column({ name: 'snapshot_id', nullable: false, type: 'uuid' })
  snapshotId: string;

  @Expose({ name: 'metadata' })
  @Column({ name: 'metadata', type: 'jsonb', nullable: true })
  metadata?: {
    // Staking data
    fungibleTokens?: FungibleTokenDto[];
    nonFungibleTokens?: NonFungibleTokenDto[];

    // Buy/Sell data - each action can include a displayName field (fetched from Blockfrost on-chain metadata)
    marketplaceActions?: MarketplaceActionDto[];

    // Distribution data - total lovelace amount to distribute (CARDANO ONLY)
    distributionLovelaceAmount?: string;

    // Distribution data - EVM. Deliberately separate from the lovelace field
    // rather than overloading it: lovelace is 6-decimal ADA, EVM native is
    // 18-decimal wei, and silently reinterpreting one as the other would be a
    // twelve-order-of-magnitude error in a payout amount.
    /** `address(0)` for native, else the ERC-20 address. */
    distributionAsset?: string;
    /** Base units (wei for native), as a decimal string. */
    distributionAmount?: string;
    /**
     * Chain timestamp the pro-rata shares are computed against — the proposal's
     * own snapshot, captured at creation so execution commits exactly what was
     * voted on rather than whatever the holder set looks like days later.
     */
    distributionTimepoint?: string;

    // Distribution execution tracking (for ADA distributions)
    distribution?: DistributionMetadata;

    // Distribution execution tracking (EVM). Separate key so the Cardano
    // batch-retry cron, which keys off `distribution.batches`, never picks up
    // an EVM proposal and runs Cardano retry logic against it.
    evmDistribution?: EvmDistributionMetadata;

    // Burning data
    burnAssets?: string[];

    // Expansion data
    expansion?: {
      policyIds?: string[];
      labels?: string[];
      /** EVM: ERC-20/ERC-721 contract addresses selected for this expansion cycle */
      evmAssets?: Array<{ contractAddress: string; label?: string }>;
      duration?: number;
      /** No time limit (always open) */
      noLimit?: boolean;
      /** Max assets per expansion window */
      assetMax?: number;
      /** No max assets limit */
      noMax?: boolean;
      /** Pricing mode */
      priceType: 'limit' | 'market';
      /** For limit: VT per 1 ADA */
      limitPrice?: number;
      currentAssetCount?: number; // Track progress
    };

    // Expansion / acquire expansion: how the window closed (set by ExpansionService on close).
    expansionClose?: {
      closedAt: string; // ISO date string
      reason: 'duration_expired' | 'asset_max_reached' | 'max_ada_reached' | 'cancelled_by_proposal';
      txHash?: string;
    };

    // Index re-weight: the basket holders vote on, frozen at proposal creation.
    indexReweight?: {
      targets: IndexTarget[];
      reserveBps: number;
      previousTargets: IndexTarget[];
      previousReserveBps: number | null;
      /** Auto-rebalance schedule after the proposal; absent on proposals created before the feature. */
      autoRebalance?: boolean;
      rebalanceCadenceDays?: number | null;
      previousAutoRebalance?: boolean;
      previousRebalanceCadenceDays?: number | null;
      /** Weights and reserve unchanged: execution only updates the schedule and makes no trades. */
      scheduleOnly?: boolean;
    };

    // Acquire Expansion data (ADA → VT minting)
    acquireExpansion?: {
      /** Expansion window duration in ms */
      duration?: number;
      /** No time limit (always open) */
      noLimit?: boolean;
      /** Max ADA per expansion window (in lovelace) */
      maxAda?: number;
      /** No max ADA limit */
      noMax?: boolean;
      /** Pricing mode */
      /** `nav`: Robinhood index vaults only — VT at pre-money NAV per VT, sized at close. */
      priceType: 'limit' | 'market' | 'nav';
      /** For limit: VT per 1 ADA */
      limitPrice?: number;
      /** Track progress during expansion */
      currentAdaRaised?: number;
      /** For market: VT/ADA price at proposal creation (for display) */
      marketPriceSnapshot?: number;
      /**
       * Robinhood index vaults: repeat this round every `intervalHours` (NAV pricing only).
       * Every round uses this metadata; the series lives in `vault_expansion_schedules`.
       */
      recurring?: { intervalHours: number; maxRounds: number | null };
    };

    /** STOP_RECURRING_EXPANSION: the series this proposal ends. */
    stopRecurringExpansion?: { scheduleId: string };

    /** CANCEL_EXPANSION (Cardano): the executed EXPANSION proposal whose window this proposal closes. */
    cancelExpansion?: { expansionProposalId: string };
    /** LP_MIGRATION (Cardano): what to move; execution progress in lpMigrationState. */
    lpMigration?: LpMigrationConfig;
    lpMigrationState?: LpMigrationState;

    // Asset whitelist update data
    assetsWhitelist?: Array<{
      policyId: string;
      assetName?: string;
      collectionName?: string | null;
      valuationMethod?: string;
      customPriceAda?: number | null;
      customPriceNativeWei?: string | null;
      lpPoolOnchainId?: string | null;
    }>;

    // Swap execution results (for DexHunter swaps)
    swapResults?: Array<{
      assetId: string;
      txHash: string;
      estimatedOutput: number;
      actualOutput?: number;
      actualSlippage?: number;
    }>;

    // Vote reminder (non-voters, near end of voting window)
    voteReminderSentAt?: string; // ISO date string

    // Execution retry tracking
    _executionRetry?: {
      count: number;
      lastAttempt: string; // ISO date string
      /** Set once the "gave up" alert was sent. */
      alertedAt?: string;
    };

    // Pending payment tracking (for UNPAID proposals)
    _pendingPayment?: {
      duration: number; // Voting duration in ms
      originalStartDate: string; // ISO date string
      /** Lovelace (Cardano) or wei as a decimal string (EVM). */
      feeAmount: number | string;
      /** Absent on legacy rows, which are all Cardano. */
      chain?: 'cardano' | 'evm';
      /**
       * Recipient quoted when the fee was issued (EVM only). Verification
       * checks against this rather than current settings, so changing the
       * treasury address cannot invalidate an in-flight payment.
       */
      feeRecipient?: string;
      /**
       * Hash the user reported that we could not yet see on chain (EVM only).
       * Recorded so a payment that outran our RPC is retryable and traceable
       * rather than lost.
       */
      submittedTxHash?: string;
      submittedAt?: string;
    };

    // Error tracking
    executionError?: {
      message: string;
      timestamp: string;
      errorCode?: string;
      userFriendlyMessage?: string;
      /** WAITING_FOR_VAULT_STATE: what the proposal is waiting for. */
      reason?: string;
      /** WAITING_FOR_VAULT_STATE: when the wait began (ISO). */
      waitingSince?: string;
      /** WAITING_FOR_VAULT_STATE: set once the "waiting too long" alert was sent. */
      waitingAlertedAt?: string;
    };
  };

  @Expose({ name: 'terminationDate' })
  @Column({ name: 'termination_date', nullable: true, type: 'timestamptz' })
  terminationDate?: Date;

  @Expose({ name: 'abstain' })
  @Column({ name: 'abstain', type: 'boolean', nullable: true, default: false })
  abstain?: boolean;

  @Expose({ name: 'creator' })
  @ManyToOne(() => User, { nullable: true, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'creator_id' })
  creator: User | null;

  @Column({ name: 'creator_id', type: 'uuid', nullable: true })
  creatorId: string | null;

  @Expose({ name: 'vault' })
  @ManyToOne(() => Vault, vault => vault.proposals, { eager: true, nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'vault_id' })
  vault: Vault;

  @Expose({ name: 'vaultId' })
  @Column({ name: 'vault_id' })
  vaultId: string;

  @Expose({ name: 'votes' })
  @OneToMany(() => Vote, vote => vote.proposal)
  votes: Vote[];

  @Expose({ name: 'claims' })
  @OneToMany(() => Claim, claim => claim.proposal)
  claims: Claim[];

  @Expose({ name: 'createdAt' })
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
