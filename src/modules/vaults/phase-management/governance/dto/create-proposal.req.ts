import { ApiProperty, OmitType } from '@nestjs/swagger';
import { Expose, Type } from 'class-transformer';
import {
  IsNotEmpty,
  IsString,
  IsEnum,
  IsOptional,
  IsDateString,
  ValidateNested,
  IsArray,
  IsNumber,
  IsNumberString,
  Matches,
  ArrayMinSize,
  ValidateIf,
  IsUUID,
  IsObject,
  IsInt,
  Min,
  Max,
} from 'class-validator';

import { AssetWhitelistDto } from '@/modules/vaults/dto/assetWhitelist.dto';
import { IndexBasketReq } from '@/modules/vaults/index-vault/dto/index-basket.dto';
import { MarketplaceAction, ProposalType } from '@/types/proposal.types';

// Common FT asset class for staking
export class FungibleTokenDto {
  @ApiProperty({ description: 'Asset ID' })
  @IsString()
  @IsNotEmpty()
  id: string;

  @ApiProperty({ description: 'Amount to stake' })
  @IsNotEmpty()
  amount: number;
}

// Common NFT asset class for staking
export class NonFungibleTokenDto {
  @ApiProperty({ description: 'Asset ID' })
  @IsString()
  @IsNotEmpty()
  id: string;

  @ApiProperty({ description: 'Market ID' })
  @IsString()
  market: string;
}

export class MarketplaceAssetDto {
  @ApiProperty({
    description: 'Marketplace action type',
    enum: MarketplaceAction,
    example: MarketplaceAction.SELL,
  })
  @IsEnum(MarketplaceAction)
  @IsNotEmpty()
  action: MarketplaceAction;

  @ApiProperty({ description: 'Asset ID in the system' })
  @IsString()
  @IsNotEmpty()
  assetId: string;

  @ApiProperty({ description: 'Asset name for display', required: false })
  @IsOptional()
  @IsString()
  assetName?: string;

  // For LIST and UPDATE_LISTING
  @ApiProperty({ description: 'Price in ADA', required: false })
  @IsOptional()
  @IsString()
  price?: string;

  @ApiProperty({ description: 'Duration in milliseconds', required: false })
  @IsOptional()
  @IsNumber()
  duration?: number;

  @ApiProperty({ description: 'Marketplace platform', required: false })
  @IsOptional()
  @IsString()
  market?: string;

  @ApiProperty({ description: 'Listing method (GTC or N/A)', required: false, enum: ['GTC', 'N/A'] })
  @IsOptional()
  @IsEnum(['GTC', 'N/A'])
  method?: 'GTC' | 'N/A';

  // For BUY
  @ApiProperty({ description: 'Maximum price for buy action', required: false })
  @IsOptional()
  @IsString()
  maxPrice?: string;

  @ApiProperty({ description: 'Quantity to buy/sell', required: false })
  @IsOptional()
  @IsString()
  quantity?: string;

  // For UNLIST
  @ApiProperty({ description: 'Listing ID to unlist', required: false })
  @IsOptional()
  @IsString()
  listingId?: string;
}

export enum ExecType {
  BUY = 'BUY',
  OFFER = 'OFFER',
  CANCEL_OFFER = 'CANCEL_OFFER',
  SELL = 'SELL',
  UNLIST = 'UNLIST',
  UPDATE_LISTING = 'UPDATE_LISTING',
  /** EVM only — close an open adapter position by positionId. */
  CLOSE_POSITION = 'CLOSE_POSITION',
  /** EVM only — sell a vault NFT by filling a buyer's offer (`offerId`) via SeaportNftAdapter. */
  NFT_SELL_OFFER = 'NFT_SELL_OFFER',
  /** EVM only — buy a listed NFT (OpenSea `listingOrderHash` or inline `listingOrder`) for ETH. */
  NFT_BUY = 'NFT_BUY',
  /** EVM only — list a vault NFT at a fixed ETH price on OpenSea (vault signs via ERC-1271). */
  NFT_LIST = 'NFT_LIST',
  /** EVM only — withdraw an active NFT_LIST listing. */
  NFT_UNLIST = 'NFT_UNLIST',
}

const SEAPORT_NFT_EXECS: string[] = ['NFT_SELL_OFFER', 'NFT_BUY', 'NFT_LIST', 'NFT_UNLIST'];

export enum SellType {
  MARKET = 'Market',
  LIST = 'List',
}

export enum MethodType {
  NA = 'N/A',
  GTC = 'GTC',
}

export class MarketplaceActionDto {
  @ApiProperty({ description: 'Asset ID in the system (not used by NFT_SELL_OFFER / NFT_BUY)' })
  @ValidateIf(o => !SEAPORT_NFT_EXECS.includes(o.exec))
  @IsString()
  assetId: string;

  // ===== Robinhood NFT marketplace (SeaportNftAdapter) =====

  @ApiProperty({ description: 'NFT_SELL_OFFER: id of the offer (evm_nft_offers) being accepted', required: false })
  @IsOptional()
  @IsUUID()
  offerId?: string;

  @ApiProperty({ description: 'NFT_BUY: OpenSea order hash of the listing', required: false })
  @IsOptional()
  @Matches(/^0x[0-9a-fA-F]{64}$/, { message: 'listingOrderHash must be a bytes32 hex string' })
  listingOrderHash?: string;

  @ApiProperty({
    description: 'NFT_BUY: signed Seaport listing { parameters, signature } (testnet / non-OpenSea)',
    required: false,
  })
  @IsOptional()
  @IsObject()
  listingOrder?: Record<string, any>;

  @ApiProperty({ description: 'NFT_BUY: most ETH (wei) the vault may pay, fees included', required: false })
  @IsOptional()
  @Matches(/^\d{1,78}$/, { message: 'maxPriceWei must be an integer amount of wei' })
  maxPriceWei?: string;

  @ApiProperty({ description: 'NFT_LIST: listing price in wei the buyer pays (fees included)', required: false })
  @IsOptional()
  @Matches(/^\d{1,78}$/, { message: 'priceWei must be an integer amount of wei' })
  priceWei?: string;

  @ApiProperty({ description: 'NFT_LIST: listing duration in seconds (1 hour to 180 days)', required: false })
  @IsOptional()
  @IsInt()
  durationSec?: number;

  @ApiProperty({
    description: 'Action type: BUY, OFFER, CANCEL_OFFER, SELL, UNLIST, or UPDATE_LISTING',
    enum: ExecType,
  })
  @IsEnum(ExecType)
  exec: ExecType;

  @ApiProperty({
    description: 'NFT display name for WayUp lookup (required for BUY and OFFER)',
    required: false,
  })
  @IsOptional()
  @IsString()
  assetName?: string;

  @ApiProperty({
    description: 'Asset display name from on-chain metadata (auto-fetched from Blockfrost)',
    required: false,
  })
  @IsOptional()
  @IsString()
  displayName?: string;

  // ===== SWAP field (DexHunter only) =====
  @ApiProperty({
    description: 'Quantity to swap (only used for DexHunter swaps, not for NFT sells)',
    required: false,
  })
  @IsOptional()
  @IsString()
  quantity?: string;

  // ===== SELL fields =====
  @ApiProperty({
    description: 'Market or List sale type',
    enum: SellType,
    required: false,
  })
  @IsOptional()
  @IsEnum(SellType)
  sellType?: SellType;

  @ApiProperty({
    description: 'Duration in milliseconds',
    required: false,
  })
  @IsOptional()
  @IsNumber()
  duration?: number;

  @ApiProperty({
    description: 'Method (N/A or GTC)',
    enum: MethodType,
    required: false,
  })
  @IsOptional()
  @IsEnum(MethodType)
  method?: MethodType;

  @ApiProperty({
    description: 'Price in ADA: listing price (SELL), max willing to pay (BUY), or offer amount (OFFER)',
    required: false,
  })
  @IsOptional()
  @IsNumberString({}, { message: 'price must be a valid numeric string' })
  price?: string;

  // ===== UPDATE_LISTING field =====
  @ApiProperty({
    description: 'New price in ADA (for UPDATE_LISTING)',
    required: false,
  })
  @IsOptional()
  @IsNumberString({}, { message: 'newPrice must be a valid numeric string' })
  newPrice?: string;

  // ===== BUY field =====
  @ApiProperty({
    description: 'Maximum price willing to pay in ADA (for BUY)',
    required: false,
  })
  @IsOptional()
  @IsNumberString({}, { message: 'maxPrice must be a valid numeric string' })
  maxPrice?: string;

  // ===== Common fields =====
  @ApiProperty({
    description: 'Market platform (not used by NFT_SELL_OFFER / NFT_BUY: those always go through Seaport)',
    default: 'WayUp',
  })
  @ValidateIf(o => !SEAPORT_NFT_EXECS.includes(o.exec))
  @IsString()
  market: string;

  // ===== SWAP field (for DexHunter FT swaps) =====
  @ApiProperty({
    description: 'Slippage tolerance percentage (0.5-5%) for token swaps via DexHunter',
    required: false,
    example: 0.5,
  })
  @IsOptional()
  @IsNumber()
  slippage?: number;

  @ApiProperty({
    description: 'Use market price at execution time (true) or custom limit price (false)',
    required: false,
    default: true,
  })
  @IsOptional()
  useMarketPrice?: boolean;

  // ===== EVM NFT SELL fields =====
  // Every field below is fixed by the proposal and passed straight to
  // `Vault.sellNft`; nothing is recomputed at execution time. All optional so
  // Cardano/WayUp proposals are unaffected.

  @ApiProperty({
    description: 'EVM NFT contract address (ERC-721/ERC-1155 SELL on an EVM vault)',
    required: false,
  })
  @IsOptional()
  @IsString()
  nftContract?: string;

  @ApiProperty({ description: 'EVM token ID being sold', required: false })
  @IsOptional()
  @IsNumberString({}, { message: 'tokenId must be a valid numeric string' })
  tokenId?: string;

  @ApiProperty({
    description: 'VaultTypes.AssetKind: 2 = ERC721, 3 = ERC1155. Selects the sellNft path.',
    required: false,
    example: 2,
  })
  @IsOptional()
  @IsNumber()
  assetKind?: number;

  @ApiProperty({
    description: 'Approved marketplace adapter. Falls back to EVM_NFT_SALE_ADAPTER_ADDRESS.',
    required: false,
  })
  @IsOptional()
  @IsString()
  adapter?: string;

  @ApiProperty({
    description: 'Proceeds asset; address(0) for native. Must not be the vault token.',
    required: false,
  })
  @IsOptional()
  @IsString()
  paymentAsset?: string;

  @ApiProperty({
    description: 'Floor on proceeds the vault KEEPS, after the protocol trade fee (wei)',
    required: false,
  })
  @IsOptional()
  @IsNumberString({}, { message: 'minNetProceeds must be a valid numeric string' })
  minNetProceeds?: string;

  @ApiProperty({
    description: 'Unix seconds. Must be non-zero — the vault rejects a sale with no deadline.',
    required: false,
  })
  @IsOptional()
  @IsNumberString({}, { message: 'deadline must be a valid numeric string' })
  deadline?: string;

  @ApiProperty({
    description: 'ABI-encoded marketplace-specific calldata, opaque to the vault',
    required: false,
  })
  @IsOptional()
  @IsString()
  protocolParams?: string;

  @ApiProperty({
    description:
      'Contribution record IDs backing this NFT slot. Released before the sale; ' +
      'a slot that still backs a refundable contribution cannot be sold.',
    required: false,
    type: [String],
  })
  @IsOptional()
  contributionIds?: string[];

  @ApiProperty({
    description: 'Custom limit price in ADA per token (used when useMarketPrice is false)',
    required: false,
  })
  @IsOptional()
  @IsNumber()
  customPriceAda?: number;

  @ApiProperty({
    description: 'Resolved asset IDs and quantities for DexHunter swaps (auto-populated by backend)',
    required: false,
  })
  @IsOptional()
  resolvedAssets?: Array<{
    assetId: string;
    quantity: number;
  }>;

  @ApiProperty({
    description:
      'NFT metadata snapshot at proposal creation time (auto-populated for BUY, OFFER, and CANCEL_OFFER actions)',
    required: false,
  })
  @IsOptional()
  nftSnapshot?: {
    name: string;
    image: string | null;
    listingPriceAda: number;
    policyId: string;
    assetName: string;
    collectionName: string | null;
  };

  // ===== EVM-only fields (Uniswap swaps / close-position) =====
  @ApiProperty({ description: 'EVM: ERC-20 input token address (0x…)', required: false })
  @ValidateIf(o => o.inputAsset !== undefined)
  @Matches(/^0x[0-9a-fA-F]{40}$/, { message: 'inputAsset must be a 20-byte hex EVM address' })
  inputAsset?: string;

  @ApiProperty({ description: 'EVM: ERC-20 expected output token address (0x…)', required: false })
  @ValidateIf(o => o.expectedOutputAsset !== undefined)
  @Matches(/^0x[0-9a-fA-F]{40}$/, { message: 'expectedOutputAsset must be a 20-byte hex EVM address' })
  expectedOutputAsset?: string;

  @ApiProperty({ description: 'EVM: raw token amount in smallest unit (wei-scale string)', required: false })
  @ValidateIf(o => o.amount !== undefined)
  @IsNumberString({}, { message: 'amount must be a valid unsigned integer string' })
  amount?: string;

  @ApiProperty({ description: 'EVM: human-readable token amount for display', required: false })
  @IsOptional()
  @IsString()
  humanAmount?: string;

  @ApiProperty({ description: 'EVM: on-chain positionId for CLOSE_POSITION actions', required: false })
  @ValidateIf(o => o.exec === ExecType.CLOSE_POSITION)
  @IsNumberString({}, { message: 'positionId must be a valid unsigned integer string' })
  positionId?: string;

  @ApiProperty({ description: 'EVM: position asset address for CLOSE_POSITION', required: false })
  @ValidateIf(o => o.exec === ExecType.CLOSE_POSITION)
  @Matches(/^0x[0-9a-fA-F]{40}$/, { message: 'positionAsset must be a 20-byte hex EVM address' })
  positionAsset?: string;

  @ApiProperty({ description: 'EVM: underlying asset address to receive on CLOSE_POSITION', required: false })
  @ValidateIf(o => o.exec === ExecType.CLOSE_POSITION)
  @Matches(/^0x[0-9a-fA-F]{40}$/, { message: 'underlyingAsset must be a 20-byte hex EVM address' })
  underlyingAsset?: string;

  @ApiProperty({ description: 'EVM: raw position amount for CLOSE_POSITION', required: false })
  @ValidateIf(o => o.exec === ExecType.CLOSE_POSITION)
  @IsNumberString({}, { message: 'positionAmount must be a valid unsigned integer string' })
  positionAmount?: string;
}

export class ExpansionPolicyIdDto {
  @ApiProperty({
    description: 'Policy ID (56-character hexadecimal string)',
    example: '4d8a6e547e120c6094302e56039938bbe918d459a214b75e8b549fa0',
  })
  @IsString()
  @IsNotEmpty()
  @Matches(/^[0-9a-fA-F]{56}$/, {
    message: 'Policy ID must be a 56-character hexadecimal string',
  })
  policyId: string;

  @ApiProperty({
    description: 'Human-readable label for the policy',
    example: '4d8a6e547e...8b549fa0',
    required: false,
  })
  @IsOptional()
  @IsString()
  label?: string;
}

export class AssetWhitelistProposalDto extends OmitType(AssetWhitelistDto, ['countCapMin', 'countCapMax'] as const) {}

// EVM expansion: ERC-20 / ERC-721 contract address selected for the new cycle
export class ExpansionEvmAssetDto {
  @ApiProperty({
    description: 'ERC-20 or ERC-721 contract address (0x-prefixed)',
    example: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  })
  @IsString()
  @IsNotEmpty()
  @Matches(/^0x[0-9a-fA-F]{40}$/, { message: 'Must be a valid EVM address (0x followed by 40 hex chars)' })
  contractAddress: string;

  @ApiProperty({ description: 'Human-readable label for display', required: false })
  @IsOptional()
  @IsString()
  label?: string;
}

export class AcquireExpansionRecurringReq {
  @ApiProperty({ description: 'Hours between round starts (24–720)', example: 24 })
  @IsInt()
  @Min(24)
  @Max(720)
  @Expose()
  intervalHours: number;

  @ApiProperty({ description: 'Rounds in the series, the first included; null = until stopped', required: false })
  @IsOptional()
  @IsInt()
  @Min(2)
  @Max(365)
  @Expose()
  maxRounds?: number | null;
}

export class CreateProposalReq {
  @ApiProperty({
    description: 'Title of the proposal',
    example: 'Sell Asset XYZ',
  })
  @IsNotEmpty()
  @IsString()
  @Expose()
  title: string;

  @ApiProperty({
    description: 'Detailed description of the proposal',
    example: 'Proposal to sell Asset XYZ at current market price...',
  })
  @IsNotEmpty()
  @IsString()
  @Expose()
  description: string;

  @ApiProperty({
    description: 'Type of proposal',
    enum: ProposalType,
    example: ProposalType.DISTRIBUTION,
  })
  @IsEnum(ProposalType)
  @Expose()
  type: ProposalType;

  @ApiProperty({
    description: 'Start date and time when voting begins. If not provided, starts immediately.',
    example: '2025-08-05T10:00:00.000Z',
    type: 'string',
    format: 'date-time',
    required: true,
  })
  @IsNotEmpty()
  @IsDateString()
  @Expose()
  startDate: string;

  @ApiProperty({
    description: 'Voting duration.',
    example: '180000000',
    type: 'number',
    required: true,
  })
  @IsNotEmpty()
  @IsNumber()
  @Expose()
  duration: number;

  @ApiProperty({
    description: 'Fungible tokens for staking proposal',
    type: [FungibleTokenDto],
    required: false,
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FungibleTokenDto)
  @Expose()
  fts?: FungibleTokenDto[];

  @ApiProperty({
    description: 'Non-fungible tokens for staking proposal',
    type: [NonFungibleTokenDto],
    required: false,
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => NonFungibleTokenDto)
  @Expose()
  nfts?: NonFungibleTokenDto[];

  @ApiProperty({
    description: 'Amount to distribute in lovelace for distribution proposals (1 ADA = 1,000,000 lovelace)',
    example: 100000000,
    required: false,
  })
  @IsOptional()
  @IsNumber()
  @Expose()
  distributionLovelaceAmount?: number;

  @ApiProperty({
    description:
      'EVM only. Asset to distribute: the zero address for native, or an ERC-20 address. Defaults to native.',
    example: '0x0000000000000000000000000000000000000000',
    required: false,
  })
  @IsOptional()
  @IsString()
  @Expose()
  distributionAsset?: string;

  @ApiProperty({
    description:
      'EVM only. Amount to distribute in BASE UNITS as a decimal string (wei for native). A string rather than a number because 18-decimal amounts exceed the safe integer range. Do not use distributionLovelaceAmount for EVM vaults — that field is 6-decimal ADA.',
    example: '1000000000000000000',
    required: false,
  })
  @IsOptional()
  @IsString()
  @Expose()
  distributionAmount?: string;

  @ApiProperty({
    description: 'Marketplace actions for marketplace proposals (buy, offer, cancel offer, sell, unlist, update)',
    type: [MarketplaceActionDto],
    required: false,
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => MarketplaceActionDto)
  @Expose()
  marketplaceActions?: MarketplaceActionDto[];

  @ApiProperty({
    description: 'Proposal start time (as a string)',
    required: false,
  })
  @IsOptional()
  @IsString()
  @Expose()
  proposalStart?: string;

  // ===== EXPANSION fields =====
  @ApiProperty({
    description: 'Policy IDs of whitelisted asset collections for expansion',
    type: [ExpansionPolicyIdDto],
    required: false,
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ExpansionPolicyIdDto)
  @Expose()
  expansionPolicyIds?: ExpansionPolicyIdDto[];

  @ApiProperty({
    description:
      'EVM: ERC-20/ERC-721 contract addresses accepted during expansion (replaces expansionPolicyIds for Robinhood vaults)',
    type: [ExpansionEvmAssetDto],
    required: false,
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ExpansionEvmAssetDto)
  @Expose()
  expansionEvmAssets?: ExpansionEvmAssetDto[];

  @ApiProperty({
    description: 'Duration in milliseconds for vault expansion period',
    required: false,
    example: 604800000,
  })
  @IsOptional()
  @IsNumber()
  @Expose()
  expansionDuration?: number;

  @ApiProperty({
    description: 'No time limit for expansion period',
    required: false,
    default: false,
  })
  @IsOptional()
  @Expose()
  expansionNoLimit?: boolean;

  @ApiProperty({
    description: 'Maximum number of assets allowed for expansion (whole numbers only)',
    required: false,
    example: 100,
  })
  @IsOptional()
  @IsNumber()
  @Expose()
  expansionAssetMax?: number;

  @ApiProperty({
    description: 'No maximum for expansion assets',
    required: false,
    default: false,
  })
  @IsOptional()
  @Expose()
  expansionNoMax?: boolean;

  @ApiProperty({
    description: 'Pricing method for expansion: "limit" or "market"',
    required: false,
    enum: ['limit', 'market'],
    example: 'market',
  })
  @IsOptional()
  @IsString()
  @Expose()
  expansionPriceType?: 'limit' | 'market';

  @ApiProperty({
    description: 'Limit price per asset (VT per asset, up to 5 decimals) when using limit pricing',
    required: false,
    example: 1.5,
  })
  @IsOptional()
  @IsNumber()
  @Expose()
  expansionLimitPrice?: number;

  // ===== ACQUIRE EXPANSION fields =====
  @ApiProperty({
    description: 'Duration in milliseconds for acquire expansion period',
    required: false,
    example: 604800000,
  })
  @IsOptional()
  @IsNumber()
  @Expose()
  acquireExpansionDuration?: number;

  @ApiProperty({
    description: 'No time limit for acquire expansion period',
    required: false,
    default: false,
  })
  @IsOptional()
  @Expose()
  acquireExpansionNoLimit?: boolean;

  @ApiProperty({
    description: 'Maximum ADA allowed for acquire expansion (in lovelace)',
    required: false,
    example: 1000000000,
  })
  @IsOptional()
  @IsNumber()
  @Expose()
  acquireExpansionMaxAda?: number;

  @ApiProperty({
    description: 'No maximum ADA for acquire expansion',
    required: false,
    default: false,
  })
  @IsOptional()
  @Expose()
  acquireExpansionNoMax?: boolean;

  @ApiProperty({
    description:
      'Pricing method for acquire expansion: "limit", "market", or "nav" (Robinhood index vaults: VT at pre-money NAV per VT)',
    required: false,
    enum: ['limit', 'market', 'nav'],
    example: 'market',
  })
  @IsOptional()
  @IsString()
  @Expose()
  acquireExpansionPriceType?: 'limit' | 'market' | 'nav';

  @ApiProperty({
    description: 'Limit price (VT per 1 ADA, up to 6 decimals) when using limit pricing',
    required: false,
    example: 10.5,
  })
  @IsOptional()
  @IsNumber()
  @Expose()
  acquireExpansionLimitPrice?: number;

  @ApiProperty({
    description: 'Assets to add to the vault whitelist for asset whitelist update proposals',
    type: [AssetWhitelistProposalDto],
    required: false,
  })
  @ValidateIf(o => o.type === ProposalType.ASSET_WHITELIST_UPDATE)
  @IsArray()
  @ArrayMinSize(1, { message: 'At least one asset must be provided for asset whitelist update proposals' })
  @ValidateNested({ each: true })
  @Type(() => AssetWhitelistProposalDto)
  @Expose()
  assetsWhitelist?: AssetWhitelistProposalDto[];

  @ApiProperty({
    description:
      'Robinhood index vaults, NAV pricing: repeat the acquire expansion every intervalHours (maxRounds rounds, null = until stopped)',
    type: AcquireExpansionRecurringReq,
    required: false,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => AcquireExpansionRecurringReq)
  @Expose()
  acquireExpansionRecurring?: AcquireExpansionRecurringReq;

  @ApiProperty({
    description: 'New target basket for index re-weight proposals (index-weighted Robinhood vaults only)',
    type: IndexBasketReq,
    required: false,
  })
  @ValidateIf(o => o.type === ProposalType.INDEX_REWEIGHT)
  @ValidateNested()
  @Type(() => IndexBasketReq)
  @Expose()
  indexReweight?: IndexBasketReq;

  @ApiProperty({
    description:
      'LP_MIGRATION (Cardano): VyFi pools to leave and Minswap V2 pools to deposit into. ' +
      'Units are policyId+assetName hex or "lovelace"; amounts are base units.',
    required: false,
    example: {
      vyfiRemovals: [{ tokenAUnit: '<VLRM unit>', tokenBUnit: '<ORACLE unit>' }],
      minswapDeposits: [{ tokenAUnit: '<VLRM unit>', tokenBUnit: '<ORACLE unit>' }],
      slippageBps: 100,
    },
  })
  @ValidateIf(o => o.type === ProposalType.LP_MIGRATION)
  @IsObject()
  @Expose()
  lpMigration?: {
    vyfiRemovals?: { tokenAUnit: string; tokenBUnit: string }[];
    minswapDeposits?: { tokenAUnit: string; tokenBUnit: string; maxAmountA?: string; maxAmountB?: string }[];
    slippageBps?: number;
  };

  @ApiProperty({
    description: 'Additional metadata for the proposal',
    required: false,
    example: { assetId: 'xyz-123', targetPrice: '1000' },
  })
  @IsOptional()
  @Expose()
  metadata?: Record<string, any>;
}
