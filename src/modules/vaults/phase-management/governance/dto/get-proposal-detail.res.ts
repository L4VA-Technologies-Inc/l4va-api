import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Expose, Type } from 'class-transformer';

import { DistributionStatus } from '../distribution.service';

import { DistributionBatchStatus } from './distribution.dto';

import { AssetType } from '@/types/asset.types';
import { ProposalStatus, ProposalType } from '@/types/proposal.types';
import { VoteType } from '@/types/vote.types';

export class VotePercentagesDto {
  @Expose()
  @ApiProperty({ description: 'Percentage of yes votes', example: 65.5 })
  yes: number;

  @Expose()
  @ApiProperty({ description: 'Percentage of no votes', example: 25.3 })
  no: number;

  @Expose()
  @ApiProperty({ description: 'Percentage of abstain votes', example: 9.2 })
  abstain: number;
}

export class ProposalDetailDto {
  @Expose()
  @ApiProperty({ description: 'Proposal ID', example: '123e4567-e89b-12d3-a456-426614174000' })
  id: string;

  @Expose()
  @ApiProperty({ description: 'Proposal title', example: 'Acquire SpaceBud Collection' })
  title: string;

  @Expose()
  @ApiProperty({ description: 'Proposal description', example: 'Proposal to acquire 10 SpaceBuds...' })
  description: string;

  @Expose()
  @ApiProperty({ description: 'Proposal status', enum: ProposalStatus, example: ProposalStatus.ACTIVE })
  status: ProposalStatus;

  @Expose()
  @ApiProperty({ description: 'Proposal type', enum: ProposalType, example: ProposalType.STAKING })
  proposalType: ProposalType;

  @Expose()
  @ApiPropertyOptional({ description: 'IPFS hash', example: 'QmXyZ...' })
  ipfsHash?: string;

  @Expose()
  @ApiPropertyOptional({ description: 'External link', example: 'https://example.com' })
  externalLink?: string;

  @Expose()
  @ApiProperty({ description: 'Start date', example: '2023-08-01T10:00:00Z' })
  startDate: Date;

  @Expose()
  @ApiProperty({ description: 'End date', example: '2023-08-15T10:00:00Z' })
  endDate: Date;

  @Expose()
  @ApiPropertyOptional({ description: 'Execution date', example: '2023-08-16T10:00:00Z' })
  executionDate?: Date;

  @Expose()
  @ApiPropertyOptional({ description: 'Termination date', example: '2023-12-31T10:00:00Z' })
  terminationDate?: Date;

  @Expose()
  @ApiProperty({ description: 'Allow abstain votes', example: true })
  abstain: boolean;

  @Expose()
  @ApiProperty({ description: 'Snapshot ID', example: '123e4567-e89b-12d3-a456-426614174000' })
  snapshotId: string;

  @Expose()
  @ApiProperty({ description: 'Vault ID', example: '123e4567-e89b-12d3-a456-426614174000' })
  vaultId: string;

  @Expose()
  @ApiProperty({ description: 'Creator ID', example: '123e4567-e89b-12d3-a456-426614174000' })
  creatorId: string;

  @Expose()
  @ApiProperty({ description: 'Created at', example: '2023-08-01T09:00:00Z' })
  createdAt: Date;

  @Expose()
  @ApiProperty({ description: 'Metadata associated with the proposal' })
  metadata: any;

  @Expose()
  @ApiPropertyOptional({ description: 'Execution error details if proposal failed' })
  executionError?: {
    message: string;
    timestamp: string;
    errorCode?: string;
  };

  @Expose()
  @ApiPropertyOptional({ description: 'Vote percentages (yes, no, abstain)', type: VotePercentagesDto })
  @Type(() => VotePercentagesDto)
  votes?: VotePercentagesDto;

  @Expose()
  @ApiPropertyOptional({ description: 'Vault information including termination configuration', type: Object })
  vault?: {
    id: string;
    name: string;
    vault_token_ticker?: string;
    /** Current VT supply in whole tokens. */
    ftTokenSupply?: number | null;
    vault_status?: string;
    /** 'cardano' | 'robinhood' — the client uses this to pick the fee/payment path. */
    chainType?: string;
    contractAddress?: string;
    termination_type?: string;
    terminationMetadata?: any; // Includes status, txHashes, etc.
  };
}

export class ProposalVoteDto {
  @Expose()
  @ApiProperty({ description: 'Vote ID', example: '123e4567-e89b-12d3-a456-426614174000' })
  id: string;

  @Expose()
  @ApiProperty({ description: 'Voter address', example: 'addr1q934ccfkwy292....' })
  voterAddress: string;

  @Expose()
  @ApiProperty({ description: 'Vote weight', example: '1000000' })
  voteWeight: string;

  @Expose()
  @ApiProperty({ description: 'Vote type', enum: VoteType, example: VoteType.YES })
  vote: VoteType;

  @Expose()
  @ApiProperty({ description: 'Vote timestamp', example: '2023-08-15T10:30:00Z' })
  timestamp: Date;
}

export class VoteTotalsDto {
  @Expose()
  @ApiProperty({ description: 'Total yes votes', example: '5000000' })
  yes: string;

  @Expose()
  @ApiProperty({ description: 'Total no votes', example: '2000000' })
  no: string;

  @Expose()
  @ApiProperty({ description: 'Total abstain votes', example: '1000000' })
  abstain: string;

  @Expose()
  @ApiProperty({ description: 'Percentage of votes cast', example: 65.5 })
  votedPercentage: number;
}

export class ProposerDto {
  @Expose()
  @ApiProperty({ description: 'Proposer user ID', example: '123e4567-e89b-12d3-a456-426614174000' })
  id: string;

  @Expose()
  @ApiProperty({ description: 'Proposer wallet address', example: 'addr1q934ccfkwy292....' })
  address: string;
}

export class ProposalAssetDto {
  @Expose()
  @ApiProperty({ description: 'Asset ID', example: '123e4567-e89b-12d3-a456-426614174000' })
  id: string;

  @Expose()
  @ApiProperty({ description: 'Asset name', example: 'SpaceBud #1234' })
  name: string;

  @Expose()
  @ApiPropertyOptional({ description: 'Asset image URL', example: 'https://ipfs.io/ipfs/Qm...' })
  imageUrl?: string;

  @Expose()
  @ApiPropertyOptional({
    description: 'Policy ID',
    example: 'd5e6bf0500378d4f0da4e8dde6becec7621cd8cbf5cbb9b87013d4cc',
  })
  policyId?: string;

  @Expose()
  @ApiPropertyOptional({ description: 'Asset ID on chain', example: '537061636542756431323334' })
  assetId?: string;

  @Expose()
  @ApiPropertyOptional({ description: 'Asset type', enum: AssetType })
  type?: AssetType;

  @Expose()
  @ApiPropertyOptional({ description: 'Asset quantity', example: 1 })
  quantity?: number;
}

export class BurnAssetDto extends ProposalAssetDto {}

export class StakingTokenDto extends ProposalAssetDto {
  @Expose()
  @ApiPropertyOptional({ description: 'Market for staking proposal', example: 'm1' })
  market?: string;
}

/** What one Robinhood swap action actually did on-chain (absent until it ran). */
export class EvmSwapExecutionDto {
  @Expose()
  @ApiProperty({ description: 'Transaction status', example: 'confirmed' })
  status: string;

  @Expose()
  @ApiPropertyOptional({ description: 'Swap transaction hash', nullable: true })
  txHash: string | null;

  @Expose()
  @ApiPropertyOptional({ description: 'Input amount, base units', nullable: true })
  amountIn: string | null;

  @Expose()
  @ApiPropertyOptional({ description: 'Output before the protocol fee, base units', nullable: true })
  amountOut: string | null;

  @Expose()
  @ApiPropertyOptional({ description: 'Protocol fee, base units of the output token', nullable: true })
  fee: string | null;

  @Expose()
  @ApiPropertyOptional({ nullable: true })
  assetInSymbol: string | null;

  @Expose()
  @ApiPropertyOptional({ nullable: true })
  assetInDecimals: number | null;

  @Expose()
  @ApiPropertyOptional({ nullable: true })
  assetOutSymbol: string | null;

  @Expose()
  @ApiPropertyOptional({ nullable: true })
  assetOutDecimals: number | null;

  @Expose()
  @ApiProperty({ description: 'When the swap was last updated (confirmed or failed)' })
  executedAt: Date;
}

export class MarketplaceActionDetailDto {
  @Expose()
  @ApiProperty({ description: 'Asset ID', example: '123e4567-e89b-12d3-a456-426614174000' })
  assetId: string;

  @Expose()
  @ApiProperty({
    description: 'Action type: BUY, OFFER, CANCEL_OFFER, SELL, UNLIST, or UPDATE_LISTING',
    example: 'SELL',
  })
  exec: string;

  @Expose()
  @ApiPropertyOptional({ description: 'Asset name', example: 'SpaceBud #1234' })
  assetName?: string;

  @Expose()
  @ApiPropertyOptional({ description: 'Asset image URL', example: 'https://ipfs.io/ipfs/Qm...' })
  assetImg?: string;

  @Expose()
  @ApiPropertyOptional({ description: 'Asset price (floor or dex)', example: 100 })
  assetPrice?: number;

  @Expose()
  @ApiPropertyOptional({ description: 'Current listing price', example: 120 })
  listingPrice?: number;

  @Expose()
  @ApiPropertyOptional({ description: 'Quantity to buy/sell', example: '1' })
  quantity?: string;

  @Expose()
  @ApiPropertyOptional({ description: 'Sell type', example: 'MARKET' })
  sellType?: string;

  @Expose()
  @ApiPropertyOptional({ description: 'Duration in milliseconds', example: 86400000 })
  duration?: number;

  @Expose()
  @ApiPropertyOptional({ description: 'Method', example: 'GTC' })
  method?: string;

  @Expose()
  @ApiPropertyOptional({ description: 'Price in ADA', example: '100.5' })
  price?: string;

  @Expose()
  @ApiPropertyOptional({ description: 'New price for update listing', example: '110.5' })
  newPrice?: string;

  @Expose()
  @ApiPropertyOptional({
    description: 'WayUp marketplace URL for this asset',
    example:
      'https://www.wayup.io/collection/d5e6bf0500378d4f0da4e8dde6becec7621cd8cbf5cbb9b87013d4cc/asset/537061636542756431323334?tab=activity',
  })
  wayupUrl?: string;

  @Expose()
  @ApiPropertyOptional({ description: 'Current status of the asset (e.g., LOCKED, LISTED, SOLD)', example: 'SOLD' })
  assetStatus?: string;

  @Expose()
  @ApiPropertyOptional({ description: 'Market platform (WayUp, DexHunter, Uniswap)', example: 'Uniswap' })
  market?: string;

  // DexHunter swap fields
  @Expose()
  @ApiPropertyOptional({ description: 'Slippage tolerance % for DexHunter swaps', example: 0.5 })
  slippage?: number;

  @Expose()
  @ApiPropertyOptional({ description: 'Use market price at execution time', example: true })
  useMarketPrice?: boolean;

  @Expose()
  @ApiPropertyOptional({ description: 'Custom limit price in ADA', example: 1.5 })
  customPriceAda?: number;

  @Expose()
  @ApiPropertyOptional({ description: 'Estimated ADA output from swap', example: 100 })
  estimatedOutput?: number;

  @Expose()
  @ApiPropertyOptional({ description: 'Actual ADA output after execution', example: 99.5 })
  actualOutput?: number;

  @Expose()
  @ApiPropertyOptional({ description: 'Execution tx hash' })
  txHash?: string;

  // EVM Uniswap swap fields
  @Expose()
  @ApiPropertyOptional({ description: 'EVM: ERC-20 input token address', example: '0xc9f9...' })
  inputAsset?: string;

  @Expose()
  @ApiPropertyOptional({ description: 'EVM: ERC-20 expected output token address', example: '0x3b82...' })
  expectedOutputAsset?: string;

  @Expose()
  @ApiPropertyOptional({ description: 'EVM: raw token amount in smallest unit', example: '1000000000000000000' })
  amount?: string;

  @Expose()
  @ApiPropertyOptional({ description: 'EVM: human-readable token amount', example: '1.5' })
  humanAmount?: string;

  @Expose()
  @Type(() => EvmSwapExecutionDto)
  @ApiPropertyOptional({ type: EvmSwapExecutionDto, nullable: true, description: 'EVM: the swap this action ran' })
  execution?: EvmSwapExecutionDto | null;

  // EVM close-position fields
  @Expose()
  @ApiPropertyOptional({ description: 'EVM: on-chain positionId for CLOSE_POSITION', example: '3' })
  positionId?: string;

  @Expose()
  @ApiPropertyOptional({ description: 'EVM: position asset address', example: '0xc9f9...' })
  positionAsset?: string;

  @Expose()
  @ApiPropertyOptional({ description: 'EVM: underlying asset to receive on close', example: '0x3b82...' })
  underlyingAsset?: string;

  @Expose()
  @ApiPropertyOptional({ description: 'EVM: raw position amount', example: '1000000000000000000' })
  positionAmount?: string;
}

/**
 * Distribution proposal info (calculated from snapshot)
 */
export class DistributionInfoDto {
  @Expose()
  @ApiProperty({ description: 'Total ADA amount to distribute', example: 100 })
  totalAdaAmount: number;

  @Expose()
  @ApiProperty({ description: 'Total VT holders in snapshot', example: 50 })
  totalHolders: number;

  @Expose()
  @ApiProperty({ description: 'Holders who will receive distribution (share >= 2 ADA)', example: 45 })
  eligibleHolders: number;

  @Expose()
  @ApiProperty({ description: 'Holders who will not receive distribution (share < 2 ADA)', example: 5 })
  skippedHolders: number;

  @Expose()
  @ApiProperty({ description: 'Average ADA per eligible holder', example: 2.22 })
  avgAdaPerHolder: number;

  @Expose()
  @ApiProperty({ description: 'Minimum ADA per recipient (Cardano requirement)', example: 2 })
  minAdaPerRecipient: number;
}

/**
 * Distribution batch details for proposal response
 */
export class DistributionBatchDetailDto {
  @Expose()
  @ApiProperty({ description: 'Unique batch identifier' })
  batchId: string;

  @Expose()
  @ApiProperty({ description: 'Batch number in sequence', example: 1 })
  batchNumber: number;

  @Expose()
  @ApiProperty({ description: 'Total number of batches', example: 5 })
  totalBatches: number;

  @Expose()
  @ApiProperty({ description: 'Number of recipients in this batch', example: 40 })
  recipientCount: number;

  @Expose()
  @ApiProperty({ description: 'Total lovelace amount in this batch' })
  lovelaceAmount: string;

  @Expose()
  @ApiProperty({
    description: 'Batch processing status',
    enum: DistributionBatchStatus,
  })
  status: DistributionBatchStatus;

  @Expose()
  @ApiPropertyOptional({ description: 'Transaction hash if submitted' })
  txHash?: string;

  @Expose()
  @ApiProperty({ description: 'Number of retry attempts', example: 0 })
  retryCount: number;

  @Expose()
  @ApiPropertyOptional({ description: 'Error message if failed' })
  error?: string;
}

/**
 * Distribution execution status for proposal response
 */
export class DistributionStatusDto {
  @Expose()
  @ApiProperty({
    description: 'Overall distribution status',
    enum: ['pending', 'in_progress', 'completed', 'partially_failed', 'failed'],
  })
  status: DistributionStatus;

  @Expose()
  @ApiProperty({ description: 'Total number of batches', example: 5 })
  totalBatches: number;

  @Expose()
  @ApiProperty({ description: 'Number of completed batches', example: 3 })
  completedBatches: number;

  @Expose()
  @ApiProperty({ description: 'Number of failed batches', example: 1 })
  failedBatches: number;

  @Expose()
  @ApiProperty({ description: 'Number of batches pending retry', example: 1 })
  pendingRetry: number;

  @Expose()
  @ApiProperty({ description: 'Total lovelace actually distributed so far' })
  totalDistributed: string;

  @Expose()
  @ApiProperty({ description: 'Total recipients receiving distribution' })
  totalRecipients: number;

  @Expose()
  @ApiProperty({ description: 'Individual batch details', type: [DistributionBatchDetailDto] })
  @Type(() => DistributionBatchDetailDto)
  batches: DistributionBatchDetailDto[];
}

export class GetProposalDetailRes {
  @Expose()
  @ApiProperty({ description: 'Proposal details', type: ProposalDetailDto })
  @Type(() => ProposalDetailDto)
  proposal: ProposalDetailDto;

  @Expose()
  @ApiProperty({ description: 'List of votes', type: [ProposalVoteDto] })
  @Type(() => ProposalVoteDto)
  votes: ProposalVoteDto[];

  @Expose()
  @ApiProperty({ description: 'Vote totals', type: VoteTotalsDto })
  @Type(() => VoteTotalsDto)
  totals: VoteTotalsDto;

  @Expose()
  @ApiProperty({ description: 'Whether the user can vote', example: true })
  canVote: boolean;

  @Expose()
  @ApiProperty({ description: 'User selected vote if any', enum: VoteType, required: false, example: VoteType.YES })
  selectedVote: VoteType | null;

  @Expose()
  @ApiProperty({ description: 'Proposer information', type: ProposerDto })
  @Type(() => ProposerDto)
  proposer: ProposerDto;

  @Expose()
  @ApiPropertyOptional({ description: 'Assets to burn in this proposal', type: [BurnAssetDto] })
  @Type(() => BurnAssetDto)
  burnAssets?: BurnAssetDto[];

  @Expose()
  @ApiPropertyOptional({
    description: 'Lovelace amount to distribute for DISTRIBUTION proposals (as string)',
    example: '100000000',
  })
  distributionLovelaceAmount?: string;

  @Expose()
  @ApiPropertyOptional({
    description: 'Distribution info calculated from snapshot (holders, amounts, etc.)',
    type: DistributionInfoDto,
  })
  @Type(() => DistributionInfoDto)
  distributionInfo?: DistributionInfoDto;

  @Expose()
  @ApiPropertyOptional({
    description: 'Distribution execution status (only for DISTRIBUTION proposals that have started execution)',
    type: DistributionStatusDto,
  })
  @Type(() => DistributionStatusDto)
  distributionStatus?: DistributionStatusDto;

  @Expose()
  @ApiPropertyOptional({
    description:
      'V13 EVM distributions: claims open at `activatesAt` (unix seconds, earlier if approved) and close at ' +
      '`deadline`; a cancelled distribution pays nothing and its pot returns to the vault',
  })
  evmDistributionTiming?: {
    activatesAt: number;
    deadline: number;
    approved: boolean;
    cancelled: boolean;
    pending: boolean;
  };

  @Expose()
  @ApiPropertyOptional({
    description:
      'EVM distributions: asset (zero address = native ETH), requested and net pot in base units, ' +
      'the openDistribution tx and the payouts sent to holders so far',
  })
  evmDistribution?: {
    asset: string;
    requestedAmount: string | null;
    netPot: string | null;
    openTxHash: string | null;
    payouts: { holder: string; amount: string; txHash: string; paidAt: string }[];
    paidOutAt: string | null;
  };

  @Expose()
  @ApiPropertyOptional({ description: 'Fungible tokens for staking', type: [StakingTokenDto] })
  @Type(() => StakingTokenDto)
  fungibleTokens?: StakingTokenDto[];

  @Expose()
  @ApiPropertyOptional({ description: 'Non-fungible tokens for staking', type: [StakingTokenDto] })
  @Type(() => StakingTokenDto)
  nonFungibleTokens?: StakingTokenDto[];

  @Expose()
  @ApiPropertyOptional({
    description: 'Marketplace actions with enriched asset data',
    type: [MarketplaceActionDetailDto],
  })
  @Type(() => MarketplaceActionDetailDto)
  marketplaceActions?: MarketplaceActionDetailDto[];
}
