import { randomBytes } from "crypto";

import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectRepository } from "@nestjs/typeorm";
import { instanceToPlain, plainToInstance } from "class-transformer";
import * as csv from "csv-parse";
import {
  Brackets,
  FindOperator,
  In,
  MoreThanOrEqual,
  Not,
  Raw,
  Repository,
} from "typeorm";
import {
  keccak256,
  encodePacked,
  formatEther,
  formatUnits,
  parseEther,
  createPublicClient,
  parseAbi,
  type Address,
} from "viem";

import { DexHunterService } from "../dexhunter/dexhunter.service";
import { GoogleCloudStorageService } from "../google_cloud/google_bucket/bucket.service";
import { PriceService } from "../price/price.service";
import { WayUpPricingService } from "../wayup/wayup-pricing.service";

import { CreateVaultReq } from "./dto/createVault.req";
import { EditUpcomingVaultDto } from "./dto/edit-upcoming-vault.dto";
import { GetAssetsWhitelistDto } from "./dto/get-assets-whitelist.dto";
import { VaultActivityFilter } from "./dto/get-vault-activity.dto";
import {
  GetVaultsDto,
  SortOrder,
  TVLCurrency,
  VaultFilter,
} from "./dto/get-vaults.dto";
import { IncrementViewCountRes } from "./dto/increment-view-count.res";
import { PaginatedResponseDto } from "./dto/paginated-response.dto";
import { PublishVaultDto } from "./dto/publish-vault.dto";
import {
  ActivityType,
  ExpansionDistribution,
  ExpansionRecipient,
  IndexRebalanceActivityAsset,
  IndexRebalanceActivityEvent,
  PhaseTransitionEvent,
  ProposalActivityEvent,
  ProposalLifecycleStage,
  VaultLockSummary,
  TerminationActivityEvent,
  TerminationActivityStatus,
  TerminationStep,
  TransactionActivityEvent,
  VaultActivityItem,
} from "./dto/vault-activity.dto";
import {
  VaultAcquireResponse,
  VaultFullResponse,
  VaultShortResponse,
} from "./dto/vault.response";
import {
  BoundaryTx,
  ExpansionWindow,
  getExpansionWindows,
} from "./expansion-activity";
import { IndexVaultService } from "./index-vault/index-vault.service";
import { GovernanceService } from "./phase-management/governance/governance.service";
import { countSnapshotRecipients } from "./phase-management/governance/snapshot-recipients.util";
import { TerminationStatus } from "./phase-management/governance/termination.service";
import { TransactionsService } from "./processing-tx/offchain-tx/transactions.service";
import { BlockchainWebhookService } from "./processing-tx/onchain/blockchain-webhook.service";
import { BlockchainService } from "./processing-tx/onchain/blockchain.service";
import { EvmContractReader } from "./processing-tx/onchain/evm-contract-reader.service";
import { EvmContributionBackfillService } from "./processing-tx/onchain/evm-contribution-backfill.service";
import { EvmCycleCloseService } from "./processing-tx/onchain/evm-cycle-close.service";
import { EvmLpCarveoutRecord } from "./processing-tx/onchain/evm-lp.config";
import { buildOperationId } from "./processing-tx/onchain/evm-position.service";
import {
  basketAssetCapFor,
  findEvmProtocolVersionByFactory,
} from "./processing-tx/onchain/evm-protocol-versions";
import {
  acquireExpansionCapacity,
  readV13ExpansionVtCapNow,
  readV13RootStatus,
  toV13CycleView,
  VAULT_V13_ABI,
  vaultIsV13,
  type V13RootStatus,
} from "./processing-tx/onchain/evm-v13";
import { sumOutstandingAcquireSignatures } from "./processing-tx/onchain/evm-acquire-signatures";
import { EvmVaultSignerService } from "./processing-tx/onchain/evm-vault-signer.service";
import { ProtocolFeeType } from "./processing-tx/onchain/protocol-fee-config.abi";
import {
  valuation_sc_type,
  vault_sc_privacy,
} from "./processing-tx/onchain/types/vault-sc-type";
import { getAddressFromHash } from "./processing-tx/onchain/utils/lib";
import { VaultManagingService } from "./processing-tx/onchain/vault-managing.service";
import {
  EvmVaultOnchainStatus,
  VAULT_ABI,
} from "./processing-tx/onchain/vault.abi";
import { findTickerImpersonation } from "./utils/ticker-impersonation";
import {
  snapshotHasUser,
  userVaultMembership,
} from "./utils/user-vault-membership";

import { buildEvmTransport, robinhoodChain } from "@/common/evm/evm-transport";
import { AcquirerWhitelistEntity } from "@/database/acquirerWhitelist.entity";
import { Asset } from "@/database/asset.entity";
import { AssetsWhitelistEntity } from "@/database/assetsWhitelist.entity";
import { Claim } from "@/database/claim.entity";
import { ContributorWhitelistEntity } from "@/database/contributorWhitelist.entity";
import { EvmAllocation } from "@/database/evm-allocation.entity";
import { EvmContribution } from "@/database/evm-contribution.entity";
import { EvmIndexRebalance } from "@/database/evm-index-rebalance.entity";
import {
  EvmSnapshotStatus,
  EvmValuationSnapshot,
} from "@/database/evm-valuation-snapshot.entity";
import { FileEntity } from "@/database/file.entity";
import { LinkEntity } from "@/database/link.entity";
import { Proposal } from "@/database/proposal.entity";
import { Snapshot } from "@/database/snapshot.entity";
import { SupportedTokenRow } from "@/database/supported-token.entity";
import { TagEntity } from "@/database/tag.entity";
import {
  TokenVerification,
  VerificationPlatform,
} from "@/database/token-verification.entity";
import { Transaction } from "@/database/transaction.entity";
import { User } from "@/database/user.entity";
import {
  ExpansionScheduleStatus,
  VaultExpansionSchedule,
} from "@/database/vault-expansion-schedule.entity";
import { Vault } from "@/database/vault.entity";
import { transformToSnakeCase } from "@/helpers";
import {
  findSpecBoundsViolations,
  isSpecFieldRequired,
  resolveVaultCreationSpecFromSettings,
} from "@/modules/ai/spec/resolve-spec";
import { DistributionCalculationService } from "@/modules/distribution/distribution-calculation.service";
import { SystemSettingsService } from "@/modules/globals/system-settings";
import { ClaimsService } from "@/modules/vaults/claims/claims.service";
import { CollectionItemDto } from "@/modules/vaults/dto/get-collection-names.dto";
import {
  AssetValuationMethod,
  AssetOriginType,
  AssetStatus,
  AssetType,
} from "@/types/asset.types";
import { ClaimStatus, ClaimType } from "@/types/claim.types";
import { IndexConfig, VaultArchetype } from "@/types/index-vault.types";
import { ProposalStatus, ProposalType } from "@/types/proposal.types";
import { TransactionStatus, TransactionType } from "@/types/transaction.types";
import {
  ContributionWindowType,
  InvestmentWindowType,
  VAULT_CANCELLABLE_STATUSES,
  VAULT_SEARCH_STATUSES,
  ValueMethod,
  VaultPrivacy,
  VaultStatus,
  VaultFailureReason,
  SmartContractVaultStatus,
  ChainType,
} from "@/types/vault.types";

/** Case-insensitive match for whitelist wallet addresses: EVM addresses arrive checksummed or lowercase. */
const sameAddress = (address: string): FindOperator<string> =>
  Raw((alias) => `LOWER(${alias}) = LOWER(:address)`, { address });

/**
 * VaultsService
 *
 * This service manages the creation, publishing, updating, and retrieval of vaults in the system.
 * It handles business logic for vault lifecycle, including draft and published states, asset and whitelist management,
 * CSV parsing, transaction confirmation, and integration with AWS S3, blockchain, and related services.
 *
 * Main responsibilities:
 * - Creating and saving new vaults (draft and published)
 * - Managing vault assets, whitelists, tags, and images
 * - Handling vault publishing and transaction confirmation
 * - Providing paginated and filtered vault listings for users
 * - Supporting vault burning (liquidation) operations
 * - Integrating with AWS S3 for CSV parsing and file management
 * - Integrating with blockchain services for on-chain operations
 */

/**
 * Parse a bigint DB value that may arrive as a bigint, string, or number.
 * Returns 0n for null/undefined. Rejects invalid inputs by returning 0n so
 * that a garbage DB value does not tank the response endpoint.
 */
function safeBigIntFromDb(
  value: bigint | number | string | null | undefined,
): bigint {
  if (value === null || value === undefined) return 0n;
  if (typeof value === "bigint") return value;
  if (typeof value === "number")
    return Number.isInteger(value) ? BigInt(value) : 0n;
  const trimmed = String(value).trim();
  if (!/^-?\d+$/.test(trimmed)) return 0n;
  try {
    return BigInt(trimmed);
  } catch {
    return 0n;
  }
}

/**
 * Convert a bigint to a JS number for display-scale use. Values exceeding
 * Number.MAX_SAFE_INTEGER are clamped to that ceiling — the caller decides
 * whether the resulting approximation is acceptable (min_acquire_threshold is
 * currently always well within safe range for lovelace / whole-ETH storage).
 */
function bigIntToSafeNumber(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER;
  if (value < BigInt(Number.MIN_SAFE_INTEGER)) return Number.MIN_SAFE_INTEGER;
  return Number(value);
}

/**
 * Normalize minAcquireThreshold into a bigint-safe base-unit string for DB.
 * - Cardano expects integer lovelace.
 * - Robinhood accepts fractional ETH and stores wei.
 */
function normalizeMinAcquireThresholdForDb(
  value: number | null | undefined,
  chainType: ChainType | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  if (!Number.isFinite(value) || value < 0) {
    throw new BadRequestException(
      "minAcquireThreshold must be a non-negative number",
    );
  }

  if (chainType === ChainType.robinhood) {
    // The ETH range is checked against the vault creation spec in createVault.
    try {
      return parseEther(String(value)).toString();
    } catch {
      throw new BadRequestException(
        "Invalid minAcquireThreshold for Robinhood chain",
      );
    }
  }

  if (!Number.isInteger(value)) {
    throw new BadRequestException(
      "For Cardano vaults, minAcquireThreshold must be an integer lovelace value",
    );
  }

  return String(value);
}

// ---------------------------------------------------------------------------
// ERC-165 detection for EVM asset-whitelist entries (used to reject NFT
// collections at vault-creation time when evm_nft_assets_enabled is off).
// ---------------------------------------------------------------------------
/** Recipients listed on an expansion card; the card shows the full count. */
const EXPANSION_RECIPIENTS_LIMIT = 25;

const ERC165_ABI = parseAbi([
  "function supportsInterface(bytes4 interfaceId) view returns (bool)",
]);
const ERC721_INTERFACE_ID = "0x80ac58cd" as const;
const ERC1155_INTERFACE_ID = "0xd9b67a26" as const;

/** Admin txs of the EVM termination flow, nested under the termination card. */
const EVM_TERMINATION_TX_TYPES = [
  TransactionType.evmBeginTerminationPreparing,
  TransactionType.evmBeginTermination,
  TransactionType.evmRedeemFor,
  TransactionType.evmDeferTerminationAsset,
  TransactionType.evmResumeTerminationAsset,
  TransactionType.evmFinalizeTermination,
  TransactionType.evmSweepTerminationRemainder,
];

@Injectable()
export class VaultsService {
  private readonly logger = new Logger(VaultsService.name);
  /**
   * The smart contract version retrieved from configuration, used to track
   * which smart contract version was used when publishing vaults.
   */
  private readonly scVersion: string;
  private readonly isMainnet: boolean;

  constructor(
    @InjectRepository(Vault)
    private readonly vaultsRepository: Repository<Vault>,
    @InjectRepository(User)
    private readonly usersRepository: Repository<User>,
    @InjectRepository(LinkEntity)
    private readonly linksRepository: Repository<LinkEntity>,
    @InjectRepository(FileEntity)
    private readonly filesRepository: Repository<FileEntity>,
    @InjectRepository(AssetsWhitelistEntity)
    private readonly assetsWhitelistRepository: Repository<AssetsWhitelistEntity>,
    @InjectRepository(AcquirerWhitelistEntity)
    private readonly acquirerWhitelistRepository: Repository<AcquirerWhitelistEntity>,
    @InjectRepository(TagEntity)
    private readonly tagsRepository: Repository<TagEntity>,
    @InjectRepository(ContributorWhitelistEntity)
    private readonly contributorWhitelistRepository: Repository<ContributorWhitelistEntity>,
    @InjectRepository(Asset)
    private readonly assetsRepository: Repository<Asset>,
    @InjectRepository(Transaction)
    private readonly transactionRepository: Repository<Transaction>,
    @InjectRepository(Proposal)
    private readonly proposalRepository: Repository<Proposal>,
    @InjectRepository(Snapshot)
    private readonly snapshotRepository: Repository<Snapshot>,
    @InjectRepository(TokenVerification)
    private readonly tokenVerificationRepository: Repository<TokenVerification>,
    @InjectRepository(EvmContribution)
    private readonly evmContributionsRepository: Repository<EvmContribution>,
    @InjectRepository(EvmIndexRebalance)
    private readonly indexRebalanceRepository: Repository<EvmIndexRebalance>,
    @InjectRepository(Claim)
    private readonly claimRepository: Repository<Claim>,
    @InjectRepository(EvmValuationSnapshot)
    private readonly evmSnapshotRepository: Repository<EvmValuationSnapshot>,
    private readonly gcsService: GoogleCloudStorageService,
    private readonly vaultContractService: VaultManagingService,
    private readonly blockchainService: BlockchainService,
    private readonly governanceService: GovernanceService,
    private readonly priceService: PriceService,
    private readonly transactionsService: TransactionsService,
    private readonly configService: ConfigService,
    private readonly systemSettingsService: SystemSettingsService,
    private readonly distributionCalculationService: DistributionCalculationService,
    private readonly wayUpPricingService: WayUpPricingService,
    private readonly dexHunterService: DexHunterService,
    private readonly claimsService: ClaimsService,
    private readonly evmVaultSignerService: EvmVaultSignerService,
    private readonly indexVaultService: IndexVaultService,
    private readonly evmCycleCloseService: EvmCycleCloseService,
    private readonly evmContractReader: EvmContractReader,
    private readonly evmContributionBackfillService: EvmContributionBackfillService,
    private readonly blockchainWebhookService: BlockchainWebhookService,
  ) {
    this.scVersion = this.configService.get<string>("SC_VERSION") || "1.0.0"; // Current SC version
    this.isMainnet =
      this.configService.get<string>("CARDANO_NETWORK") === "mainnet";
  }

  /**
   * Parses a CSV file from Google Cloud Storage and extracts valid Cardano addresses.
   * @param file_key - GCS file key
   * @returns Array of valid Cardano addresses
   */
  private async parseCSVFromGCS(file_key: string): Promise<string[]> {
    try {
      const { stream } = await this.gcsService.getCsv(file_key);

      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        const bufferChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        chunks.push(bufferChunk);
      }
      const csvString = Buffer.concat(chunks).toString();

      return new Promise((resolve, reject) => {
        const results: string[] = [];
        csv
          .parse(csvString, {
            columns: false,
            skip_empty_lines: true,
            trim: true,
          })
          .on("data", (data) => {
            const address = data[0];
            if (
              address &&
              typeof address === "string" &&
              /^addr1[a-zA-Z0-9]{98}$/.test(address)
            ) {
              results.push(address);
            }
          })
          .on("end", () => resolve(results))
          .on("error", (error) => reject(error));
      });
    } catch (error) {
      console.error("Error parsing CSV from Google Cloud Storage:", error);
      throw new BadRequestException("Failed to parse CSV file");
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private evmPublicClient: any = null;

  /**
   * Shared read client: built once, with Multicall3 in the chain definition (so `client.multicall`
   * works) and concurrent reads batched into one eth_call.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private getEvmPublicClient(): any {
    if (this.evmPublicClient) return this.evmPublicClient;
    const evmRpcUrl = this.configService.get<string>("EVM_RPC_URL");
    if (!evmRpcUrl) {
      throw new BadRequestException("EVM RPC URL not configured");
    }
    const chainId = Number(
      this.configService.get<string | number>("EVM_CHAIN_ID") || 46630,
    );
    this.evmPublicClient = createPublicClient({
      chain: robinhoodChain(chainId, evmRpcUrl),
      transport: buildEvmTransport(this.configService, evmRpcUrl),
      batch: { multicall: true },
    });
    return this.evmPublicClient;
  }

  /**
   * Rejects EVM asset-whitelist entries that are NFT collections (ERC721/ERC1155)
   * when evm_nft_assets_enabled is off. Detected via ERC-165 supportsInterface
   * rather than a client-supplied type, since whitelist entries carry no NFT/FT
   * marker of their own.
   */
  private async assertNoNftWhitelistEntriesForEvm(
    contractAddresses: string[],
  ): Promise<void> {
    if (
      this.systemSettingsService.evmNftAssetsEnabled ||
      contractAddresses.length === 0
    ) {
      return;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const client: any = this.getEvmPublicClient();
    const nftAddresses: string[] = [];

    await Promise.all(
      contractAddresses.map(async (address) => {
        const [isErc721, isErc1155] = await Promise.all([
          client
            .readContract({
              address: address as Address,
              abi: ERC165_ABI,
              functionName: "supportsInterface",
              args: [ERC721_INTERFACE_ID],
            })
            .catch(() => false),
          client
            .readContract({
              address: address as Address,
              abi: ERC165_ABI,
              functionName: "supportsInterface",
              args: [ERC1155_INTERFACE_ID],
            })
            .catch(() => false),
        ]);

        if (isErc721 || isErc1155) {
          nftAddresses.push(address);
        }
      }),
    );

    if (nftAddresses.length > 0) {
      throw new BadRequestException(
        `NFT assets are temporarily disabled for this chain. Remove NFT contract(s) from the whitelist: ${nftAddresses.join(", ")}`,
      );
    }
  }

  /**
   * Creates a new vault for the specified user with the provided data.
   * Handles validation, file processing, whitelist and tag management, and on-chain transaction creation.
   * Returns the vault ID and a presigned transaction for on-chain publishing.
   *
   * Steps performed:
   * - Validates user and vault parameters
   * - Processes images, whitelists, and tags
   * - Saves the vault and related entities to the database
   * - Prepares on-chain transaction and returns presignedTx
   *
   * @param userId - ID of the vault owner
   * @param data - Vault creation request data (CreateVaultReq)
   * @returns Object containing vaultId and presignedTx
   * @throws UnauthorizedException if user is not found
   * @throws BadRequestException for invalid input or failed creation
   */
  async createVault(
    userId: string,
    data: CreateVaultReq,
  ): Promise<{
    vaultId: string;
    presignedTx?: string;
    txId?: string;
    transactionId?: string;
    adminSignature?: string;
    adminNonce?: string;
    deadline?: number;
    evmVaultConfig?: Record<string, unknown>;
    evmFactoryAddress?: string;
    /** 13 when `evmVaultConfig` must be sent with the V13 factory ABI. */
    evmConfigVersion?: number;
  }> {
    let newVault: Vault | null = null;
    try {
      // ========================================================================
      // SHARED VALIDATIONS (all chains)
      // ========================================================================
      if (!this.systemSettingsService.vaultCreationEnabled) {
        throw new BadRequestException(
          "Vault creation is temporarily unavailable. Please try again later or contact support if this persists.",
        );
      }

      if (this.isMainnet) {
        // Check if user exists and get their wallet address
        const user = await this.usersRepository.findOne({
          where: { id: userId },
          select: ["id", "address"],
        });

        if (!user) {
          throw new UnauthorizedException("User not found");
        }

        // Check if user's address is whitelisted for vault creation
        if (
          !this.systemSettingsService.isAddressWhitelistedForVaultCreation(
            user.address,
          )
        ) {
          throw new UnauthorizedException(
            "Your wallet address is not authorized to create vaults",
          );
        }
      }

      const owner = await this.usersRepository.findOne({
        where: { id: userId },
      });

      if (!owner) {
        throw new UnauthorizedException("User was not authorized!");
      }

      // Validate valuation type based on privacy setting
      if (
        data.privacy === VaultPrivacy.public &&
        data.valueMethod !== ValueMethod.lbe
      ) {
        throw new BadRequestException(
          "Public vaults can only use LBE valuation type",
        );
      }
      if (
        (data.privacy === VaultPrivacy.private ||
          data.privacy === VaultPrivacy.semiPrivate) &&
        ![ValueMethod.lbe, ValueMethod.fixed].includes(data.valueMethod)
      ) {
        throw new BadRequestException(
          "Private and semi-private vaults can use either LBE or fixed valuation type",
        );
      }

      // Validate required fields for fixed valuation type
      if (data.valueMethod === ValueMethod.fixed) {
        if (!data.valuationCurrency) {
          throw new BadRequestException(
            "Valuation currency is required when using fixed valuation type",
          );
        }
        if (!data.valuationAmount) {
          throw new BadRequestException(
            "Valuation amount is required when using fixed valuation type",
          );
        }
      }

      // Validate whether ticker is already used in active vaults (Published, Contribution, Acquire, Locked)
      if (data.vaultTokenTicker) {
        const existingVaultWithTicker = await this.vaultsRepository.exists({
          where: {
            vault_token_ticker: data.vaultTokenTicker,
            vault_status: In([
              VaultStatus.published,
              VaultStatus.contribution,
              VaultStatus.acquire,
              VaultStatus.locked,
            ]),
          },
        });
        if (existingVaultWithTicker)
          throw new BadRequestException(
            "Ticker is already in use by another active vault",
          );
      }

      // Robinhood: block tickers/names that copy a stock token or a known token (Uniswap flags them as impersonators).
      if (data.chainType === ChainType.robinhood) {
        const supported = await this.vaultsRepository.manager.find(
          SupportedTokenRow,
          { select: ["symbol", "name"] },
        );
        const reason = findTickerImpersonation(
          data.vaultTokenTicker,
          data.name,
          supported.map((s) => s.symbol),
          supported.map((s) => s.name),
        );
        if (reason) throw new BadRequestException(reason);
      }

      // ========================================================================
      // CARDANO-ONLY: Asset whitelist LP token validation + collection names
      // EVM:         skipped — no LP concept, no on-chain verification gate
      // ========================================================================
      const uniquePolicyIds = Array.from(
        new Map(
          (data.assetsWhitelist || []).map((obj) => [obj.policyId, obj]),
        ).values(),
      );
      const collectionNameByPolicyId = new Map<string, string>();
      let lpTokenMap = new Map<
        string,
        { onchainId: string | null; isLp: boolean }
      >();

      if (
        data.chainType !== ChainType.robinhood &&
        uniquePolicyIds.length > 0
      ) {
        const uniqueWhitelistItems = Array.from(
          new Map(
            (data.assetsWhitelist || []).map((item) => [
              `${item.policyId}:${item.assetName || ""}`,
              item,
            ]),
          ).values(),
        );
        const whitelistCollections = await this.getCollections(
          uniqueWhitelistItems.map((item) => ({
            policyId: item.policyId,
            assetName: item.assetName || "",
            name: item.name || item.collectionName || item.policyName || "",
            count: item.count || 1,
          })),
        );
        const unverifiedCollections = whitelistCollections.filter(
          (item) => !item.is_verified,
        );
        if (unverifiedCollections.length > 0) {
          throw new BadRequestException(
            `All whitelist tokens must be verified. Unverified policy IDs: ${unverifiedCollections.map((c) => c.policy_id).join(", ")}`,
          );
        }
        for (const c of whitelistCollections) {
          if (c?.policy_id && c.collection_name)
            collectionNameByPolicyId.set(c.policy_id, c.collection_name);
        }

        const policyIds = uniquePolicyIds
          .map((item) => item.policyId)
          .filter(Boolean);
        const lpTokensData = await this.tokenVerificationRepository.find({
          where: { policy_id: In(policyIds) },
          select: ["policy_id", "lp_pool_onchain_id", "is_lp_token"],
        });
        lpTokenMap = new Map(
          lpTokensData.map((lp) => [
            lp.policy_id,
            { onchainId: lp.lp_pool_onchain_id, isLp: lp.is_lp_token },
          ]),
        );

        for (const assetItem of uniquePolicyIds) {
          const lpData = lpTokenMap.get(assetItem.policyId);
          if (lpData?.isLp) {
            if (!lpData.onchainId) {
              throw new BadRequestException(
                `Policy ${assetItem.policyId} is an LP token but missing lp_pool_onchain_id in token_verifications.`,
              );
            }
            assetItem.valuationMethod = AssetValuationMethod.LP_TOKEN_DYNAMIC;
          } else if (
            assetItem.valuationMethod === AssetValuationMethod.LP_TOKEN_DYNAMIC
          ) {
            throw new BadRequestException(
              `Policy ${assetItem.policyId} is not an LP token and cannot use "lp_token_dynamic" valuation method.`,
            );
          }
        }
      } else if (
        data.chainType === ChainType.robinhood &&
        uniquePolicyIds.length > 0
      ) {
        await this.assertNoNftWhitelistEntriesForEvm(
          uniquePolicyIds.map((item) => item.policyId).filter(Boolean),
        );
      }

      // ========================================================================
      // SHARED: Process image files
      // ========================================================================
      const imgKey = data.vaultImage?.split("image/")[1];
      let vaultImg = null;
      if (imgKey) {
        vaultImg = await this.gcsService.createFileRecordForVault(imgKey);
        this.logger.log(`Created new file record for vault image: ${imgKey}`);
      }

      const ftTokenImgKey = data.ftTokenImg?.split("image/")[1];
      let ftTokenImg = null;
      if (ftTokenImgKey) {
        ftTokenImg =
          await this.gcsService.createFileRecordForVault(ftTokenImgKey);
        this.logger.log(
          `Created new file record for FT token image: ${ftTokenImgKey}`,
        );
      }

      // ========================================================================
      // CARDANO-ONLY: Process whitelist CSV files
      // ========================================================================
      let acquirerWhitelistFile = null;
      let contributorWhitelistFile = null;
      if (data.chainType !== ChainType.robinhood) {
        const acquirerWhitelistCsvKey = data.acquirerWhitelistCsv?.key;
        if (acquirerWhitelistCsvKey) {
          acquirerWhitelistFile =
            await this.gcsService.createFileRecordForVault(
              acquirerWhitelistCsvKey,
            );
          this.logger.log(
            `Created new file record for acquirer whitelist: ${acquirerWhitelistCsvKey}`,
          );
        }
        const contributorWhitelistCsvKey =
          data.contributorWhitelistCsv?.split("csv/")[1];
        if (contributorWhitelistCsvKey) {
          contributorWhitelistFile = await this.filesRepository.findOne({
            where: { file_key: contributorWhitelistCsvKey },
          });
        }
      }

      const contributionOpenWindowTime = data.contributionOpenWindowTime
        ? new Date(data.contributionOpenWindowTime)
        : null;
      const acquireOpenWindowTime = data.acquireOpenWindowTime
        ? new Date(data.acquireOpenWindowTime)
        : null;

      // ========================================================================
      // CHAIN-SPECIFIC: Build and save the vault entity
      // ========================================================================
      // Numeric bounds come from the same resolved spec the AI assistant and the client form use
      // (GET /ai/vault-creation-spec), with system settings applied: one place to change a limit.
      const specChain =
        data.chainType === ChainType.robinhood
          ? ChainType.robinhood
          : ChainType.cardano;
      const creationSpec = resolveVaultCreationSpecFromSettings(
        this.systemSettingsService,
        specChain,
        undefined,
        data.vaultArchetype === VaultArchetype.index_weighted
          ? VaultArchetype.index_weighted
          : VaultArchetype.standard,
      );
      const hasAcquirePhase = Number(data.tokensForAcquires) !== 0;
      // Robinhood acquire-only vaults always have a minimum raise (product rule): without one,
      // any acquired ETH would lock the vault. A missing value gets the floor; a set one is range-checked below.
      if (
        specChain === ChainType.robinhood &&
        data.isAcquireOnly &&
        (data.minAcquireThreshold == null ||
          !(Number(data.minAcquireThreshold) > 0))
      ) {
        data.minAcquireThreshold =
          this.systemSettingsService.minAcquireThresholdEth;
      }
      const boundsViolations = findSpecBoundsViolations(
        creationSpec,
        data as unknown as Record<string, unknown>,
        {
          creationThreshold: "Proposal threshold",
          cosigningThreshold: "Vote quorum threshold",
          executionThreshold: "Approval threshold",
          ...(hasAcquirePhase
            ? {
                liquidityPoolContribution: "Liquidity pool contribution",
                acquireWindowDuration: "Acquire window",
              }
            : {}),
          ...(data.isAcquireOnly
            ? {}
            : { contributionDuration: "Contribution window" }),
          ...(specChain === ChainType.robinhood && data.isAcquireOnly
            ? { minAcquireThreshold: "Minimum acquire threshold" }
            : {}),
        },
      );
      if (boundsViolations.length) {
        throw new BadRequestException(
          boundsViolations.map((v) => v.message).join("; "),
        );
      }
      // Conditional requirements and switched-off features come from the same spec the AI and form use.
      const specValues = data as unknown as Record<string, unknown>;
      for (const [name, field] of Object.entries(creationSpec.fields)) {
        if (field.disabled) {
          if (specValues[name] !== undefined)
            specValues[name] = field.default ?? null;
          continue;
        }
        if (
          !field.requiredIf?.length ||
          !isSpecFieldRequired(field, specValues)
        )
          continue;
        const value = specValues[name];
        const missing =
          value === null ||
          value === undefined ||
          value === "" ||
          (typeof field.min === "number" &&
            field.min > 0 &&
            Number(value) === 0);
        if (missing) {
          throw new BadRequestException(`${field.label ?? name} is required`);
        }
      }
      if (
        hasAcquirePhase &&
        !Number.isFinite(Number(data.acquireWindowDuration))
      ) {
        throw new BadRequestException("Acquire window duration is required");
      }

      if (hasAcquirePhase) {
        // A custom start in the past would silently open at creation instead; make the user pick again.
        if (
          data.isAcquireOnly &&
          data.acquireOpenWindowType === InvestmentWindowType.custom &&
          acquireOpenWindowTime &&
          acquireOpenWindowTime.getTime() < Date.now()
        ) {
          throw new BadRequestException(
            'The acquire launch date is in the past. Pick a future date or "Upon vault launch".',
          );
        }
      }

      let evmVaultId: `0x${string}` | undefined;

      const skipsAcquirePhase = Number(data.tokensForAcquires) === 0;
      const contributionDuration = data.isAcquireOnly
        ? null
        : data.contributionDuration;
      const acquireWindowDuration = skipsAcquirePhase
        ? null
        : data.acquireWindowDuration;
      const acquireOpenWindowTimeForDb = skipsAcquirePhase
        ? null
        : acquireOpenWindowTime;
      const contributionOpenWindowTimeForDb = data.isAcquireOnly
        ? null
        : contributionOpenWindowTime;

      // Index-weighted vaults raise native only and buy the basket at lock, so
      // the basket is resolved (decimals, tradeability) before anything is saved.
      const isIndexVault =
        data.vaultArchetype === VaultArchetype.index_weighted;
      const archetype = isIndexVault
        ? VaultArchetype.index_weighted
        : VaultArchetype.standard;
      // Which vault types a chain offers is operational policy, not a code
      // constant: Robinhood is index-only until RWA and NFT vaults land there.
      const chainType =
        data.chainType === ChainType.robinhood
          ? ChainType.robinhood
          : ChainType.cardano;
      if (
        chainType === ChainType.robinhood &&
        !this.systemSettingsService.evmEnabled
      ) {
        throw new BadRequestException(
          "Robinhood Chain vaults are temporarily unavailable. Please try again later or contact support if this persists.",
        );
      }
      if (
        !this.systemSettingsService.isVaultArchetypeEnabled(
          chainType,
          archetype,
        )
      ) {
        throw new BadRequestException(
          `${archetype === VaultArchetype.index_weighted ? "Index-weighted" : "Standard"} vaults are not available on ` +
            `${chainType === ChainType.robinhood ? "Robinhood Chain" : "Cardano"} right now`,
        );
      }

      let indexConfig: IndexConfig | null = null;
      if (isIndexVault) {
        if (data.chainType !== ChainType.robinhood) {
          throw new BadRequestException(
            "Index-weighted vaults are only available on Robinhood Chain",
          );
        }
        if (!data.isAcquireOnly || Number(data.tokensForAcquires) !== 100) {
          throw new BadRequestException(
            "Index-weighted vaults must use the acquire-only preset with 100% of tokens for acquirers",
          );
        }
        if (!data.indexBasket?.targets?.length) {
          throw new BadRequestException(
            "Index-weighted vaults need a target basket",
          );
        }
        const targets = await this.indexVaultService.resolveBasket(
          data.indexBasket.targets,
        );
        indexConfig = this.indexVaultService.buildConfig(
          targets,
          data.indexBasket.reserveBps,
          null,
          undefined,
          {
            autoRebalance: data.indexBasket.autoRebalance,
            rebalanceCadenceDays: data.indexBasket.rebalanceCadenceDays,
          },
        );
      }

      if (data.chainType === ChainType.robinhood) {
        const minAcquireThresholdForDb = normalizeMinAcquireThresholdForDb(
          data.minAcquireThreshold,
          data.chainType,
        );
        // V10+ factories scope IDs to the creator. Pinned V8/V9 factories keep them global, so
        // 32 random bytes stay: the ID is unguessable until the creator's transaction is public.
        evmVaultId = keccak256(
          encodePacked(
            ["address", "uint256", "bytes32"],
            [
              owner.address as `0x${string}`,
              BigInt(Date.now()),
              `0x${randomBytes(32).toString("hex")}`,
            ],
          ),
        );
        const chainId = this.configService.get<number>("EVM_CHAIN_ID", 46630);
        const vaultData = transformToSnakeCase({
          ...data,
          // EVM VT follows the standard 18-decimal precision.
          ftTokenDecimals: 18,
          minAcquireThreshold: minAcquireThresholdForDb,
          owner,
          contributionDuration,
          acquireWindowDuration,
          acquireOpenWindowTime: acquireOpenWindowTimeForDb,
          contributionOpenWindowTime: contributionOpenWindowTimeForDb,
          timeElapsedIsEqualToTime: data.timeElapsedIsEqualToTime,
          vaultStatus: VaultStatus.draft,
          chainType: ChainType.robinhood,
          chainId,
          evmVaultId,
          // Pinned at creation: the vault keeps this address set for life.
          evmProtocolVersion:
            findEvmProtocolVersionByFactory(
              Number(chainId),
              this.configService.get<string>("EVM_FACTORY_ADDRESS"),
            )?.version ?? null,
          vaultImage: vaultImg,
          ftTokenImg,
        });
        delete vaultData.assets_whitelist;
        delete vaultData.acquirer_whitelist;
        delete vaultData.contributor_whitelist;
        delete vaultData.tags;
        delete vaultData.acquirer_whitelist_csv;
        delete vaultData.contributor_whitelist_csv;
        delete vaultData.index_basket;
        // Expandable unless the creator turned it off (index vaults have no checkbox).
        vaultData.is_expandable_asset_whitelist =
          data.isExpandableAssetWhitelist ?? true;
        // Set after the snake-case transform, which would otherwise rewrite the config's own keys.
        vaultData.vault_archetype = isIndexVault
          ? VaultArchetype.index_weighted
          : VaultArchetype.standard;
        vaultData.index_config = indexConfig;
        newVault = await this.vaultsRepository.save(vaultData as Vault);
      } else {
        const minAcquireThresholdForDb = normalizeMinAcquireThresholdForDb(
          data.minAcquireThreshold,
          data.chainType,
        );
        const vaultData = transformToSnakeCase({
          ...data,
          minAcquireThreshold: minAcquireThresholdForDb,
          owner,
          contributionDuration,
          acquireWindowDuration,
          acquireOpenWindowTime: acquireOpenWindowTimeForDb,
          contributionOpenWindowTime: contributionOpenWindowTimeForDb,
          timeElapsedIsEqualToTime: data.timeElapsedIsEqualToTime,
          vaultStatus: VaultStatus.created,
          vaultImage: vaultImg,
          ftTokenImg,
          acquirerWhitelistCsv: acquirerWhitelistFile,
          contributorWhitelistCsv: contributorWhitelistFile,
        });
        delete vaultData.assets_whitelist;
        delete vaultData.acquirer_whitelist;
        delete vaultData.contributor_whitelist;
        delete vaultData.tags;
        // Expandable unless the creator turned it off (index vaults have no checkbox).
        vaultData.is_expandable_asset_whitelist =
          data.isExpandableAssetWhitelist ?? true;
        try {
          newVault = await this.vaultsRepository.save(vaultData as Vault);
          newVault = await this.vaultsRepository.findOne({
            where: { id: newVault.id },
          });
        } catch (error) {
          if (
            (error as any).code === "23505" &&
            (error as any).detail?.includes("already exists")
          ) {
            this.logger.warn(
              "Duplicate key constraint violation during vault creation, retrying without file relations:",
              (error as any).detail,
            );
            const vaultDataWithoutFiles = { ...vaultData };
            delete vaultDataWithoutFiles.vaultImage;
            delete vaultDataWithoutFiles.ftTokenImg;
            delete vaultDataWithoutFiles.acquirerWhitelistCsv;
            delete vaultDataWithoutFiles.contributorWhitelistCsv;
            try {
              newVault = await this.vaultsRepository.save(
                vaultDataWithoutFiles as Vault,
              );
              this.logger.log(
                "Vault creation succeeded without file relations",
              );
            } catch (retryError) {
              this.logger.error(
                "Vault creation failed even without file relations:",
                retryError,
              );
              throw new BadRequestException(
                "Failed to create vault due to file conflicts. Please try again.",
              );
            }
          } else {
            throw error;
          }
        }
      }

      // ========================================================================
      // SHARED: Save all related entities (same for both chains)
      // ========================================================================

      // Social links
      if (data.socialLinks?.length > 0) {
        await this.linksRepository.save(
          data.socialLinks.map((link) =>
            this.linksRepository.create({
              vault: newVault,
              name: link.name,
              url: link.url,
            }),
          ),
        );
      }

      // Assets whitelist
      // - Cardano: lpTokenMap and collectionNameByPolicyId are populated above
      // - EVM:     both maps are empty → lp_pool_onchain_id saves as null, names fall back to client-provided values
      let maxCountOf = 0;
      await Promise.all(
        uniquePolicyIds.map(async (assetItem) => {
          if (!assetItem.policyId) return;
          const lpData = lpTokenMap.get(assetItem.policyId);
          const rawName =
            assetItem.collectionName ||
            collectionNameByPolicyId.get(assetItem.policyId) ||
            assetItem.name ||
            assetItem.policyName ||
            null;
          const result = await this.assetsWhitelistRepository
            .createQueryBuilder()
            .insert()
            .values({
              vault: newVault,
              policy_id: assetItem.policyId,
              collection_name: rawName ? rawName.slice(0, 255) : null,
              asset_count_cap_min: assetItem.countCapMin,
              asset_count_cap_max: assetItem.countCapMax,
              valuation_method: assetItem.valuationMethod || "market",
              custom_price_ada: assetItem.customPriceAda || null,
              custom_price_native_wei: assetItem.customPriceNativeWei ?? null,
              lp_pool_onchain_id: lpData?.onchainId || null,
            })
            .orIgnore()
            .execute();
          if (result.identifiers.length > 0 && assetItem.countCapMax)
            maxCountOf += Number(assetItem.countCapMax);
        }),
      );
      newVault.max_contribute_assets = maxCountOf;
      await this.vaultsRepository.save(newVault);

      // Acquirer whitelist
      // - Cardano: merges CSV addresses + inline list
      // - EVM:     inline list only (no CSV)
      const acquirerFromCsv = acquirerWhitelistFile
        ? await this.parseCSVFromGCS(acquirerWhitelistFile.file_key)
        : [];
      const allAcquirer = new Set([
        ...(data.acquirerWhitelist?.map((i) => i.walletAddress) ?? []),
        ...acquirerFromCsv,
      ]);
      await Promise.all(
        [...allAcquirer].map((walletAddress) =>
          this.acquirerWhitelistRepository.save({
            vault: newVault,
            wallet_address: walletAddress,
          }),
        ),
      );

      // Contributor whitelist
      const contributorsFromCsv = contributorWhitelistFile
        ? await this.parseCSVFromGCS(contributorWhitelistFile.file_key)
        : [];
      const allContributors = new Set([
        ...(owner.address ? [owner.address] : []),
        ...(data.contributorWhitelist?.map((i) => i.walletAddress) ?? []),
        ...contributorsFromCsv,
      ]);
      await this.contributorWhitelistRepository.save(
        [...allContributors].map((wa) => ({
          vault: newVault,
          wallet_address: wa,
        })),
      );

      // Tags
      if (data.tags?.length > 0) {
        const tags = await Promise.all(
          data.tags.map(async (tagName) => {
            let tag = await this.tagsRepository.findOne({
              where: { name: tagName },
            });
            if (!tag) tag = await this.tagsRepository.save({ name: tagName });
            return tag;
          }),
        );
        newVault.tags = tags;
        await this.vaultsRepository.save(newVault);
      }

      // ========================================================================
      // CHAIN-SPECIFIC: On-chain transaction creation
      // ========================================================================
      if (data.chainType === ChainType.robinhood) {
        const payload =
          await this.evmVaultSignerService.prepareVaultCreationWithExistingVault(
            userId,
            newVault.id,
            evmVaultId,
            data,
          );
        return {
          vaultId: newVault.id,
          transactionId: payload.transactionId,
          adminSignature: payload.adminSignature,
          adminNonce: payload.adminNonce,
          deadline: payload.deadline,
          evmVaultConfig: payload.evmVaultConfig as unknown as Record<
            string,
            unknown
          >,
          evmFactoryAddress: payload.factoryAddress,
          ...(payload.configVersion
            ? { evmConfigVersion: payload.configVersion }
            : {}),
        };
      }

      // ---- Cardano: load whitelists, validate size, build presigned tx -------
      const finalVault = await this.vaultsRepository.findOne({
        where: { id: newVault.id },
        relations: [
          "owner",
          "social_links",
          "tags",
          "vault_image",
          "ft_token_img",
        ],
      });
      if (!finalVault)
        throw new BadRequestException("Failed to retrieve created vault");

      const assetsWhitelistData = await this.assetsWhitelistRepository.find({
        where: { vault: { id: newVault.id } },
        select: ["policy_id"],
      });
      const policyWhitelist = [
        ...new Set(assetsWhitelistData.map((item) => item.policy_id)),
      ];

      const contributorWhitelistData =
        await this.contributorWhitelistRepository.find({
          where: { vault: { id: newVault.id } },
          select: ["wallet_address"],
        });
      const acquirerWhitelistData = await this.acquirerWhitelistRepository.find(
        {
          where: { vault: { id: newVault.id } },
          select: ["wallet_address"],
        },
      );

      const contributorAddresses = contributorWhitelistData.map(
        (item) => item.wallet_address,
      );
      const acquirerAddresses = acquirerWhitelistData.map(
        (item) => item.wallet_address,
      );
      const allowedContributors = [
        ...new Set([
          ...(finalVault.owner?.address ? [finalVault.owner.address] : []),
          ...contributorAddresses,
          ...acquirerAddresses,
        ]),
      ];

      const MAX_COMBINED_WHITELIST_SIZE = 100;
      if (allowedContributors.length > MAX_COMBINED_WHITELIST_SIZE) {
        throw new BadRequestException(
          `Combined whitelist exceeds maximum limit. ` +
            `You have ${allowedContributors.length} unique addresses ` +
            `(${contributorAddresses.length} contributors + ${acquirerAddresses.length} acquirers). ` +
            `Maximum allowed is ${MAX_COMBINED_WHITELIST_SIZE} unique addresses to stay within Cardano transaction size limits.`,
        );
      }
      this.logger.log(
        `Vault ${newVault.id}: Combined whitelist — ${contributorAddresses.length} contributors + ${acquirerAddresses.length} acquirers = ${allowedContributors.length} unique addresses`,
      );

      const privacy = vault_sc_privacy[finalVault.privacy as VaultPrivacy];
      const valueMethod =
        valuation_sc_type[finalVault.value_method as ValueMethod];

      let startTime: number;
      let assetWindow: { start: number; end: number };
      let acquireWindow: { start: number; end: number };

      if (finalVault.is_acquire_only) {
        // Acquire-only vaults have no contribution phase.
        // Compute acquire window start based on acquire_open_window_type.
        let acquireStartTime: number;
        if (
          finalVault.acquire_open_window_type ===
          InvestmentWindowType.uponAssetWindowClosing
        ) {
          acquireStartTime = new Date().getTime();
        } else if (
          finalVault.acquire_open_window_type === InvestmentWindowType.custom &&
          finalVault.acquire_open_window_time
        ) {
          const customTime = Number(finalVault.acquire_open_window_time);
          const currentTime = new Date().getTime();
          const timeDifference = customTime - currentTime;
          let adjustmentAmount = 1800000;
          if (timeDifference < 1800000) {
            if (timeDifference > 60000) {
              adjustmentAmount = Math.max(
                Math.floor(timeDifference / 2),
                30000,
              );
            } else if (timeDifference > 0) {
              adjustmentAmount = 10000;
            } else {
              adjustmentAmount = 0;
            }
          }
          acquireStartTime = customTime - adjustmentAmount;
        } else {
          throw new BadRequestException(
            "Invalid acquire window configuration for acquire-only vault",
          );
        }

        // Use a zero-duration asset window coinciding with the acquire start
        // (no contributions are expected, the SC won't be used for asset UTXOs)
        assetWindow = { start: acquireStartTime, end: acquireStartTime };
        acquireWindow = {
          start: acquireStartTime,
          end: acquireStartTime + Number(finalVault.acquire_window_duration),
        };
      } else {
        if (
          finalVault.contribution_open_window_type ===
          ContributionWindowType.uponVaultLaunch
        ) {
          startTime = new Date().getTime();
        } else if (
          finalVault.contribution_open_window_type ===
            ContributionWindowType.custom &&
          finalVault.contribution_open_window_time
        ) {
          // contribution_open_window_time is already in milliseconds due to @Transform in entity
          startTime = Number(finalVault.contribution_open_window_time);
        } else {
          throw new BadRequestException(
            "Invalid contribution window configuration",
          );
        }

        assetWindow = {
          start: startTime,
          end: startTime + Number(finalVault.contribution_duration),
        };

        if (Number(finalVault.tokens_for_acquires) === 0) {
          acquireWindow = { start: assetWindow.end, end: assetWindow.end };
        } else {
          // Calculate acquire window start time
          let acquireStartTime: number;
          if (
            finalVault.acquire_open_window_type ===
            InvestmentWindowType.uponAssetWindowClosing
          ) {
            acquireStartTime = assetWindow.end;
          } else if (
            finalVault.acquire_open_window_type ===
              InvestmentWindowType.custom &&
            finalVault.acquire_open_window_time
          ) {
            // acquire_open_window_time is already in milliseconds due to @Transform in entity
            const customTime = Number(finalVault.acquire_open_window_time);
            const currentTime = new Date().getTime();
            const timeDifference = customTime - currentTime;

            let adjustmentAmount = 1800000; // 30 minutes in milliseconds

            // If custom time is less than 30 minutes in the future, adjust the buffer
            if (timeDifference < 1800000) {
              if (timeDifference > 60000) {
                // If more than 1 minute in future, use half the time difference as buffer (minimum 30 seconds)
                adjustmentAmount = Math.max(
                  Math.floor(timeDifference / 2),
                  30000,
                );
              } else if (timeDifference > 0) {
                // Less than 1 minute - use minimal 10 second buffer
                adjustmentAmount = 10000;
              } else {
                adjustmentAmount = 0;
              }
            }

            acquireStartTime = customTime - adjustmentAmount;
          } else {
            throw new BadRequestException(
              "Invalid acquire window configuration",
            );
          }

          acquireWindow = {
            start: acquireStartTime,
            end: acquireStartTime + Number(finalVault.acquire_window_duration),
          };
        }
      }

      const {
        presignedTx,
        contractAddress,
        vaultAssetName,
        scriptHash,
        applyParamsResult,
        transactionId,
      } = await this.vaultContractService.createOnChainVaultTx({
        vaultName: finalVault.name,
        customerAddress: finalVault.owner.address,
        vaultId: finalVault.id,
        allowedPolicies: policyWhitelist,
        allowedContributors,
        contractType: privacy,
        valueMethod,
        assetWindow,
        acquireWindow,
        userId: finalVault.owner.id,
      });

      finalVault.contract_address = contractAddress;
      finalVault.asset_vault_name = vaultAssetName;
      finalVault.script_hash = scriptHash;
      finalVault.apply_params_result = applyParamsResult;
      finalVault.ft_token_decimals = 6;
      await this.vaultsRepository.save(finalVault);

      return { vaultId: finalVault.id, presignedTx, txId: transactionId };
    } catch (error: any) {
      this.logger.error("Error creating vault:", error);

      // Revert the partially-created vault to draft so the user can retry from their drafts.
      // Deletion would require cascading through vault_tags, transactions, and other FK-constrained
      // tables — reverting to draft is simpler and keeps all related data intact.
      if (newVault?.id) {
        try {
          await this.vaultsRepository.update(
            { id: newVault.id },
            { vault_status: VaultStatus.draft },
          );
          this.logger.log(
            `Reverted vault ${newVault.id} to draft status after creation failure`,
          );
        } catch (cleanupError) {
          this.logger.error(
            `Failed to revert vault ${newVault.id} to draft:`,
            cleanupError,
          );
        }
      }

      // Handle database constraint violations as fallback
      if (error.code === "23505") {
        if (error.detail?.includes("vault_image_id")) {
          throw new BadRequestException(
            "The selected vault image is already in use. The vault was created without the image.",
          );
        }
        if (error.detail?.includes("ft_token_img_id")) {
          throw new BadRequestException(
            "The selected FT token image is already in use. The vault was created without the image.",
          );
        }
        if (error.detail?.includes("acquirer_whitelist_csv_id")) {
          throw new BadRequestException(
            "The selected acquirer whitelist CSV is already in use. The vault was created without the CSV file.",
          );
        }
        throw new BadRequestException(
          "Some files you selected are already in use. The vault was created without those files.",
        );
      }

      throw error;
    }
  }

  /**
   * Polls briefly for the creation receipt and runs the webhook's confirmation
   * logic on it (sets contract_address from VaultCreated, confirms the tx).
   * Idempotent with the webhook and the stuck-tx cron, which stay as fallbacks.
   */
  private async applyEvmCreationReceipt(txHash: string): Promise<void> {
    for (let attempt = 0; attempt < 20; attempt++) {
      if (attempt > 0)
        await new Promise((resolve) => setTimeout(resolve, 3_000));
      let receipt: Awaited<
        ReturnType<EvmContractReader["getTransactionReceipt"]>
      >;
      try {
        receipt = await this.evmContractReader.getTransactionReceipt(
          txHash as `0x${string}`,
        );
      } catch {
        continue; // not mined yet, or RPC lag
      }
      if (!receipt) continue;

      await this.blockchainWebhookService.applyEvmTransactionStatus(
        txHash,
        Number(receipt.transactionIndex ?? 0),
        receipt.status === "success"
          ? TransactionStatus.confirmed
          : TransactionStatus.failed,
        (receipt.logs ?? []).map((l: any) => ({
          topics: (l.topics ?? []) as string[],
          data: String(l.data ?? "0x"),
        })),
      );
      return;
    }
    this.logger.warn(
      `EVM vault creation ${txHash} not visible after 60s — leaving it to the webhook / stuck-tx cron`,
    );
  }

  /**
   * Publishes a vault by submitting a signed transaction and updating vault status.
   * Starts transaction confirmation in the background.
   * @param userId - ID of the vault owner
   * @param signedTx - Signed transaction object
   * @returns Full vault response
   */
  async publishVault(
    userId: string,
    signedTx: PublishVaultDto,
  ): Promise<VaultFullResponse> {
    // ---- EVM (Robinhood) path -----------------------------------------------
    if (signedTx.chainType === ChainType.robinhood) {
      if (!signedTx.txHash)
        throw new BadRequestException(
          "txHash is required for EVM vault publishing",
        );
      if (!signedTx.txId)
        throw new BadRequestException(
          "txId (transaction record ID) is required for EVM vault publishing",
        );
      await this.evmVaultSignerService.confirmVaultCreation(
        userId,
        signedTx.vaultId,
        signedTx.txHash,
        signedTx.txId,
      );
      // The on-chain windows open at creation, so waiting for the webhook (or,
      // without one, the 10-minute stuck-tx cron) can eat a short acquire window
      // before the vault ever leaves `published`. Apply the receipt ourselves.
      this.applyEvmCreationReceipt(signedTx.txHash).catch((err) =>
        this.logger.warn(
          `EVM vault creation catch-up failed for ${signedTx.txHash}: ${(err as Error).message}`,
        ),
      );
      return this.getVaultById(signedTx.vaultId, userId);
    }

    // ---- Cardano path (original) --------------------------------------------
    const vault = await this.vaultsRepository.findOne({
      where: {
        id: signedTx.vaultId,
      },
      relations: ["owner"],
    });
    if (vault.owner.id !== userId) {
      throw new UnauthorizedException("You must be an owner of vault!");
    }

    const publishedTx = await this.vaultContractService.submitOnChainVaultTx(
      signedTx,
      vault,
      userId,
    );

    vault.contract_address = getAddressFromHash(
      vault.script_hash,
      this.blockchainService.getNetworkId(),
    );
    vault.vault_status = VaultStatus.published;
    vault.publication_hash = publishedTx.txHash;
    vault.last_update_tx_hash = publishedTx.txHash;
    vault.sc_version = this.scVersion;
    await this.vaultsRepository.save(vault);

    await this.usersRepository.increment(
      { id: vault.owner.id },
      "total_vaults",
      1,
    );

    return plainToInstance(VaultFullResponse, instanceToPlain(vault), {
      excludeExtraneousValues: true,
    });
  }

  /**
   * DEPRECATED FOR NOW, NOT IN USE
   * Retrieves top 5 public vaults currently in the acquire phase, sorted by total assets cost in ADA.
   * Calculates time left for the acquire phase for each vault.
   * @returns Array of VaultAcquireResponse objects
   */
  async getTopPublicAcquireVaults(): Promise<VaultAcquireResponse[]> {
    const vaults = await this.vaultsRepository
      .createQueryBuilder("vault")
      .leftJoinAndSelect("vault.vault_image", "file")
      .select([
        "vault.id",
        "vault.name",
        "vault.total_assets_cost_ada",
        "vault.total_assets_cost_usd",
        "vault.acquire_phase_start",
        "vault.acquire_window_duration",
        "vault.privacy",
        "vault.vault_status",
        "file.file_url",
      ])
      .where("vault.privacy = :privacy", { privacy: VaultPrivacy.public })
      .andWhere("vault.vault_status = :status", { status: VaultStatus.acquire })
      .orderBy("vault.total_assets_cost_ada", "DESC")
      .take(5)
      .getMany();

    return vaults.map((vault) => {
      const start = vault.acquire_phase_start ?? new Date();
      const duration = Number(vault.acquire_window_duration);
      const timeLeft = new Date(start.getTime() + duration);
      const { acquire_phase_start, ...rest } = vault as Vault & {
        acquire_phase_start: Date;
      };

      return {
        ...rest,
        acquire_phase_start: acquire_phase_start
          ? acquire_phase_start.toISOString()
          : null,
        timeLeft: timeLeft.toISOString(),
      } as VaultAcquireResponse;
    });
  }

  /**
   * Retrieves a vault by ID for a user, including asset and price calculations.
   * @param vaultId - Vault ID
   * @param userId - (Optional) User ID for access control
   * @returns Full vault response
   */
  /**
   * A private vault is shown only to a signed-in user who is part of it: the owner, a wallet on
   * its contributor or acquirer whitelist, or a holder (contributed assets, VT or LP in a snapshot).
   */
  private async assertPrivateVaultAccess(
    vault: Vault,
    userId?: string,
  ): Promise<void> {
    if (vault.privacy !== VaultPrivacy.private) return;
    if (!userId)
      throw new UnauthorizedException("Sign in to view this private vault");

    const ownerId =
      typeof vault.owner === "string" ? vault.owner : vault.owner?.id;
    if (ownerId === userId) return;

    const user = await this.usersRepository.findOne({
      where: { id: userId },
      select: ["id", "address"],
    });
    if (user?.address) {
      const where = {
        vault: { id: vault.id },
        wallet_address: sameAddress(user.address),
      };
      const [isContributor, isAcquirer] = await Promise.all([
        this.contributorWhitelistRepository.exists({ where }),
        this.acquirerWhitelistRepository.exists({ where }),
      ]);
      if (isContributor || isAcquirer) return;
    }

    const isMember = await this.vaultsRepository
      .createQueryBuilder("vault")
      .where("vault.id = :vaultId", { vaultId: vault.id })
      .andWhere(userVaultMembership(userId, user?.address))
      .getExists();
    if (isMember) return;

    throw new ForbiddenException("This vault is private");
  }

  async getVaultById(
    vaultId: string,
    userId?: string,
  ): Promise<VaultFullResponse> {
    const vault = await this.vaultsRepository.findOne({
      where: {
        id: vaultId,
        deleted: false,
        vault_status: Not(VaultStatus.draft),
      },
      relations: ["social_links", "vault_image", "ft_token_img", "tags"],
      join: {
        alias: "vault",
        leftJoinAndSelect: {
          owner: "vault.owner",
        },
      },
      loadRelationIds: {
        relations: ["owner"],
        disableMixedMap: true,
      },
    });

    if (!vault) {
      throw new BadRequestException("Vault not found");
    }

    await this.assertPrivateVaultAccess(vault, userId);

    // Load only necessary fields from whitelists
    const [assetsWhitelist, acquirerWhitelist] = await Promise.all([
      this.assetsWhitelistRepository.find({
        where: { vault: { id: vaultId } },
        select: [
          "policy_id",
          "collection_name",
          "asset_count_cap_min",
          "asset_count_cap_max",
          "valuation_method",
          "custom_price_ada",
          "custom_price_native_wei",
        ],
      }),
      this.acquirerWhitelistRepository.find({
        where: { vault: { id: vaultId } },
        select: ["wallet_address"],
      }),
    ]);

    // Attach to vault object for DTO transformation
    vault.assets_whitelist = assetsWhitelist;
    vault.acquirer_whitelist = acquirerWhitelist;

    // Get count of active assets for this vault (PENDING, LOCKED, EXTRACTED, OFFERED)
    // Includes both contributed and bought assets
    // For FTs: convert raw quantities to decimal-adjusted quantities in SQL for performance
    const { lockedNFTCount, lockedFTsCount } = await this.assetsRepository
      .createQueryBuilder("asset")
      .select([
        `SUM(CASE WHEN asset.type = :nftType THEN 1 ELSE 0 END) as "lockedNFTCount"`,
        `SUM(
          CASE 
            WHEN asset.type = :ftType THEN 
              CASE 
                WHEN COALESCE(asset.decimals, 6) > 0 
                THEN asset.quantity / POWER(10, COALESCE(asset.decimals, 6))
                ELSE asset.quantity
              END
            ELSE 0 
          END
        ) as "lockedFTsCount"`,
      ])
      .where("asset.vault_id = :vaultId", { vaultId })
      .andWhere("asset.status IN (:...statuses)", {
        statuses: [
          AssetStatus.PENDING,
          AssetStatus.LOCKED,
          AssetStatus.EXTRACTED,
          AssetStatus.OFFERED,
        ],
      })
      .andWhere("asset.origin_type IN (:...originTypes)", {
        originTypes: [
          AssetOriginType.CONTRIBUTED,
          AssetOriginType.BOUGHT,
          AssetOriginType.OFFERED,
        ],
      })
      .setParameters({
        nftType: AssetType.NFT,
        ftType: AssetType.FT,
      })
      .getRawOne()
      .then((result) => ({
        lockedNFTCount: Number(result?.lockedNFTCount || 0),
        lockedFTsCount: Number(result?.lockedFTsCount || 0),
      }));

    const lockedAssetsCount = lockedNFTCount + lockedFTsCount;

    const rawAssetsByPolicy = await this.assetsRepository
      .createQueryBuilder("asset")
      .select("asset.policy_id", "policyId")
      .addSelect("asset.type", "assetType")
      .addSelect(
        `COUNT(DISTINCT CASE WHEN asset.type = :nftType THEN asset.id END)`,
        "nftCount",
      )
      .addSelect(
        `SUM(CASE WHEN asset.type != :nftType THEN asset.quantity ELSE 0 END)`,
        "ftQuantityRaw",
      )
      .addSelect(
        `MAX(CASE WHEN asset.type != :nftType THEN COALESCE(asset.decimals, 0) ELSE 0 END)`,
        "decimals",
      )
      .where("asset.vault_id = :vaultId", { vaultId })
      .andWhere("asset.status IN (:...statuses)", {
        statuses: [
          AssetStatus.PENDING,
          AssetStatus.LOCKED,
          AssetStatus.EXTRACTED,
          AssetStatus.OFFERED,
        ],
      })
      .andWhere("asset.deleted = false")
      .andWhere(`asset.policy_id != 'lovelace'`)
      .andWhere(
        `COALESCE(asset.metadata->>'purpose', '') != 'vault_creation_fee'`,
      )
      .setParameters({
        nftType: AssetType.NFT,
      })
      .groupBy("asset.policy_id, asset.type")
      .getRawMany();

    // Convert raw FT quantities to decimal-adjusted quantities
    const policyQuantityMap = new Map<string, number>();
    for (const row of rawAssetsByPolicy) {
      const policyId = row.policyId;
      const nftCount = Number(row.nftCount || 0);
      const ftQuantityRaw = Number(row.ftQuantityRaw || 0);
      const decimals = Number(row.decimals || 0);

      // Convert FT raw quantity to decimal-adjusted
      const ftQuantityAdjusted =
        decimals > 0 ? ftQuantityRaw / Math.pow(10, decimals) : ftQuantityRaw;
      const totalQuantity = nftCount + ftQuantityAdjusted;

      if (policyQuantityMap.has(policyId)) {
        policyQuantityMap.set(
          policyId,
          policyQuantityMap.get(policyId)! + totalQuantity,
        );
      } else {
        policyQuantityMap.set(policyId, totalQuantity);
      }
    }

    const assetsByPolicy: Array<{ policyId: string; quantity: number }> =
      Array.from(policyQuantityMap.entries()).map(([policyId, quantity]) => ({
        policyId,
        quantity,
      }));

    // Calculate expansion asset data if vault is in expansion or has had expansion
    let expansionAssetsCount = 0;
    let expansionAssetMax: number | undefined;
    let expansionNoMax: boolean | undefined;
    let expansionNoLimit: boolean | undefined;
    let expansionPriceType: "limit" | "market" | undefined;
    let expansionLimitPrice: number | undefined;
    let expansionAssetsByPolicy: Array<{
      policyId: string;
      quantity: number;
      collectionName: string | null;
    }> = [];
    let expansionWhitelist: Array<{
      policyId: string;
      collectionName: string | null;
    }> = [];

    // Acquire expansion data
    let acquireExpansionCurrentAdaLovelace: number | undefined;
    let acquireExpansionRaisedWei: bigint | undefined;
    let acquireExpansionMaxAdaLovelace: number | undefined;
    let acquireExpansionNoMax: boolean | undefined;
    let acquireExpansionPriceType: "limit" | "market" | "nav" | undefined;
    let acquireExpansionLimitPrice: number | undefined;
    let acquireExpansionMarketPrice: number | undefined;

    // Only check vault_status to determine if vault is currently in expansion
    // expansion_phase_start is preserved as a historical timestamp
    if (vault.vault_status === VaultStatus.expansion) {
      // Find the latest expansion proposal
      const expansionProposal = await this.proposalRepository.findOne({
        where: {
          vaultId: vault.id,
          proposalType: ProposalType.EXPANSION,
          status: ProposalStatus.EXECUTED,
        },
        order: { executionDate: "DESC" },
      });

      if (expansionProposal?.metadata?.expansion) {
        expansionAssetMax = expansionProposal.metadata.expansion.assetMax;
        expansionNoMax = expansionProposal.metadata.expansion.noMax;
        expansionNoLimit = expansionProposal.metadata.expansion.noLimit;
        expansionPriceType = expansionProposal.metadata.expansion.priceType;
        expansionLimitPrice = expansionProposal.metadata.expansion.limitPrice;
        const expansionPolicyIds =
          expansionProposal.metadata.expansion.policyIds || [];
        const expansionLabels =
          expansionProposal.metadata.expansion.labels || [];
        // EVM expansion uses contractAddress instead of Cardano policyIds
        const evmAssets: Array<{ contractAddress: string; label?: string }> =
          expansionProposal.metadata.expansion.evmAssets || [];

        if (evmAssets.length > 0) {
          // EVM: map contractAddress → policyId so downstream wallet-summary filtering works
          expansionWhitelist = evmAssets.map((a) => ({
            policyId: a.contractAddress,
            collectionName: a.label ?? null,
          }));
        } else if (expansionPolicyIds.length > 0) {
          if (
            expansionLabels.length > 0 &&
            expansionLabels.length === expansionPolicyIds.length
          ) {
            expansionWhitelist = expansionPolicyIds.map((policyId, index) => ({
              policyId,
              collectionName: expansionLabels[index],
            }));
          } else {
            const collectionsToFetch = expansionPolicyIds.map((policyId) => ({
              policyId,
              assetName: "",
              name: "",
              count: 0,
            }));

            const tokenVerifications =
              await this.getCollections(collectionsToFetch);
            // Transform TokenVerification entities to DTO format
            expansionWhitelist = tokenVerifications.map((tv) => ({
              policyId: tv.policy_id,
              collectionName: tv.collection_name,
            }));
          }
        } // close: else if (expansionPolicyIds.length > 0)

        // Count confirmed expansion contributions
        const expansionAssetData = await this.assetsRepository
          .createQueryBuilder("asset")
          .select("asset.policy_id", "policyId")
          .addSelect("asset.type", "assetType")
          .addSelect("COUNT(DISTINCT asset.id)", "nftCount")
          .addSelect("COALESCE(SUM(asset.quantity), 0)", "ftQuantityRaw")
          .addSelect("MAX(COALESCE(asset.decimals, 0))", "decimals")
          .innerJoin("asset.transaction", "tx")
          .where("asset.vault_id = :vaultId", { vaultId })
          .andWhere("asset.status IN (:...statuses)", {
            statuses: [
              AssetStatus.PENDING,
              AssetStatus.LOCKED,
              AssetStatus.EXTRACTED,
            ],
          })
          .andWhere("asset.origin_type = :originType", {
            originType: AssetOriginType.CONTRIBUTED,
          })
          .andWhere("tx.type = :txType", { txType: TransactionType.contribute })
          .andWhere("tx.status = :txStatus", {
            txStatus: TransactionStatus.confirmed,
          })
          .andWhere("tx.created_at >= :expansionStart", {
            expansionStart: vault.expansion_phase_start,
          })
          .groupBy("asset.policy_id, asset.type")
          .getRawMany();

        // Group by policy and sum quantities (with decimal adjustment for FTs)
        // Pre-fill expansion policies with 0 so frontend can show them even before first contribution.
        const policyMap = new Map<string, number>(
          expansionWhitelist.map((item) => [item.policyId, 0] as const),
        );

        for (const row of expansionAssetData) {
          const policyId = row.policyId;
          const nftCount = Number(row.nftCount || 0);
          const ftQuantityRaw = Number(row.ftQuantityRaw || 0);
          const decimals = Number(row.decimals || 0);

          // Convert FT raw quantity to decimal-adjusted
          const quantity =
            row.assetType === AssetType.NFT
              ? nftCount
              : decimals > 0
                ? ftQuantityRaw / Math.pow(10, decimals)
                : ftQuantityRaw;

          policyMap.set(policyId, (policyMap.get(policyId) ?? 0) + quantity);
        }

        const expansionNameByPolicy = new Map(
          expansionWhitelist.map(
            (w) => [w.policyId, w.collectionName] as const,
          ),
        );

        expansionAssetsByPolicy = Array.from(policyMap.entries()).map(
          ([policyId, quantity]) => ({
            policyId,
            quantity,
            collectionName: expansionNameByPolicy.get(policyId) ?? null,
          }),
        );

        expansionAssetsCount = Array.from(policyMap.values()).reduce(
          (sum, qty) => sum + qty,
          0,
        );
      }
    }

    // Fetch acquire expansion data if vault is in acquire_expansion phase
    if (vault.vault_status === VaultStatus.acquire_expansion) {
      const acquireExpansionProposal = await this.proposalRepository.findOne({
        where: {
          vaultId: vault.id,
          proposalType: ProposalType.ACQUIRE_EXPANSION,
          status: ProposalStatus.EXECUTED,
        },
        order: { executionDate: "DESC" },
      });

      if (acquireExpansionProposal?.metadata?.acquireExpansion) {
        const config = acquireExpansionProposal.metadata.acquireExpansion;
        acquireExpansionNoMax = config.noMax;
        acquireExpansionMaxAdaLovelace = config.maxAda;
        // EVM: `currentAdaRaised` is only kept up to date for Cardano, so sum the ETH actually raised.
        acquireExpansionCurrentAdaLovelace =
          vault.chain_type === ChainType.robinhood
            ? undefined
            : config.currentAdaRaised || 0;
        if (vault.chain_type === ChainType.robinhood) {
          acquireExpansionRaisedWei =
            await this.confirmedEthRaisedInExpansion(vault);
        }
        acquireExpansionPriceType = config.priceType;
        acquireExpansionLimitPrice = config.limitPrice;
        acquireExpansionMarketPrice = config.marketPriceSnapshot;
      }
    }

    const expansionSchedule =
      vault.chain_type === ChainType.robinhood
        ? await this.expansionScheduleView(vault.id)
        : null;

    const expansionVtCap = await this.expansionVtCapView(
      vault,
      acquireExpansionPriceType === "limit"
        ? Number(acquireExpansionLimitPrice) || 0
        : 0,
    );

    const rawStats = await this.transactionRepository
      .createQueryBuilder("transaction")
      .select([
        `COUNT(DISTINCT CASE WHEN transaction.type = :contribute THEN transaction.user_id END) AS "contributorsCount"`,
        `COUNT(DISTINCT CASE WHEN transaction.type = :acquire THEN transaction.user_id END) AS "acquirersCount"`,
      ])
      .where("transaction.vault_id = :vaultId", { vaultId })
      .andWhere("transaction.status = :status", {
        status: TransactionStatus.confirmed,
      })
      .andWhere("transaction.type IN (:...types)", {
        types: [TransactionType.contribute, TransactionType.acquire],
      })
      .andWhere("transaction.user_id IS NOT NULL")
      .setParameters({
        ownerId: vault.owner.id,
        contribute: TransactionType.contribute,
        acquire: TransactionType.acquire,
      })
      .getRawOne();

    const vaultContributorsCount = Number(rawStats?.contributorsCount || 0);
    const vaultAcquirersCount = Number(rawStats?.acquirersCount || 0);

    const latestSnapshot = await this.snapshotRepository.findOne({
      where: { vaultId },
      order: { createdAt: "DESC" },
      select: ["addressBalances", "lpBalances"],
    });

    const tokenHolders = countSnapshotRecipients(latestSnapshot);

    const [adaPrice, ethPrice] = await Promise.all([
      this.priceService.getAdaPrice(),
      this.priceService.getEthPrice(),
    ]);
    const totalAcquiredAda = Number(vault.total_acquired_value_ada ?? 0);
    const assetsPrices = {
      adaPrice,
      totalValueAda: Number(vault.total_assets_cost_ada ?? 0),
      totalValueUsd: Number(vault.total_assets_cost_usd ?? 0),
      totalValueEth: Number(vault.total_assets_cost_eth ?? 0),
      totalAcquiredAda,
      totalAcquiredUsd: totalAcquiredAda * adaPrice,
      totalAcquiredEth:
        ethPrice > 0 ? (totalAcquiredAda * adaPrice) / ethPrice : 0,
      assetsByPolicy,
    };
    const lpMinLiquidityLovelace =
      this.systemSettingsService.lpRecommendedMinLiquidity;
    const lpMinLiquidityAda = lpMinLiquidityLovelace / 1_000_000;
    const lpMinLiquidityUsd = lpMinLiquidityAda * adaPrice;

    // Calculate reserve cost threshold
    // For acquire-only vaults, use min_acquire_threshold if set, otherwise 0
    // Note: acquire-only vault success/failure uses min_acquire_threshold (if set), otherwise any acquired ADA > 0
    // For normal vaults, calculate based on asset value and reserve percentages
    let requireReservedCostAda: number;
    let requireReservedCostUsd: number;
    let requireReservedCostEth: number;
    const isRobinhoodVault = vault.chain_type === ChainType.robinhood;

    if (vault.is_acquire_only) {
      // Acquire-only vault threshold is stored in chain-native units:
      // Cardano: lovelace; Robinhood: ETH.
      // NOTE: For Robinhood, the on-chain uint256 threshold (wei) is the source
      // of truth for lifecycle decisions and is read via getCycle() in
      // evm-refund-orchestrator / evm-allocation.service. The DB value here is
      // only used for API display and Cardano lifecycle. Parse as bigint first
      // so we never silently truncate an oversized value.
      const rawThresholdBigInt = safeBigIntFromDb(vault.min_acquire_threshold);
      if (isRobinhoodVault) {
        requireReservedCostEth = Number(formatEther(rawThresholdBigInt));
        requireReservedCostUsd = requireReservedCostEth * ethPrice;
        requireReservedCostAda =
          adaPrice > 0 ? requireReservedCostUsd / adaPrice : 0;
      } else {
        const lovelace = bigIntToSafeNumber(rawThresholdBigInt);
        requireReservedCostAda = lovelace ? lovelace / 1_000_000 : 0;
        requireReservedCostUsd = requireReservedCostAda * adaPrice;
        requireReservedCostEth =
          ethPrice > 0 ? requireReservedCostUsd / ethPrice : 0;
      }
    } else {
      // Normal vault: derive reserve threshold in each currency.
      if (isRobinhoodVault) {
        requireReservedCostEth =
          assetsPrices.totalValueEth *
          (vault.acquire_reserve * 0.01) *
          (vault.tokens_for_acquires * 0.01);
        requireReservedCostUsd = requireReservedCostEth * ethPrice;
        requireReservedCostAda =
          adaPrice > 0 ? requireReservedCostUsd / adaPrice : 0;
      } else {
        requireReservedCostAda =
          assetsPrices.totalValueAda *
          (vault.acquire_reserve * 0.01) *
          (vault.tokens_for_acquires * 0.01);
        requireReservedCostUsd =
          assetsPrices.totalValueUsd *
          (vault.acquire_reserve * 0.01) *
          (vault.tokens_for_acquires * 0.01);
        requireReservedCostEth =
          ethPrice > 0 ? requireReservedCostUsd / ethPrice : 0;
      }
    }

    // Use raw units for LP calculations (on-chain transactions need decimal-adjusted amounts)
    const vtSupply = vault.ft_token_supply * 10 ** vault.ft_token_decimals || 0;
    const ASSETS_OFFERED_PERCENT = vault.tokens_for_acquires * 0.01;
    const LP_PERCENT = vault.liquidity_pool_contribution * 0.01;

    let projectedLpAdaAmount = 0;
    let projectedFdvAda = 0;
    if (LP_PERCENT > 0 && assetsPrices.totalValueAda > 0) {
      const { lpAdaAmount, fdv } =
        this.distributionCalculationService.calculateLpTokens({
          vtSupply,
          totalAcquiredAda: assetsPrices.totalAcquiredAda,
          totalContributedValueAda: assetsPrices.totalValueAda,
          assetsOfferedPercent: ASSETS_OFFERED_PERCENT,
          lpPercent: LP_PERCENT,
        });
      projectedLpAdaAmount = lpAdaAmount;
      projectedFdvAda = fdv;
    }

    // V13: contributors' VT from the latest closed cycle unlocks after the allocation delay.
    let evmV13: V13RootStatus | undefined;
    if (
      vault.chain_type === ChainType.robinhood &&
      vaultIsV13(vault) &&
      vault.contract_address
    ) {
      evmV13 = await readV13RootStatus(
        this.evmContractReader.publicClient,
        vault.contract_address,
        BigInt(vault.evm_current_cycle_id ?? 1),
      ).catch((err) => {
        this.logger.warn(
          `V13 root status for vault ${vault.id}: ${(err as Error).message}`,
        );
        return undefined;
      });
    }

    // The acquire fee the vault actually takes at close, from its fee config (cached); the system
    // setting is only the target the fee-sync job tries to set, and can differ (e.g. without the role).
    let evmAcquireFeeBps = this.systemSettingsService.evmAcquireFeeBps ?? 0;
    if (vault.chain_type === ChainType.robinhood && vault.contract_address) {
      evmAcquireFeeBps = await this.evmContractReader
        .protocolFeeBpsCached(
          vault.contract_address as `0x${string}`,
          ProtocolFeeType.Contribution,
        )
        .catch((err) => {
          this.logger.warn(
            `Acquire fee for vault ${vault.id}: ${(err as Error).message}`,
          );
          return evmAcquireFeeBps;
        });
    }

    const additionalData = {
      evmV13,
      maxBasketAssets: isRobinhoodVault ? basketAssetCapFor(vault) : null,
      maxContributeAssets: Number(vault.max_contribute_assets),
      requireReservedCostUsd,
      requireReservedCostAda,
      requireReservedCostEth,
      minAcquireThreshold:
        vault.min_acquire_threshold != null
          ? isRobinhoodVault
            ? Number(formatEther(safeBigIntFromDb(vault.min_acquire_threshold)))
            : bigIntToSafeNumber(safeBigIntFromDb(vault.min_acquire_threshold))
          : null,
      minAcquireThresholdRaw:
        vault.min_acquire_threshold != null
          ? safeBigIntFromDb(vault.min_acquire_threshold).toString(10)
          : null,
      lpMinLiquidityAda,
      lpMinLiquidityUsd,
      projectedLpAdaAmount,
      projectedLpUsdAmount: projectedLpAdaAmount * adaPrice,
      assetsCount: lockedAssetsCount,
      assetsPrices,
      fdv:
        vault.vault_status === VaultStatus.acquire
          ? Number(projectedFdvAda)
          : Number(vault.fdv),
      fdvUsd:
        (vault.vault_status === VaultStatus.acquire
          ? Number(projectedFdvAda)
          : Number(vault.fdv)) * adaPrice,
      fdvTvl:
        vault.vault_status === VaultStatus.acquire
          ? assetsPrices.totalValueAda > 0
            ? Number(projectedFdvAda / assetsPrices.totalValueAda)
            : Number(vault.fdv_tvl)
          : Number(vault.fdv_tvl),
      vtPriceUsd: vault.vt_price
        ? Number(vault.vt_price) * adaPrice
        : undefined,
      tokenHolders,
      vaultContributorsCount,
      vaultAcquirersCount,
      // Expansion data
      expansionAssetsCount,
      expansionAssetMax,
      expansionNoMax,
      expansionNoLimit,
      expansionPriceType,
      expansionLimitPrice,
      expansionAssetsByPolicy,
      expansionWhitelist,
      // Acquire expansion data
      ...this.acquireExpansionAmounts(
        vault.chain_type === ChainType.robinhood,
        acquireExpansionCurrentAdaLovelace,
        acquireExpansionMaxAdaLovelace,
        adaPrice,
        ethPrice,
        acquireExpansionRaisedWei,
      ),
      acquireExpansionNoMax,
      acquireExpansionPriceType,
      acquireExpansionLimitPrice,
      acquireExpansionMarketPrice,
      expansionSchedule,
      ...expansionVtCap,
      // Protocol fees
      // Per-asset rate: total fee = assetCount × protocolFeePerAssetLovelace
      protocolFeePerAssetLovelace:
        this.systemSettingsService.protocolFeePerAsset,
      protocolFeePerAssetAda:
        this.systemSettingsService.protocolFeePerAsset / 1_000_000,
      protocolFeePerAssetUsd:
        (this.systemSettingsService.protocolFeePerAsset / 1_000_000) * adaPrice,
      protocolAcquiresFeeLovelace:
        this.systemSettingsService.protocolAcquiresFee,
      protocolAcquiresFeeAda:
        this.systemSettingsService.protocolAcquiresFee / 1_000_000,
      protocolAcquiresFeeUsd:
        (this.systemSettingsService.protocolAcquiresFee / 1_000_000) * adaPrice,
      // EVM (Robinhood) rates, wei as decimal strings
      protocolFeePerAssetWei: this.systemSettingsService.protocolFeePerAssetEvm,
      protocolAcquiresFeeWei: this.systemSettingsService.protocolAcquiresFeeEvm,
      protocolAcquireFeeBps: evmAcquireFeeBps,
      protocolEnabled: this.systemSettingsService.protocolEnabled,
      // Max acquire amount (vault-specific override or protocol default)
      maxAcquireAmountAda:
        vault.max_acquire_amount_ada ??
        this.systemSettingsService.maxAcquireAmountAda,
    };

    let canCreateProposal = false;
    if (userId !== undefined && userId !== null) {
      canCreateProposal = await this.governanceService.canUserCreateProposal(
        vaultId,
        userId,
      );
    }
    let canCancelVault = false;
    if (userId !== undefined && userId !== null) {
      canCancelVault = await this.canCancelVaultByOwner(vaultId, userId);
    }
    const isChatVisible = await this.verifyChatAccess(userId, vaultId);

    const isSemiPrivate = vault.privacy === VaultPrivacy.semiPrivate;

    // For semi-private: empty whitelist means that phase is open to everyone
    const [contributorCount, acquirerCount] = isSemiPrivate
      ? await Promise.all([
          this.contributorWhitelistRepository.count({
            where: { vault: { id: vaultId } },
          }),
          this.acquirerWhitelistRepository.count({
            where: { vault: { id: vaultId } },
          }),
        ])
      : [1, 1]; // non-semi-private: treat as populated so whitelist check runs normally

    const semiPrivateContribOpen = isSemiPrivate && contributorCount === 0;
    const semiPrivateAcquireOpen = isSemiPrivate && acquirerCount === 0;

    let isWhitelistedContributor =
      vault.privacy === VaultPrivacy.public ||
      vault.owner.id === userId ||
      semiPrivateContribOpen;
    let isWhitelistedAcquirer =
      vault.privacy === VaultPrivacy.public ||
      vault.owner.id === userId ||
      semiPrivateAcquireOpen;

    if (
      userId &&
      vault.privacy !== VaultPrivacy.public &&
      vault.owner.id !== userId
    ) {
      const user = await this.usersRepository.findOne({
        where: { id: userId },
        select: ["address"],
      });

      if (user) {
        if (!semiPrivateContribOpen) {
          isWhitelistedContributor =
            await this.contributorWhitelistRepository.exists({
              where: {
                vault: { id: vaultId },
                wallet_address: sameAddress(user.address),
              },
            });
        }

        if (!semiPrivateAcquireOpen) {
          isWhitelistedAcquirer = await this.acquirerWhitelistRepository.exists(
            {
              where: {
                vault: { id: vaultId },
                wallet_address: sameAddress(user.address),
              },
            },
          );
        }
      }
    }

    additionalData["isWhitelistedContributor"] = isWhitelistedContributor;
    additionalData["isWhitelistedAcquirer"] = isWhitelistedAcquirer;
    additionalData["canCreateProposal"] = canCreateProposal;
    additionalData["canCancelVault"] = canCancelVault;
    additionalData["isChatVisible"] = isChatVisible;

    // Calculate if acquire window is currently active
    // Considers both acquire and expansion windows for acquire_expansion status
    const now = Date.now();
    // Action buttons close a little before the window does, so a tx sent at the last moment
    // still lands in time: 2 minutes, none for short (< 1 h, staging) windows.
    // Keep in sync with l4va-client VaultProfileView (phaseCloseBufferMs).
    const closeBuffer = (durationMs: number): number =>
      Number(durationMs) >= 3_600_000 ? 120_000 : 0;
    const isOpen = (start: Date | string, durationMs: number): boolean =>
      new Date(start).getTime() + Number(durationMs) >
      now + closeBuffer(durationMs);
    let isAcquireWindowActive = false;

    if (
      vault.vault_status === VaultStatus.acquire &&
      vault.acquire_phase_start &&
      vault.acquire_window_duration
    ) {
      isAcquireWindowActive = isOpen(
        vault.acquire_phase_start,
        vault.acquire_window_duration,
      );
    } else if (vault.vault_status === VaultStatus.acquire_expansion) {
      // For acquire_expansion: button is active if EITHER acquire OR expansion window is open
      let acquireWindowOpen = false;
      let expansionWindowOpen = false;

      if (vault.acquire_phase_start && vault.acquire_window_duration) {
        acquireWindowOpen = isOpen(
          vault.acquire_phase_start,
          vault.acquire_window_duration,
        );
      }

      if (vault.expansion_phase_start && vault.expansion_duration) {
        expansionWindowOpen = isOpen(
          vault.expansion_phase_start,
          vault.expansion_duration,
        );
      }

      isAcquireWindowActive = acquireWindowOpen || expansionWindowOpen;
    }

    additionalData["isAcquireWindowActive"] = isAcquireWindowActive;

    // Calculate if contribution/expansion window is currently active
    let isContributionWindowActive = false;

    if (
      vault.vault_status === VaultStatus.contribution &&
      vault.contribution_phase_start &&
      vault.contribution_duration
    ) {
      isContributionWindowActive = isOpen(
        vault.contribution_phase_start,
        vault.contribution_duration,
      );
    } else if (
      vault.vault_status === VaultStatus.expansion &&
      vault.expansion_phase_start &&
      vault.expansion_duration
    ) {
      isContributionWindowActive = isOpen(
        vault.expansion_phase_start,
        vault.expansion_duration,
      );
    } else if (vault.vault_status === VaultStatus.acquire_expansion) {
      // For acquire_expansion: contribution button is active if expansion window is open
      if (vault.expansion_phase_start && vault.expansion_duration) {
        isContributionWindowActive = isOpen(
          vault.expansion_phase_start,
          vault.expansion_duration,
        );
      }
    }

    additionalData["isContributionWindowActive"] = isContributionWindowActive;

    additionalData["valuationAmount"] =
      assetsPrices.totalAcquiredAda && vault.tokens_for_acquires
        ? parseFloat(
            (
              assetsPrices.totalAcquiredAda /
              (vault.tokens_for_acquires * 0.01)
            ).toFixed(2),
          )
        : 0;

    // Compute vaultStats object for frontend stats bar consumption
    const isAcquirePhase = vault.vault_status === VaultStatus.acquire;
    const hasActiveLp = vault.has_active_lp ?? false;
    // TVL: acquire-only vaults use totalAcquiredAda (no contributed assets). Index vaults spend
    // the raise on their basket, so their stored totals (on-chain holdings) are the TVL.
    const tvlFromAcquired =
      vault.is_acquire_only &&
      vault.vault_archetype !== VaultArchetype.index_weighted;
    const vaultStatsTvlAda = tvlFromAcquired
      ? assetsPrices.totalAcquiredAda
      : assetsPrices.totalValueAda;
    const vaultStatsTvlUsd = tvlFromAcquired
      ? assetsPrices.totalAcquiredUsd
      : assetsPrices.totalValueUsd;
    // FDV: for acquire-only vaults FDV = TVL (all acquired ADA is the market cap proxy), so FDV/TVL = 1
    let vaultStatsFdvAda: number | null = null;
    let vaultStatsFdvUsd: number | null = null;
    let vaultStatsFdvTvl: number | null = null;
    if (vault.is_acquire_only && isAcquirePhase) {
      vaultStatsFdvAda =
        assetsPrices.totalAcquiredAda > 0
          ? assetsPrices.totalAcquiredAda
          : null;
      vaultStatsFdvUsd =
        assetsPrices.totalAcquiredUsd > 0
          ? assetsPrices.totalAcquiredUsd
          : null;
      vaultStatsFdvTvl = assetsPrices.totalAcquiredAda > 0 ? 1 : null;
    } else if ((hasActiveLp && additionalData.fdv) || isAcquirePhase) {
      // A listed LP prices FDV from the DEX index; EVM pools are not indexed there, so they
      // (like any LP the index has no FDV for) fall through to the vault-NAV FDV below.
      vaultStatsFdvAda = additionalData.fdv ?? null;
      vaultStatsFdvUsd = additionalData.fdvUsd ?? null;
      vaultStatsFdvTvl = additionalData.fdvTvl ?? null;
    } else {
      // No DexHunter index (typical on testnet). Price/FDV come from vault NAV, not a DEX.
      const fdvFromVault = vault.fdv != null ? Number(vault.fdv) : null;
      vaultStatsFdvAda =
        fdvFromVault && fdvFromVault > 0
          ? fdvFromVault
          : (vaultStatsTvlAda ?? null);
      vaultStatsFdvUsd =
        vaultStatsFdvAda != null && adaPrice > 0
          ? vaultStatsFdvAda * adaPrice
          : (vaultStatsTvlUsd ?? null);
      vaultStatsFdvTvl =
        vaultStatsFdvAda != null && vaultStatsTvlAda > 0
          ? Number(vaultStatsFdvAda) / Number(vaultStatsTvlAda)
          : null;
    }
    const supplyNum =
      vault.ft_token_supply != null ? Number(vault.ft_token_supply) : 0;
    const navPriceAda =
      supplyNum > 0 && vaultStatsTvlAda > 0
        ? Number(vaultStatsTvlAda) / supplyNum
        : null;
    const listedPriceAda =
      vault.vt_price != null && Number(vault.vt_price) > 0
        ? Number(vault.vt_price)
        : null;
    const vtPriceAda = hasActiveLp
      ? (listedPriceAda ?? navPriceAda)
      : navPriceAda;
    additionalData["vaultStats"] = {
      tvlAda: vaultStatsTvlAda ?? null,
      tvlUsd: vaultStatsTvlUsd ?? null,
      fdvAda: vaultStatsFdvAda,
      fdvUsd: vaultStatsFdvUsd,
      fdvTvl: vaultStatsFdvTvl,
      ftGainsAda: hasActiveLp
        ? vault.gains_ada != null
          ? Number(vault.gains_ada)
          : null
        : null,
      ftGainsUsd: hasActiveLp
        ? vault.gains_usd != null
          ? Number(vault.gains_usd)
          : null
        : null,
      vtPriceAda,
      vtPriceUsd:
        vtPriceAda != null && adaPrice > 0 ? vtPriceAda * adaPrice : null,
    };

    // First transform the vault to plain object with class-transformer
    const plainVault = instanceToPlain(vault);

    // Then merge with additional data
    const result = {
      ...plainVault,
      ...additionalData,
      policyId: vault.script_hash,
    };

    return plainToInstance(VaultFullResponse, result, {
      excludeExtraneousValues: true,
    });
  }

  async verifyChatAccess(userId: string, vaultId: string): Promise<boolean> {
    try {
      const user = await this.usersRepository.findOne({
        where: { id: userId },
        select: ["id", "address"],
      });

      if (!user) {
        return false;
      }

      const result = await this.vaultsRepository
        .createQueryBuilder("vault")
        .leftJoin("vault.snapshots", "snapshot")
        .leftJoin(
          "transactions",
          "transaction",
          "transaction.vault_id = vault.id AND transaction.user_id = :userId AND transaction.status = :confirmedStatus",
        )
        .select("vault.id")
        .addSelect("vault.owner_id")
        .addSelect("snapshot.address_balances")
        .addSelect("snapshot.lp_balances")
        .addSelect("transaction.id", "has_transaction")
        .where("vault.id = :vaultId", { vaultId })
        .andWhere("vault.deleted = false")
        .orderBy("snapshot.created_at", "DESC")
        .setParameters({
          userId,
          confirmedStatus: TransactionStatus.confirmed,
        })
        .getRawOne();

      if (!result) {
        return false;
      }

      if (result.owner_id === userId) {
        return true;
      }

      if (
        snapshotHasUser(
          {
            address_balances: result.snapshot_address_balances,
            lp_balances: result.snapshot_lp_balances,
          },
          user.address,
        )
      ) {
        return true;
      }

      return !!result.has_transaction;
    } catch (error) {
      return false;
    }
  }

  /**
   * Retrieves paginated and filtered list of vaults accessible to the user, with access control and sorting.
   * @returns Paginated response of vaults
   */
  async getVaults(
    data: GetVaultsDto & {
      userId?: string;
      ownerId?: string;
    },
  ): Promise<PaginatedResponseDto<VaultShortResponse>> {
    const {
      userId,
      ownerId,
      sortBy,
      tvlCurrency,
      minTvl,
      maxTvl,
      minFdv,
      maxFdv,
      fdvCurrency,
      minFdvTvl,
      maxFdvTvl,
      minInitialVaultOffered,
      maxInitialVaultOffered,
      contributionWindow,
      acquireWindow,
      tags,
      assetWhitelist,
      myVaults,
      filter,
      reserveMet,
      isOfficialPartner,
      chainType,
      vaultArchetype,
      search,
      page = 1,
      limit = 10,
      sortOrder = SortOrder.DESC,
    } = data;

    // Create base query for all vaults, excluding hidden vaults on mainnet
    const queryBuilder = this.vaultsRepository
      .createQueryBuilder("vault")
      .leftJoinAndSelect("vault.social_links", "social_links")
      .leftJoinAndSelect("vault.vault_image", "vault_image")
      .leftJoinAndSelect("vault.ft_token_img", "ft_token_img")
      .leftJoinAndSelect("vault.tags", "tags")
      .andWhere("vault.deleted != :deleted", { deleted: true })
      .andWhere("vault.vault_status != :createdStatus", {
        createdStatus: VaultStatus.created,
      });

    if (this.isMainnet) {
      queryBuilder.andWhere("vault.id NOT IN (:...hiddenIds)", {
        hiddenIds: this.systemSettingsService.hiddenMainnetVaultIds,
      });
    }

    // If userId is provided, retrieve user information and apply personalized filters
    let userWalletAddress: string | null = null;

    if (userId) {
      const user = await this.usersRepository.findOne({
        where: { id: userId },
      });

      if (user) {
        if (myVaults) {
          queryBuilder.andWhere(userVaultMembership(userId, user.address));
        }

        userWalletAddress = user.address;
        queryBuilder.andWhere(
          new Brackets((qb) => {
            qb.where("vault.privacy = :publicPrivacy", {
              publicPrivacy: VaultPrivacy.public,
            })
              .orWhere("vault.owner_id = :userId", { userId })
              // semi-private contribution phases: visible if no contributor whitelist, or user is in it
              .orWhere(
                `(vault.privacy = :semiPrivate
                  AND vault.vault_status IN (:...contribStatuses)
                  AND (
                    NOT EXISTS (SELECT 1 FROM contributor_whitelist cw2 WHERE cw2.vault_id = vault.id)
                    OR EXISTS (SELECT 1 FROM contributor_whitelist cw3 WHERE cw3.vault_id = vault.id AND LOWER(cw3.wallet_address) = LOWER(:userWalletAddress))
                  ))`,
                {
                  semiPrivate: VaultPrivacy.semiPrivate,
                  contribStatuses: [
                    VaultStatus.published,
                    VaultStatus.contribution,
                    VaultStatus.expansion,
                  ],
                  userWalletAddress,
                },
              )
              // semi-private acquire phases: visible if no acquirer whitelist, or user is in it
              .orWhere(
                `(vault.privacy = :semiPrivate
                  AND vault.vault_status IN (:...acquireStatuses)
                  AND (
                    NOT EXISTS (SELECT 1 FROM acquirer_whitelist aw2 WHERE aw2.vault_id = vault.id)
                    OR EXISTS (SELECT 1 FROM acquirer_whitelist aw3 WHERE aw3.vault_id = vault.id AND LOWER(aw3.wallet_address) = LOWER(:userWalletAddress))
                  ))`,
                {
                  semiPrivate: VaultPrivacy.semiPrivate,
                  acquireStatuses: [
                    VaultStatus.acquire,
                    VaultStatus.acquire_expansion,
                    VaultStatus.locked,
                    VaultStatus.failed,
                    VaultStatus.burned,
                    VaultStatus.terminating,
                  ],
                  userWalletAddress,
                },
              )
              // private vaults: user must be in contributor or acquirer whitelist
              .orWhere(
                "(vault.privacy != :publicPrivacy AND vault.privacy != :semiPrivate AND EXISTS (SELECT 1 FROM contributor_whitelist cw WHERE cw.vault_id = vault.id AND LOWER(cw.wallet_address) = LOWER(:userWalletAddress)))",
                {
                  publicPrivacy: VaultPrivacy.public,
                  semiPrivate: VaultPrivacy.semiPrivate,
                  userWalletAddress,
                },
              )
              .orWhere(
                "(vault.privacy != :publicPrivacy AND vault.privacy != :semiPrivate AND EXISTS (SELECT 1 FROM acquirer_whitelist aw WHERE aw.vault_id = vault.id AND LOWER(aw.wallet_address) = LOWER(:userWalletAddress)))",
                {
                  publicPrivacy: VaultPrivacy.public,
                  semiPrivate: VaultPrivacy.semiPrivate,
                  userWalletAddress,
                },
              );
          }),
        );
      }
    } else if (ownerId) {
      // only show public vaults
      queryBuilder.andWhere("vault.owner_id = :ownerId", { ownerId });
      queryBuilder.andWhere("vault.privacy = :publicPrivacy", {
        publicPrivacy: VaultPrivacy.public,
      });
    } else {
      // unauthenticated: public + semi-private only when the relevant whitelist is empty
      queryBuilder.andWhere(
        new Brackets((qb) => {
          qb.where("vault.privacy = :publicPrivacy", {
            publicPrivacy: VaultPrivacy.public,
          })
            .orWhere(
              `(vault.privacy = :semiPrivate
                AND vault.vault_status IN (:...contribStatuses)
                AND NOT EXISTS (SELECT 1 FROM contributor_whitelist cw WHERE cw.vault_id = vault.id))`,
              {
                semiPrivate: VaultPrivacy.semiPrivate,
                contribStatuses: [
                  VaultStatus.published,
                  VaultStatus.contribution,
                  VaultStatus.expansion,
                ],
              },
            )
            .orWhere(
              `(vault.privacy = :semiPrivate
                AND vault.vault_status IN (:...acquireStatuses)
                AND NOT EXISTS (SELECT 1 FROM acquirer_whitelist aw WHERE aw.vault_id = vault.id))`,
              {
                semiPrivate: VaultPrivacy.semiPrivate,
                acquireStatuses: [
                  VaultStatus.acquire,
                  VaultStatus.acquire_expansion,
                  VaultStatus.locked,
                  VaultStatus.failed,
                  VaultStatus.burned,
                  VaultStatus.terminating,
                ],
              },
            );
        }),
      );
    }

    if (search) {
      queryBuilder.andWhere(
        new Brackets((qb) => {
          qb.where("vault.name ILIKE :search", {
            search: `%${search}%`,
          }).orWhere("vault.policy_id ILIKE :search", {
            search: `%${search}%`,
          });
        }),
      );
    }

    // Apply status filter and corresponding whitelist check
    if (filter) {
      switch (filter) {
        case VaultFilter.open:
          queryBuilder.andWhere("vault.vault_status IN (:...statuses)", {
            statuses: [
              VaultStatus.published,
              VaultStatus.contribution,
              VaultStatus.acquire,
              VaultStatus.expansion,
              VaultStatus.acquire_expansion,
            ],
          });
          break;
        case VaultFilter.contribution:
          queryBuilder.andWhere("vault.vault_status = :status", {
            status: VaultStatus.contribution,
          });
          break;
        case VaultFilter.expansion:
          queryBuilder.andWhere("vault.vault_status IN (:...statuses)", {
            statuses: [VaultStatus.expansion, VaultStatus.acquire_expansion],
          });
          break;
        case VaultFilter.acquire:
          queryBuilder.andWhere("vault.vault_status = :status", {
            status: VaultStatus.acquire,
          });
          break;
        case VaultFilter.acquiring:
          queryBuilder.andWhere("vault.vault_status IN (:...statuses)", {
            statuses: [
              VaultStatus.published,
              VaultStatus.acquire,
              VaultStatus.expansion,
              VaultStatus.acquire_expansion,
            ],
          });
          break;
        case VaultFilter.locked:
        case VaultFilter.govern:
          queryBuilder.andWhere("vault.vault_status = :status", {
            status: VaultStatus.locked,
          });
          break;
        case VaultFilter.failed:
          queryBuilder.andWhere("vault.vault_status = :status", {
            status: VaultFilter.failed,
          });
          break;
        case VaultFilter.terminated:
          queryBuilder.andWhere("vault.vault_status = :status", {
            status: VaultStatus.burned,
          });
          break;
        case VaultFilter.draft:
          if (!myVaults || !userId) {
            throw new BadRequestException(
              "Draft filter requires authentication",
            );
          }
          queryBuilder.andWhere("vault.vault_status = :status", {
            status: VaultStatus.draft,
          });
          break;
        case VaultFilter.published:
          queryBuilder.andWhere("vault.vault_status = :status", {
            status: VaultStatus.published,
          });
          break;
        case VaultFilter.all: {
          const statuses = [...VAULT_SEARCH_STATUSES];

          if (myVaults) {
            statuses.push(VaultStatus.draft);
          }

          queryBuilder.andWhere("vault.vault_status IN (:...statuses)", {
            statuses,
          });
          break;
        }
      }
    }

    if (tags && tags.length > 0) {
      const normalizedTags = tags.map((tag) => tag.toLowerCase());
      // OR logic: Returns vaults that have ANY of the specified tags
      queryBuilder.andWhere(
        `EXISTS (
          SELECT 1 
          FROM vault_tags vt 
          INNER JOIN tags t ON t.id = vt.tag_id 
          WHERE vt.vault_id = vault.id 
          AND LOWER(t.name) IN (:...tags)
        )`,
        { tags: normalizedTags },
      );
    }

    if (contributionWindow?.from) {
      queryBuilder.andWhere(
        "vault.contribution_open_window_time >= :contributionWindowFrom",
        {
          contributionWindowFrom: contributionWindow.from,
        },
      );
    }
    if (contributionWindow?.to) {
      queryBuilder.andWhere(
        "vault.contribution_open_window_time <= :contributionWindowTo",
        {
          contributionWindowTo: contributionWindow.to,
        },
      );
    }

    if (acquireWindow?.from) {
      queryBuilder.andWhere(
        "vault.acquire_open_window_time >= :acquireWindowFrom",
        {
          acquireWindowFrom: acquireWindow.from,
        },
      );
    }
    if (acquireWindow?.to) {
      queryBuilder.andWhere(
        "vault.acquire_open_window_time <= :acquireWindowTo",
        {
          acquireWindowTo: acquireWindow.to,
        },
      );
    }

    if (minTvl) {
      if (tvlCurrency === TVLCurrency.USD) {
        queryBuilder.andWhere("vault.total_assets_cost_usd >= :minTvl", {
          minTvl,
        });
      } else if (tvlCurrency === TVLCurrency.ADA) {
        queryBuilder.andWhere("vault.total_assets_cost_ada >= :minTvl", {
          minTvl,
        });
      } else if (tvlCurrency === TVLCurrency.ETH) {
        queryBuilder.andWhere("vault.total_assets_cost_eth >= :minTvl", {
          minTvl,
        });
      }
    }

    if (maxTvl) {
      if (tvlCurrency === TVLCurrency.USD) {
        queryBuilder.andWhere("vault.total_assets_cost_usd <= :maxTvl", {
          maxTvl,
        });
      } else if (tvlCurrency === TVLCurrency.ADA) {
        queryBuilder.andWhere("vault.total_assets_cost_ada <= :maxTvl", {
          maxTvl,
        });
      } else if (tvlCurrency === TVLCurrency.ETH) {
        queryBuilder.andWhere("vault.total_assets_cost_eth <= :maxTvl", {
          maxTvl,
        });
      }
    }

    if (minFdv || maxFdv) {
      let fdvDivider = 1;
      if (fdvCurrency === TVLCurrency.USD) {
        fdvDivider = await this.priceService.getAdaPrice();
      } else if (fdvCurrency === TVLCurrency.ETH) {
        // fdv is stored in ADA; convert ETH input to ADA: ethUsd / adaUsd
        const [adaPrice, ethPrice] = await Promise.all([
          this.priceService.getAdaPrice(),
          this.priceService.getEthPrice(),
        ]);
        fdvDivider = ethPrice > 0 ? adaPrice / ethPrice : 1;
      }
      const effectiveFdvDivider = fdvDivider > 0 ? fdvDivider : 1;

      if (minFdv) {
        queryBuilder.andWhere("vault.fdv >= :minFdv", {
          minFdv: minFdv / effectiveFdvDivider,
        });
      }

      if (maxFdv) {
        queryBuilder.andWhere("vault.fdv <= :maxFdv", {
          maxFdv: maxFdv / effectiveFdvDivider,
        });
      }
    }

    if (minFdvTvl) {
      queryBuilder.andWhere("vault.fdv_tvl >= :minFdvTvl", { minFdvTvl });
    }

    if (maxFdvTvl) {
      queryBuilder.andWhere("vault.fdv_tvl <= :maxFdvTvl", { maxFdvTvl });
    }

    if (maxInitialVaultOffered) {
      queryBuilder.andWhere(
        "(100 - vault.acquire_reserve) <= :maxInitialVaultOffered",
        { maxInitialVaultOffered },
      );
    }

    if (minInitialVaultOffered) {
      queryBuilder.andWhere(
        "(100 - vault.acquire_reserve) >= :minInitialVaultOffered",
        { minInitialVaultOffered },
      );
    }

    if (assetWhitelist?.length) {
      queryBuilder.andWhere(
        `EXISTS (
          SELECT 1 
          FROM assets_whitelist aw 
          WHERE aw.vault_id = vault.id 
          AND aw.policy_id IN (:...assetWhitelist)
        )`,
        { assetWhitelist },
      );
    }

    if (isOfficialPartner !== undefined) {
      queryBuilder.andWhere("vault.is_official_partner = :isOfficialPartner", {
        isOfficialPartner,
      });
    }

    if (chainType) {
      queryBuilder.andWhere("vault.chain_type = :chainType", { chainType });
    }

    if (vaultArchetype) {
      queryBuilder.andWhere("vault.vault_archetype = :vaultArchetype", {
        vaultArchetype,
      });
    }

    // Apply sorting
    if (sortBy) {
      queryBuilder.orderBy(`vault.${sortBy}`, sortOrder);
    } else {
      // Default sort by created_at DESC
      queryBuilder.orderBy("vault.created_at", SortOrder.DESC);
    }

    // Get paginated results
    const [items, total] = await queryBuilder
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    // Transform vaults to DTOs and enrich with TVL data from stored fields
    const filteredItems = items
      .map((vault) => {
        // Create plain object from entity
        const plainVault = instanceToPlain(vault);

        const { phaseStartTime, phaseEndTime } = this.calculatePhaseTime(vault);

        // Current time for timeRemaining calculation
        const now = new Date();
        const endTime = phaseEndTime ? new Date(phaseEndTime) : null;
        const timeRemaining = endTime
          ? Math.max(0, endTime.getTime() - now.getTime())
          : null;

        // Use stored TVL and acquired values from vault entity (consistent with getVaultById)
        const assetsPrices = {
          totalValueAda: Number(vault.total_assets_cost_ada ?? 0),
          totalValueUsd: Number(vault.total_assets_cost_usd ?? 0),
          totalValueEth: Number(vault.total_assets_cost_eth ?? 0),
          totalAcquiredAda: Number(vault.total_acquired_value_ada ?? 0),
        };

        // Apply reserveMet filter if needed
        if (reserveMet !== undefined) {
          const totalAcquiredAda = assetsPrices.totalAcquiredAda;
          const requireReservedCostAda = vault.require_reserved_cost_ada;
          const reserveMetCalculated =
            totalAcquiredAda >= requireReservedCostAda;

          if (reserveMet && !reserveMetCalculated) return null;
          if (!reserveMet && reserveMetCalculated) return null;
        }

        // Merge calculated values with plain object
        const enrichedVault = {
          ...plainVault,
          totalValueUsd: assetsPrices.totalValueUsd,
          totalValueAda: assetsPrices.totalValueAda,
          totalValueEth: assetsPrices.totalValueEth,
          invested: vault.total_acquired_value_ada,
          phaseStartTime: phaseStartTime ? phaseStartTime.toISOString() : null,
          phaseEndTime: phaseEndTime ? phaseEndTime.toISOString() : null,
          timeRemaining,
        };

        // Transform to DTO with class-transformer
        return plainToInstance(VaultShortResponse, enrichedVault, {
          excludeExtraneousValues: true,
        });
      })
      .filter((vault) => vault !== null);

    return {
      items: filteredItems,
      total: filteredItems.length,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Attempts to burn (liquidate) a vault, creating a burn transaction if the vault is empty and owned by the user.
   * @param vaultId - Vault ID
   * @param userId - User ID
   * @returns Burn transaction result
   */
  async buildBurnTransaction(
    vaultId: string,
    userId: string,
  ): Promise<{
    txId: string;
    presignedTx: string;
  }> {
    const vault = await this.vaultsRepository.findOne({
      where: {
        id: vaultId,
        owner: {
          id: userId,
        },
      },
      select: [
        "id",
        "asset_vault_name",
        "owner",
        "script_hash",
        "publication_hash",
      ],
      relations: ["assets", "owner"],
    });

    if (!vault) {
      throw new Error("Vault is not found or you are not owner of this vault!");
    }
    if (
      vault.assets.some(
        (asset) =>
          asset.origin_type !== AssetOriginType.FEE &&
          asset.status !== AssetStatus.RELEASED,
      )
    ) {
      throw new Error(
        "The vault cant be burned it need to extract and refound assets ",
      );
    }

    return await this.vaultContractService.createBurnTx({
      vaultId,
      vaultOwnerAddress: vault.owner.address,
      assetVaultName: vault.asset_vault_name,
      publicationHash: vault.publication_hash,
    });
  }

  /**
   * Publishes a burn transaction for a vault, marking it as deleted and saving the liquidation hash.
   * @param vaultId - Vault ID
   * @param userId - User ID
   * @param publishDto - PublishVaultDto containing transaction data
   */
  async publishBurnTransaction(
    vaultId: string,
    userId: string,
    publishDto: PublishVaultDto,
  ): Promise<{
    txHash: string;
  }> {
    this.logger.log(
      `Attempting to publish burn transaction for vault ${vaultId} by user ${userId}`,
    );

    try {
      const vault = await this.vaultsRepository.findOne({
        where: {
          id: vaultId,
          owner: { id: userId },
        },
        select: ["id", "script_hash", "vault_status", "deleted"],
      });

      if (!vault) {
        throw new UnauthorizedException(
          "Vault is not found or you are not the owner of this vault",
        );
      }
      await this.transactionsService.assertSubmittableTransaction(
        publishDto.txId,
        {
          vaultId: vault.id,
          type: TransactionType.burn,
        },
      );

      const { txHash } = await this.blockchainService.submitTransaction({
        transaction: publishDto.transaction,
        signatures: publishDto.signatures,
      });

      vault.deleted = true;
      vault.liquidation_hash = txHash;
      vault.vault_status = VaultStatus.burned;
      vault.deactivated_at = new Date();

      await this.vaultsRepository.update({ id: vault.id }, { ...vault });
      await this.transactionsService.updateTransactionHash(
        publishDto.txId,
        txHash,
      );

      this.logger.log(`Vault ${vaultId} successfully marked as burned`);

      return { txHash };
    } catch (error) {
      this.logger.error(
        `Error publishing burn transaction for vault ${vaultId}:`,
        error,
      );
      throw error;
    }
  }

  async incrementViewCount(vaultId: string): Promise<IncrementViewCountRes> {
    const result = await this.vaultsRepository.increment(
      { id: vaultId },
      "count_view",
      1,
    );

    if (result.affected === 0) {
      throw new NotFoundException("Vault not found");
    }

    return { success: true };
  }

  async getAssetsWhitelist(
    query: GetAssetsWhitelistDto & { userId?: string },
  ): Promise<PaginatedResponseDto<{ name: string; policyId: string }>> {
    const {
      myVaults = false,
      userId,
      page = 1,
      limit = 10,
      search,
      chainType,
    } = query;
    const statuses = [...VAULT_SEARCH_STATUSES];
    const includeDrafts = Boolean(myVaults && userId);
    const safePage = page > 0 ? page : 1;
    const safeLimit = limit > 0 ? limit : 10;
    const offset = (safePage - 1) * safeLimit;

    if (includeDrafts) {
      statuses.push(VaultStatus.draft);
    }

    const baseQuery = this.assetsWhitelistRepository
      .createQueryBuilder("assets_whitelist")
      .innerJoin("assets_whitelist.vault", "vault")
      .select("assets_whitelist.policy_id", "policyId")
      .addSelect("MIN(NULLIF(assets_whitelist.collection_name, ''))", "name")
      .where("vault.vault_status IN (:...statuses)", { statuses })
      .andWhere("vault.deleted != :deleted", { deleted: true });

    if (chainType) {
      baseQuery.andWhere("vault.chain_type = :chainType", { chainType });
    }

    if (includeDrafts) {
      baseQuery.andWhere("vault.owner_id = :userId", { userId });
    } else {
      baseQuery.andWhere("vault.privacy = :publicPrivacy", {
        publicPrivacy: VaultPrivacy.public,
      });
    }

    if (search?.trim()) {
      baseQuery.andWhere(
        new Brackets((qb) => {
          qb.where("assets_whitelist.policy_id ILIKE :search", {
            search: `%${search.trim()}%`,
          }).orWhere("assets_whitelist.collection_name ILIKE :search", {
            search: `%${search.trim()}%`,
          });
        }),
      );
    }

    const totalRaw = await baseQuery
      .clone()
      .select("COUNT(DISTINCT assets_whitelist.policy_id)", "total")
      .getRawOne<{ total: string }>();

    const total = Number(totalRaw?.total || 0);

    const rows = await baseQuery
      .groupBy("assets_whitelist.policy_id")
      .orderBy("MIN(NULLIF(assets_whitelist.collection_name, ''))", "ASC")
      .offset(offset)
      .limit(safeLimit)
      .getRawMany<{ policyId: string; name: string | null }>();

    return {
      items: rows.map((item) => ({
        name: item.name || item.policyId,
        policyId: item.policyId,
      })),
      total,
      page: safePage,
      limit: safeLimit,
      totalPages: Math.ceil(total / safeLimit),
    };
  }

  /**
   * Calculates when the current phase ends for a vault
   * @param vault - Vault entity
   * @returns Date when the current phase ends
   */
  private calculatePhaseTime(vault: Vault): {
    phaseStartTime: Date | null;
    phaseEndTime: Date | null;
  } {
    try {
      let phaseStartTime: Date | null = null;
      let phaseEndTime: Date | null = null;

      switch (vault.vault_status) {
        case VaultStatus.published:
          // For published vaults, start time is when it was published
          phaseStartTime = vault.created_at;

          // End time is when contribution phase starts
          if (
            vault.contribution_open_window_type ===
            ContributionWindowType.uponVaultLaunch
          ) {
            phaseEndTime = new Date(
              phaseStartTime.getTime() + Number(vault.contribution_duration),
            );
          } else if (vault.contribution_open_window_time) {
            phaseEndTime = new Date(
              Number(vault.contribution_open_window_time),
            );
          }
          break;

        case VaultStatus.contribution:
          // Start time is either actual contribution_phase_start or fallback to planned time
          phaseStartTime = vault.contribution_phase_start
            ? vault.contribution_phase_start
            : vault.contribution_open_window_time
              ? new Date(Number(vault.contribution_open_window_time))
              : null;

          // End time is start time + duration
          if (phaseStartTime) {
            phaseEndTime = new Date(
              phaseStartTime.getTime() + Number(vault.contribution_duration),
            );
          }
          break;

        case VaultStatus.acquire:
          // Start time is either actual acquire_phase_start or fallback to planned time
          phaseStartTime = vault.acquire_phase_start
            ? vault.acquire_phase_start
            : vault.acquire_open_window_time
              ? new Date(Number(vault.acquire_open_window_time))
              : null;

          // End time is start time + duration
          if (phaseStartTime) {
            phaseEndTime = new Date(
              phaseStartTime.getTime() + Number(vault.acquire_window_duration),
            );
          }
          break;

        case VaultStatus.locked:
          // Start time is when the vault was locked
          phaseStartTime = vault.locked_at ?? null;
          // No end time for locked vaults
          phaseEndTime = null;
          break;

        default:
          phaseStartTime = null;
          phaseEndTime = null;
      }

      return { phaseStartTime, phaseEndTime };
    } catch (error) {
      this.logger.error(
        `Error calculating phase times for vault ${vault.id}:`,
        error,
      );
      return { phaseStartTime: null, phaseEndTime: null };
    }
  }

  async getVaultActivityById(
    vault_id: string,
    page: number = 1,
    limit: number = 10,
    sortOrder: SortOrder = SortOrder.DESC,
    filter: VaultActivityFilter = VaultActivityFilter.ALL,
    isExport: boolean = false,
  ): Promise<PaginatedResponseDto<VaultActivityItem>> {
    const vault = await this.vaultsRepository.findOne({
      where: { id: vault_id },
      select: [
        "id",
        "contribution_phase_start",
        "acquire_phase_start",
        "locked_at",
        "vault_status",
        "created_at",
        "vault_archetype",
        "chain_type",
        "ft_token_supply",
        "ft_token_decimals",
        "vault_token_ticker",
        "tokens_for_acquires",
        "liquidity_pool_contribution",
        "total_assets_cost_ada",
        "total_acquired_value_ada",
        "fdv",
        "evm_close_cycle_tx_hash",
        "failure_reason",
        "failure_details",
        "deactivated_at",
        "updated_at",
        "termination_metadata",
      ],
    });

    if (!vault) {
      throw new NotFoundException("Vault not found");
    }

    const allActivities: VaultActivityItem[] = [];
    let transactionEvents: TransactionActivityEvent[] = [];
    let rebalanceEvents: IndexRebalanceActivityEvent[] = [];

    // Where expansion windows end: Cardano metadata updates, EVM cycle closes / cancels.
    const boundaryTxs = await this.transactionRepository.find({
      where: {
        vault_id,
        type: In([
          TransactionType.updateVault,
          TransactionType.evmCloseCycle,
          TransactionType.evmCancelCycle,
        ]),
        status: In([TransactionStatus.submitted, TransactionStatus.confirmed]),
      },
      select: ["id", "type", "created_at", "metadata", "tx_hash"],
      order: { created_at: "ASC" },
    });
    // EVM rewrites locked_at on every cycle close; the vault first locked at its first close.
    const firstClose = boundaryTxs.find(
      (tx) => tx.type === TransactionType.evmCloseCycle,
    );
    const lockedAt =
      firstClose &&
      (!vault.locked_at || firstClose.created_at < vault.locked_at)
        ? firstClose.created_at
        : vault.locked_at;

    const shouldFetchTransactions = filter !== VaultActivityFilter.REBALANCE;
    const shouldFetchRebalances =
      vault.vault_archetype === VaultArchetype.index_weighted &&
      (filter === VaultActivityFilter.ALL ||
        filter === VaultActivityFilter.REBALANCE);
    const shouldFetchProposals =
      filter === VaultActivityFilter.ALL ||
      filter === VaultActivityFilter.GOVERNANCE;

    if (shouldFetchTransactions) {
      const transactionTypes: TransactionType[] = [];

      if (filter === VaultActivityFilter.ALL) {
        transactionTypes.push(
          TransactionType.createVault,
          TransactionType.contribute,
          TransactionType.acquire,
          // Vault-side trades (governance swaps) belong in the vault's history too.
          TransactionType.evmSwap,
          // Failed-vault path: cycle cancel + refunds of contributions / acquires.
          TransactionType.cancel,
          TransactionType.evmCancelCycle,
          TransactionType.evmRefund,
          ...EVM_TERMINATION_TX_TYPES,
        );
      } else if (filter === VaultActivityFilter.CONTRIBUTE) {
        transactionTypes.push(TransactionType.contribute);
      } else if (filter === VaultActivityFilter.ACQUIRE) {
        transactionTypes.push(TransactionType.acquire);
      } else if (filter === VaultActivityFilter.GOVERNANCE) {
        // Only to nest under the proposals that executed them.
        transactionTypes.push(
          TransactionType.evmSwap,
          ...EVM_TERMINATION_TX_TYPES,
        );
      }

      if (transactionTypes.length > 0) {
        const transactions = await this.transactionRepository
          .createQueryBuilder("t")
          .leftJoinAndSelect("t.user", "user")
          .leftJoinAndSelect("t.assets", "assets")
          .where("t.vault_id = :vault_id", { vault_id })
          .andWhere("t.type IN (:...types)", { types: transactionTypes })
          .andWhere("t.status = :status", {
            status: TransactionStatus.confirmed,
          })
          .getMany();

        transactionEvents = transactions.map((tx) => ({
          ...tx,
          assets: tx.assets?.map((asset) => ({
            ...asset,
            quantity: asset.normalizedQuantity,
          })) as Asset[],
          activityType: ActivityType.TRANSACTION,
        }));
      }
    }

    if (filter === VaultActivityFilter.ALL) {
      if (vault.contribution_phase_start) {
        const contributionPhaseEvent: PhaseTransitionEvent = {
          id: `${vault.id}_contribution_phase`,
          activityType: ActivityType.PHASE_TRANSITION,
          vaultId: vault.id,
          phase: VaultStatus.contribution,
          created_at: vault.contribution_phase_start,
        };
        allActivities.push(contributionPhaseEvent);
      }

      if (vault.acquire_phase_start) {
        const acquirePhaseEvent: PhaseTransitionEvent = {
          id: `${vault.id}_acquire_phase`,
          activityType: ActivityType.PHASE_TRANSITION,
          vaultId: vault.id,
          phase: VaultStatus.acquire,
          created_at: vault.acquire_phase_start,
        };
        allActivities.push(acquirePhaseEvent);
      }

      if (lockedAt) {
        const lockedPhaseEvent: PhaseTransitionEvent = {
          id: `${vault.id}_locked_phase`,
          activityType: ActivityType.PHASE_TRANSITION,
          vaultId: vault.id,
          phase: VaultStatus.locked,
          created_at: lockedAt,
          summary: await this.getLockSummary(vault),
        };
        allActivities.push(lockedPhaseEvent);
      }

      const expansion = await this.getExpansionActivity(
        vault,
        boundaryTxs,
        transactionEvents,
      );
      allActivities.push(...expansion.events);
      // Cancel + refund txs of a cancelled window are shown inside its card.
      transactionEvents = transactionEvents.filter(
        (tx) => !expansion.nestedTxIds.has(tx.id),
      );

      if (vault.vault_status === VaultStatus.failed) {
        // Cancel + refund txs are shown inside the failed event, not as separate items.
        const refundTypes: string[] = [
          TransactionType.cancel,
          TransactionType.evmCancelCycle,
          TransactionType.evmRefund,
        ];
        const failureActions = transactionEvents
          .filter((tx) => refundTypes.includes(tx.type))
          .sort(
            (a, b) =>
              new Date(a.created_at).getTime() -
              new Date(b.created_at).getTime(),
          );
        transactionEvents = transactionEvents.filter(
          (tx) => !refundTypes.includes(tx.type),
        );

        const failedPhaseEvent: PhaseTransitionEvent = {
          id: `${vault.id}_failed_phase`,
          activityType: ActivityType.PHASE_TRANSITION,
          vaultId: vault.id,
          phase: VaultStatus.failed,
          created_at: vault.deactivated_at ?? vault.updated_at,
          failure: {
            reason: vault.failure_reason ?? null,
            message: vault.failure_details?.message ?? null,
            details: vault.failure_details ?? null,
            hasDeposits: transactionEvents.some(
              (tx) =>
                tx.type === TransactionType.contribute ||
                tx.type === TransactionType.acquire,
            ),
          },
          actions: failureActions,
        };
        allActivities.push(failedPhaseEvent);
      }
    }

    if (shouldFetchRebalances) {
      rebalanceEvents = await this.getIndexRebalancesActivity(vault_id);
      // A basket buy / rebalance lists its own swaps; don't repeat each one as a separate item.
      const legHashes = new Set(
        rebalanceEvents.flatMap((run) =>
          run.legs.map((leg) => leg.txHash?.toLowerCase()).filter(Boolean),
        ),
      );
      transactionEvents = transactionEvents.filter(
        (tx) =>
          tx.type !== TransactionType.evmSwap ||
          !legHashes.has(tx.tx_hash?.toLowerCase()),
      );
    }

    if (shouldFetchProposals) {
      const allProposalEvents = await this.getProposalsActivity(
        vault_id,
        transactionEvents,
        rebalanceEvents,
      );
      // Termination proposals are shown as one termination card with the whole wind-down.
      const terminationProposals = allProposalEvents.filter(
        (p) => p.proposalType === ProposalType.TERMINATION,
      );
      const proposalEvents = allProposalEvents.filter(
        (p) => p.proposalType !== ProposalType.TERMINATION,
      );
      if (terminationProposals.length > 0) {
        allActivities.push(
          ...(await this.getTerminationActivity(
            vault,
            terminationProposals,
            transactionEvents,
          )),
        );
      }
      const terminationTxTypes: string[] = EVM_TERMINATION_TX_TYPES;
      transactionEvents = transactionEvents.filter(
        (tx) => !terminationTxTypes.includes(tx.type),
      );
      // Actions a proposal executed are shown inside it, not as separate items.
      const nested = new Set(
        proposalEvents.flatMap((p) => p.actions.map((a) => a.id)),
      );
      transactionEvents = transactionEvents.filter((tx) => !nested.has(tx.id));
      rebalanceEvents = rebalanceEvents.filter((run) => !nested.has(run.id));
      allActivities.push(...proposalEvents);
    }

    if (filter !== VaultActivityFilter.GOVERNANCE) {
      allActivities.push(...transactionEvents);
    }
    allActivities.push(...rebalanceEvents);

    allActivities.sort((a, b) => {
      const dateA = new Date(a.created_at).getTime();
      const dateB = new Date(b.created_at).getTime();
      return sortOrder === SortOrder.DESC ? dateB - dateA : dateA - dateB;
    });

    const total = allActivities.length;
    const startIndex = (page - 1) * limit;
    const endIndex = startIndex + limit;
    const paginatedItems = isExport
      ? allActivities
      : allActivities.slice(startIndex, endIndex);

    return {
      items: paginatedItems,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Started / closed cards for each executed expansion. A cancelled window
   * (EVM cycle cancelled) carries its cancel + refund txs and the reason; a
   * closed one carries who received vault tokens for it.
   */
  private async getExpansionActivity(
    vault: Pick<
      Vault,
      | "id"
      | "chain_type"
      | "failure_details"
      | "ft_token_decimals"
      | "vault_token_ticker"
    >,
    boundaryTxs: BoundaryTx[],
    transactions: TransactionActivityEvent[],
  ): Promise<{ events: PhaseTransitionEvent[]; nestedTxIds: Set<string> }> {
    const nestedTxIds = new Set<string>();
    const proposals = await this.proposalRepository.find({
      where: {
        vaultId: vault.id,
        proposalType: In([
          ProposalType.EXPANSION,
          ProposalType.ACQUIRE_EXPANSION,
        ]),
        status: ProposalStatus.EXECUTED,
      },
      select: ["id", "proposalType", "executionDate", "metadata"],
    });
    if (proposals.length === 0) return { events: [], nestedTxIds };

    const windows = getExpansionWindows(proposals, boundaryTxs);
    if (vault.chain_type !== ChainType.cardano)
      await this.resolveExpansionCycles(vault.id, windows);
    const distributions = await this.getExpansionDistributions(
      vault,
      windows.filter((w) => w.closedAt && !w.cancelled),
    );
    const refundTypes: string[] = [
      TransactionType.evmCancelCycle,
      TransactionType.evmRefund,
      TransactionType.cancel,
    ];

    const events: PhaseTransitionEvent[] = [];
    for (const w of windows) {
      const phase =
        w.proposalType === ProposalType.ACQUIRE_EXPANSION
          ? VaultStatus.acquire_expansion
          : VaultStatus.expansion;
      events.push({
        id: `${vault.id}_expansion_${w.proposalId}_started`,
        activityType: ActivityType.PHASE_TRANSITION,
        vaultId: vault.id,
        phase,
        created_at: w.startedAt,
        expansion: {
          proposalId: w.proposalId,
          number: w.number,
          stage: "started",
        },
      });
      if (!w.closedAt) continue;

      let actions: TransactionActivityEvent[] | undefined;
      let reasonMessage: string | null = null;
      if (w.cancelled) {
        const from = w.closedAt.getTime();
        const to = w.nextStartedAt?.getTime() ?? Infinity;
        actions = transactions
          .filter((tx) => refundTypes.includes(tx.type))
          .filter((tx) => {
            const t = new Date(tx.created_at).getTime();
            return t >= from && t < to;
          })
          .sort(
            (a, b) =>
              new Date(a.created_at).getTime() -
              new Date(b.created_at).getTime(),
          );
        actions.forEach((tx) => nestedTxIds.add(tx.id));
        // Older cancels kept no message on the tx; the vault keeps the latest cancel's details.
        const details = vault.failure_details;
        reasonMessage =
          w.closeTx?.metadata?.message ??
          (details?.cycleId && details.cycleId === w.cycleId
            ? (details.message ?? null)
            : null);
      }

      events.push({
        id: `${vault.id}_expansion_${w.proposalId}_closed`,
        activityType: ActivityType.PHASE_TRANSITION,
        vaultId: vault.id,
        phase,
        created_at: w.closedAt,
        actions,
        expansion: {
          proposalId: w.proposalId,
          number: w.number,
          stage: "closed",
          outcome: w.cancelled ? "cancelled" : "completed",
          reason: w.reason,
          reasonMessage,
          distribution: w.cancelled
            ? null
            : (distributions.get(w.proposalId) ?? null),
        },
      });
    }
    return { events, nestedTxIds };
  }

  /**
   * EVM cycle each window ran as: a closed window from the snapshot its close
   * tx committed, a cancelled one from the contributions made during it.
   * Cycle ids can't be counted from openCycle txs: not every open left a row.
   */
  private async resolveExpansionCycles(
    vaultId: string,
    windows: ExpansionWindow[],
  ): Promise<void> {
    const manager = this.claimRepository.manager;
    const closeHashes = windows.map((w) => w.closeTx?.tx_hash).filter(Boolean);
    const [snapshots, contributions] = await Promise.all([
      closeHashes.length
        ? manager.find(EvmValuationSnapshot, {
            where: { vault_id: vaultId, submit_tx_hash: In(closeHashes) },
            select: ["id", "cycle_id", "submit_tx_hash"],
          })
        : ([] as EvmValuationSnapshot[]),
      manager.find(EvmContribution, {
        where: { vault_id: vaultId },
        select: ["id", "cycle_id", "created_at"],
      }),
    ]);
    const cycleByHash = new Map(
      snapshots.map((s) => [
        s.submit_tx_hash?.toLowerCase(),
        String(s.cycle_id),
      ]),
    );

    for (const w of windows) {
      const fromSnapshot = w.closeTx?.tx_hash
        ? cycleByHash.get(w.closeTx.tx_hash.toLowerCase())
        : undefined;
      const end = (w.closedAt ?? w.nextStartedAt)?.getTime() ?? Infinity;
      const contribution = contributions.find((c) => {
        const t = new Date(c.created_at).getTime();
        return t >= w.startedAt.getTime() && t < end;
      });
      w.cycleId =
        fromSnapshot ?? (contribution ? String(contribution.cycle_id) : null);
    }
  }

  /**
   * Vault tokens issued per closed window, keyed by proposal id. EVM: the
   * cycle's allocation leaves. Cardano: the expansion / acquirer claims the
   * proposal created.
   */
  private async getExpansionDistributions(
    vault: Pick<
      Vault,
      "id" | "chain_type" | "ft_token_decimals" | "vault_token_ticker"
    >,
    windows: ExpansionWindow[],
  ): Promise<Map<string, ExpansionDistribution>> {
    const result = new Map<string, ExpansionDistribution>();
    if (windows.length === 0) return result;
    const recipientsByProposal = new Map<string, ExpansionRecipient[]>();

    if (vault.chain_type !== ChainType.cardano) {
      const byCycle = new Map(
        windows.filter((w) => w.cycleId).map((w) => [w.cycleId, w.proposalId]),
      );
      if (byCycle.size === 0) return result;
      const leaves = await this.claimRepository.manager.find(EvmAllocation, {
        where: { vault_id: vault.id, cycle_id: In([...byCycle.keys()]) },
        select: [
          "id",
          "cycle_id",
          "contributor",
          "vt_amount",
          "claimed_at",
          "claim_tx_hash",
        ],
      });
      for (const leaf of leaves) {
        const proposalId = byCycle.get(String(leaf.cycle_id));
        if (!proposalId) continue;
        const list = recipientsByProposal.get(proposalId) ?? [];
        list.push({
          address: leaf.contributor,
          vtAmount: leaf.vt_amount,
          received: Boolean(leaf.claimed_at),
          txHash: leaf.claim_tx_hash ?? null,
        });
        recipientsByProposal.set(proposalId, list);
      }
    } else {
      const claims = await this.claimRepository.find({
        where: {
          proposal_id: In(windows.map((w) => w.proposalId)),
          type: In([ClaimType.EXPANSION, ClaimType.ACQUIRER]),
        },
        relations: { user: true, distribution_transaction: true },
        select: {
          id: true,
          proposal_id: true,
          amount: true,
          status: true,
          user: { id: true, address: true },
          distribution_transaction: { id: true, tx_hash: true },
        },
      });
      for (const claim of claims) {
        const list = recipientsByProposal.get(claim.proposal_id) ?? [];
        list.push({
          address: claim.user?.address ?? null,
          vtAmount: claim.amount,
          received: claim.status === ClaimStatus.CLAIMED,
          txHash: claim.distribution_transaction?.tx_hash ?? null,
        });
        recipientsByProposal.set(claim.proposal_id, list);
      }
    }

    for (const [proposalId, recipients] of recipientsByProposal) {
      const sorted = recipients.sort((a, b) =>
        BigInt(b.vtAmount) > BigInt(a.vtAmount) ? 1 : -1,
      );
      result.set(proposalId, {
        vtTicker: vault.vault_token_ticker ?? null,
        vtDecimals: vault.ft_token_decimals ?? 0,
        totalVt: recipients
          .reduce((sum, r) => sum + BigInt(r.vtAmount), 0n)
          .toString(),
        recipientsCount: recipients.length,
        receivedCount: recipients.filter((r) => r.received).length,
        recipients: sorted.slice(0, EXPANSION_RECIPIENTS_LIMIT),
      });
    }
    return result;
  }

  /**
   * One card per termination proposal. Only the proposal named in
   * `termination_metadata` carries on-chain steps; older ones (rejected) show
   * just their vote. Steps come from admin tx rows (EVM) or the Cardano
   * termination status machine plus the hashes it stored.
   */
  private async getTerminationActivity(
    vault: Vault,
    proposals: ProposalActivityEvent[],
    transactions: TransactionActivityEvent[],
  ): Promise<TerminationActivityEvent[]> {
    const meta = vault.termination_metadata;
    const isEvm = vault.chain_type !== ChainType.cardano;

    // One query for all termination proposals' dates (the activity events don't carry them).
    const rows = await this.proposalRepository.find({
      where: { id: In(proposals.map((p) => p.proposalId)) },
      select: ["id", "title", "status", "startDate", "endDate", "createdAt"],
    });
    const byId = new Map(rows.map((row) => [row.id, row]));

    return Promise.all(
      proposals.map(async (proposal) => {
        const p = byId.get(proposal.proposalId);
        const isActive = meta?.proposalId === proposal.proposalId;
        const voting = [
          ProposalStatus.UPCOMING,
          ProposalStatus.ACTIVE,
        ].includes(p.status);
        const rejected = p.status === ProposalStatus.REJECTED;

        const steps: TerminationStep[] = [
          { key: "proposal_created", status: "done", at: p.createdAt },
        ];
        if (voting) {
          steps.push({ key: "voting_ends", status: "current", at: p.endDate });
        } else if (rejected) {
          steps.push({
            key: "voting_rejected",
            status: "failed",
            at: p.endDate,
          });
        } else {
          steps.push({
            key: "voting_ended",
            status: "done",
            at: p.endDate,
            note: "Passed",
          });
        }

        let status: TerminationActivityStatus = voting
          ? TerminationActivityStatus.VOTING
          : rejected
            ? TerminationActivityStatus.REJECTED
            : TerminationActivityStatus.IN_PROGRESS;
        let redemption: TerminationActivityEvent["redemption"] = null;

        if (!voting && !rejected) {
          const chainSteps = isEvm
            ? this.getEvmTerminationSteps(vault, transactions)
            : await this.getCardanoTerminationSteps(vault, isActive);
          steps.push(...chainSteps.steps);
          redemption = isActive ? chainSteps.redemption : null;

          if (vault.vault_status === VaultStatus.burned) {
            status = TerminationActivityStatus.COMPLETED;
          } else if (isActive && meta?.error) {
            status = TerminationActivityStatus.FAILED;
          }
        }

        const latest = steps
          .filter((step) => step.at && step.status !== "upcoming")
          .reduce((max, step) => Math.max(max, new Date(step.at).getTime()), 0);

        return {
          id: `${vault.id}_termination_${p.id}`,
          activityType: ActivityType.TERMINATION,
          vaultId: vault.id,
          chain: isEvm ? "evm" : "cardano",
          status,
          proposal: {
            id: p.id,
            title: p.title,
            status: p.status,
            startDate: p.startDate,
            endDate: p.endDate,
          },
          redemption,
          steps,
          error: isActive ? (meta?.error ?? null) : null,
          created_at: latest ? new Date(latest) : p.createdAt,
        } satisfies TerminationActivityEvent;
      }),
    );
  }

  private getEvmTerminationSteps(
    vault: Vault,
    transactions: TransactionActivityEvent[],
  ): {
    steps: TerminationStep[];
    redemption: TerminationActivityEvent["redemption"];
  } {
    const evm = vault.termination_metadata?.evm;
    const txs = transactions
      .filter((tx) => (EVM_TERMINATION_TX_TYPES as string[]).includes(tx.type))
      .sort(
        (a, b) =>
          new Date(a.created_at).getTime() - new Date(b.created_at).getTime(),
      );
    const has = (type: TransactionType): boolean =>
      txs.some((tx) => tx.type === type);
    const keyByType: Record<string, string> = {
      [TransactionType.evmBeginTerminationPreparing]: "preparing",
      [TransactionType.evmBeginTermination]: "rates_committed",
      [TransactionType.evmRedeemFor]: "redemption_sent",
      [TransactionType.evmDeferTerminationAsset]: "asset_deferred",
      [TransactionType.evmResumeTerminationAsset]: "asset_resumed",
      [TransactionType.evmFinalizeTermination]: "finalized",
      [TransactionType.evmSweepTerminationRemainder]: "remainder_swept",
    };

    const deadline = evm?.terminationDeadline
      ? new Date(Number(evm.terminationDeadline) * 1000)
      : null;
    const steps: TerminationStep[] = txs.map((tx) => ({
      key: keyByType[tx.type],
      status: "done",
      at: tx.created_at,
      txHash: tx.tx_hash ?? null,
      note:
        tx.type === TransactionType.evmBeginTermination && evm?.assets?.length
          ? `${evm.assets.length} ${evm.assets.length === 1 ? "asset" : "assets"} redeemable per VT`
          : null,
    }));

    // Steps not reached yet, in protocol order.
    if (
      !has(TransactionType.evmBeginTerminationPreparing) &&
      !has(TransactionType.evmBeginTermination)
    ) {
      steps.push({ key: "preparing", status: "current" });
    }
    if (!has(TransactionType.evmBeginTermination))
      steps.push({ key: "rates_committed", status: "upcoming" });
    if (deadline) {
      steps.push({
        key: "deadline",
        status: deadline.getTime() <= Date.now() ? "done" : "upcoming",
        at: deadline,
      });
    }
    if (!has(TransactionType.evmFinalizeTermination))
      steps.push({ key: "finalized", status: "upcoming" });
    if (!has(TransactionType.evmSweepTerminationRemainder)) {
      steps.push({ key: "remainder_swept", status: "upcoming" });
    }
    steps.sort((a, b) => {
      // Keep undated (upcoming) steps last, in insertion order.
      if (!a.at || !b.at) return a.at ? -1 : b.at ? 1 : 0;
      return new Date(a.at).getTime() - new Date(b.at).getTime();
    });

    const pushes = txs.filter(
      (tx) => tx.type === TransactionType.evmRedeemFor,
    ).length;
    return {
      steps,
      redemption: has(TransactionType.evmBeginTermination)
        ? { deadline, claimed: pushes, total: null }
        : null,
    };
  }

  private async getCardanoTerminationSteps(
    vault: Vault,
    isActive: boolean,
  ): Promise<{
    steps: TerminationStep[];
    redemption: TerminationActivityEvent["redemption"];
  }> {
    const meta = vault.termination_metadata;
    if (!isActive || !meta) return { steps: [], redemption: null };

    const flow: { key: string; status: TerminationStatus; hash?: string }[] = [
      {
        key: "nfts_burned",
        status: TerminationStatus.NFT_BURNED,
        hash: meta.nftBurnTxHash,
      },
      {
        key: "lp_removal_sent",
        status: TerminationStatus.LP_REMOVAL_PENDING,
        hash: meta.lpRemovalTxHash,
      },
      {
        key: "lp_returned",
        status: TerminationStatus.LP_RETURN_RECEIVED,
        hash: meta.lpReturnTxHash,
      },
      {
        key: "vt_burned",
        status: TerminationStatus.VT_BURNED,
        hash: meta.vtBurnTxHash,
      },
      {
        key: "ada_to_treasury",
        status: TerminationStatus.ADA_IN_TREASURY,
        hash: meta.adaTransferTxHash,
      },
      { key: "claims_created", status: TerminationStatus.CLAIMS_CREATED },
      { key: "claims_processing", status: TerminationStatus.CLAIMS_COMPLETE },
      {
        key: "vault_burned",
        status: TerminationStatus.VAULT_BURNED,
        hash: meta.vaultBurnTxHash,
      },
    ];
    const order = Object.values(TerminationStatus);
    const reached = order.indexOf(meta.status as TerminationStatus);

    const hashes = flow.map((f) => f.hash).filter(Boolean);
    const txs = hashes.length
      ? await this.transactionRepository.find({
          where: { tx_hash: In(hashes) },
          select: ["tx_hash", "updated_at", "created_at"],
        })
      : [];
    const timeByHash = new Map(
      txs.map((tx) => [tx.tx_hash, tx.updated_at ?? tx.created_at]),
    );

    let currentMarked = false;
    const steps: TerminationStep[] = flow.map((f) => {
      // A step is done once the machine reached its status or stored its hash.
      const done = order.indexOf(f.status) <= reached || !!f.hash;
      let status: TerminationStep["status"] = done ? "done" : "upcoming";
      if (!done && !currentMarked) {
        status = meta.error ? "failed" : "current";
        currentMarked = true;
      }
      return {
        key: f.key,
        status,
        txHash: f.hash ?? null,
        at:
          (f.hash && timeByHash.get(f.hash)) ||
          (f.key === "claims_created" && meta.claimsCreatedAt
            ? new Date(meta.claimsCreatedAt)
            : null),
      };
    });

    const claims = await this.claimRepository.find({
      where: { vault_id: vault.id, type: ClaimType.TERMINATION },
      select: ["id", "status"],
    });
    const claimed = claims.filter(
      (c) => c.status === ClaimStatus.CLAIMED,
    ).length;
    const processing = steps.find((step) => step.key === "claims_processing");
    if (processing && claims.length)
      processing.note = `${claimed} / ${claims.length} claimed`;

    return {
      steps,
      redemption: claims.length ? { claimed, total: claims.length } : null,
    };
  }

  /**
   * Basket trades of an index-weighted vault — initial buy and governance
   * re-weights — one event per run with its swap legs. Runs that never
   * planned a leg are noise and skipped.
   */
  private async getIndexRebalancesActivity(
    vault_id: string,
  ): Promise<IndexRebalanceActivityEvent[]> {
    const runs = await this.indexRebalanceRepository.find({
      where: { vault_id },
      order: { created_at: "DESC" },
    });

    const native: IndexRebalanceActivityAsset = {
      address: "0x0000000000000000000000000000000000000000",
      symbol: "ETH",
      decimals: 18,
    };

    // A run that traded nothing is still shown when something blocked it (e.g. the vault is too
    // small for the minimum trade), so holders can see why the basket was not bought.
    const blockedSkips = (run: EvmIndexRebalance) =>
      (run.skipped_legs ?? []).filter(
        (item) => item.reason !== "within_tolerance",
      );

    return runs
      .filter((run) => run.legs?.length > 0 || blockedSkips(run).length > 0)
      .map((run) => {
        // Assets sold during a re-weight may have left the current basket; the
        // run's own frozen targets plus native cover every leg it planned.
        const known = new Map<string, IndexRebalanceActivityAsset>(
          (run.targets ?? []).map((t) => [
            t.assetAddress.toLowerCase(),
            {
              address: t.assetAddress,
              symbol: t.symbol,
              decimals: t.decimals,
              image: t.image ?? null,
            },
          ]),
        );
        const resolve = (address: string): IndexRebalanceActivityAsset => {
          if (BigInt(address || 0) === 0n) return native;
          return (
            known.get(address.toLowerCase()) ?? {
              address,
              symbol: `${address.slice(0, 6)}…`,
              decimals: 18,
            }
          );
        };

        return {
          id: run.id,
          activityType: ActivityType.INDEX_REBALANCE as const,
          vaultId: run.vault_id,
          trigger: run.trigger,
          status: run.status,
          proposalId: run.proposal_id ?? null,
          navNative: run.nav_native ?? null,
          legs: run.legs.map((leg) => ({
            index: leg.index,
            side: leg.side,
            status: leg.status,
            assetIn: resolve(leg.assetIn),
            assetOut: resolve(leg.assetOut),
            amountIn: leg.amountIn,
            amountOut: leg.grossOut ?? leg.quotedOut ?? null,
            fee: leg.fee ?? null,
            txHash: leg.txHash ?? null,
            error: leg.error ?? null,
          })),
          skipped: blockedSkips(run),
          lastError: run.last_error ?? null,
          completedAt: run.completed_at ?? null,
          created_at: run.completed_at ?? run.created_at,
        };
      });
  }

  /**
   * Acquire-expansion raised / max in every display unit. Both are stored on the lovelace scale:
   * Cardano in lovelace; EVM raised = wei × 1e6 and max = ETH × 1e6 (the proposal form's scale).
   * On EVM the ETH values are the real amounts, so USD uses the ETH price and ADA is derived.
   */
  /** The vault's recurring expansion for the vault page: the running one, else the last one. */
  private async expansionScheduleView(
    vaultId: string,
  ): Promise<VaultFullResponse["expansionSchedule"]> {
    const schedule = await this.proposalRepository.manager
      .getRepository(VaultExpansionSchedule)
      .findOne({
        where: { vaultId },
        order: { createdAt: "DESC" },
      });
    if (!schedule) return null;
    const proposal = await this.proposalRepository.findOne({
      where: { id: schedule.proposalId },
    });
    const cfg = proposal?.metadata?.acquireExpansion;
    const due =
      !!schedule.nextRunAt && schedule.nextRunAt.getTime() <= Date.now();
    return {
      status: schedule.status,
      intervalHours: schedule.intervalHours,
      maxRounds: schedule.maxRounds,
      roundsOpened: schedule.roundsOpened,
      nextRunAt: schedule.nextRunAt ? schedule.nextRunAt.toISOString() : null,
      roundDurationMs: cfg?.duration ?? null,
      // The form stores the ETH maximum × 1e6 (the lovelace scale), so × 1e12 gives wei.
      roundMaxWei:
        cfg && !cfg.noMax && cfg.maxAda
          ? (BigInt(Math.round(Number(cfg.maxAda))) * 10n ** 12n).toString()
          : null,
      // Internal errors stay in the DB and logs; the page only learns that the round is waiting.
      waitingReason:
        due && schedule.status === ExpansionScheduleStatus.active
          ? "The next round opens as soon as the previous one has closed and the vault is ready."
          : null,
    };
  }

  /**
   * ETH raised by the current Robinhood acquire expansion: confirmed acquires only (pending,
   * failed or abandoned ones are not "raised"), created since the expansion opened.
   */
  private async confirmedEthRaisedInExpansion(vault: Vault): Promise<bigint> {
    if (!vault.expansion_phase_start) return 0n;
    const txs = await this.transactionRepository.find({
      where: {
        vault_id: vault.id,
        type: TransactionType.acquire,
        is_expansion: true,
        status: TransactionStatus.confirmed,
        created_at: MoreThanOrEqual(vault.expansion_phase_start),
      },
      select: ["id", "metadata"],
    });
    let total = 0n;
    for (const tx of txs) {
      const assets: any[] = Array.isArray(tx.metadata?.assets)
        ? tx.metadata.assets
        : [];
      for (const a of assets) {
        const isEth =
          String(a?.type || "").toLowerCase() === "eth" ||
          String(a?.policyId || "").toLowerCase() ===
            "0x0000000000000000000000000000000000000000";
        if (!isEth) continue;
        const raw = String(a.quantity ?? "0").trim(); // wei
        if (/^\d+$/.test(raw)) total += BigInt(raw);
        else if (Number.isFinite(Number(raw)) && Number(raw) > 0)
          total += BigInt(Math.floor(Number(raw)));
      }
    }
    return total;
  }

  /**
   * V13 limits how many VT one expansion can mint (`maxExpansionBps` of supply + owed VT). The
   * acquire form and the proposal form show it, so users see this limit before the API refuses ETH.
   * - Locked / expansion vaults: the cap a new expansion would get (for the proposal form).
   * - Acquire expansion: the open cycle's cap, the VT already taken (ETH on-chain plus ETH held by
   *   contributions in progress) and, at a fixed price, the ETH that still fits. Same numbers as
   *   the contribution check in EvmVaultContributionService.
   * Empty when the vault is not V13 or a read fails: the server-side check still applies.
   */
  private async expansionVtCapView(
    vault: Vault,
    fixedVtPerEth: number,
  ): Promise<{
    evmMaxExpansionBps?: number;
    evmExpansionVtCapNow?: number;
    acquireExpansionVtCap?: number;
    acquireExpansionVtLeft?: number;
    acquireExpansionVtCapEthLeft?: number;
  }> {
    if (
      vault.chain_type !== ChainType.robinhood ||
      !vault.contract_address ||
      !vaultIsV13(vault)
    )
      return {};
    const client = this.evmContractReader.publicClient;
    const address = vault.contract_address as Address;
    const vtDecimals = Number(vault.ft_token_decimals ?? 18);
    const toVt = (raw: bigint) => Number(formatUnits(raw, vtDecimals));
    try {
      if (
        vault.vault_status === VaultStatus.locked ||
        vault.vault_status === VaultStatus.expansion
      ) {
        const { capVt, maxExpansionBps } = await readV13ExpansionVtCapNow(
          client,
          address,
        );
        return {
          evmMaxExpansionBps: maxExpansionBps,
          evmExpansionVtCapNow: toVt(capVt),
        };
      }
      if (vault.vault_status !== VaultStatus.acquire_expansion) return {};

      const cycleId = await this.evmContractReader.currentCycleId(address);
      const [cycle, rawV13, reservedWei, { maxExpansionBps }] =
        await Promise.all([
          this.evmContractReader.getCycle(address, cycleId),
          client.readContract({
            address,
            abi: VAULT_V13_ABI,
            functionName: "cycleV13",
            args: [cycleId],
          }),
          sumOutstandingAcquireSignatures(this.transactionRepository, vault.id),
          readV13ExpansionVtCapNow(client, address),
        ]);
      const view = toV13CycleView(rawV13 as readonly unknown[]);
      const cap = acquireExpansionCapacity({
        vtCap: view.vtCap,
        fixedVtTotal: view.fixedVtTotal,
        usedWei: cycle.nativeCollected + reservedWei,
        vtPerEth: fixedVtPerEth,
        vtDecimals,
      });
      return {
        evmMaxExpansionBps: maxExpansionBps,
        acquireExpansionVtCap: toVt(cap.roomVt),
        // Market / NAV prices are set at close, so the VT taken and the ETH left are not known yet.
        ...(fixedVtPerEth > 0
          ? {
              acquireExpansionVtLeft: toVt(cap.leftVt),
              acquireExpansionVtCapEthLeft: Number(formatEther(cap.leftWei)),
            }
          : {}),
      };
    } catch (error) {
      this.logger.warn(
        `Expansion VT cap read failed for vault ${vault.id}: ${(error as Error).message}`,
      );
      return {};
    }
  }

  private acquireExpansionAmounts(
    isEvm: boolean,
    currentScaled: number | undefined,
    maxScaled: number | undefined,
    adaPrice: number,
    ethPrice: number,
    raisedWei?: bigint,
  ): {
    acquireExpansionCurrentAdaLovelace?: number;
    acquireExpansionCurrentAda?: number;
    acquireExpansionCurrentUsd?: number;
    acquireExpansionCurrentEth?: number;
    acquireExpansionMaxAdaLovelace?: number;
    acquireExpansionMaxAda?: number;
    acquireExpansionMaxUsd?: number;
    acquireExpansionMaxEth?: number;
  } {
    if (!isEvm) {
      return {
        acquireExpansionCurrentAdaLovelace: currentScaled,
        acquireExpansionCurrentAda: currentScaled
          ? currentScaled / 1_000_000
          : undefined,
        acquireExpansionCurrentUsd: currentScaled
          ? (currentScaled / 1_000_000) * adaPrice
          : undefined,
        acquireExpansionMaxAdaLovelace: maxScaled,
        acquireExpansionMaxAda: maxScaled ? maxScaled / 1_000_000 : undefined,
        acquireExpansionMaxUsd: maxScaled
          ? (maxScaled / 1_000_000) * adaPrice
          : undefined,
      };
    }
    const currentEth =
      raisedWei !== undefined ? Number(formatEther(raisedWei)) : undefined;
    const maxEth = maxScaled ? maxScaled / 1_000_000 : undefined;
    const toAda = (eth: number | undefined) =>
      eth !== undefined && adaPrice > 0
        ? (eth * ethPrice) / adaPrice
        : undefined;
    return {
      acquireExpansionCurrentAdaLovelace: currentScaled,
      acquireExpansionCurrentEth: currentEth,
      acquireExpansionCurrentUsd:
        currentEth !== undefined ? currentEth * ethPrice : undefined,
      acquireExpansionCurrentAda: toAda(currentEth),
      // Raw scaled max kept for callers that compare against the stored proposal value.
      acquireExpansionMaxAdaLovelace: maxScaled,
      acquireExpansionMaxEth: maxEth,
      acquireExpansionMaxUsd:
        maxEth !== undefined ? maxEth * ethPrice : undefined,
      acquireExpansionMaxAda: toAda(maxEth),
    };
  }

  /** Lock outcome for the activity feed; null when it cannot be derived (yet). */
  private async getLockSummary(vault: Vault): Promise<VaultLockSummary | null> {
    try {
      const isEvm = vault.chain_type === ChainType.robinhood;
      const vtDecimals = Number(vault.ft_token_decimals ?? 0);
      const vtSupply =
        BigInt(Math.round(Number(vault.ft_token_supply ?? 0))) *
        10n ** BigInt(vtDecimals);

      const participants = await this.transactionRepository
        .createQueryBuilder("t")
        .select("t.type", "type")
        .addSelect("COUNT(DISTINCT t.user_id)", "count")
        .where("t.vault_id = :id", { id: vault.id })
        .andWhere("t.type IN (:...types)", {
          types: [TransactionType.contribute, TransactionType.acquire],
        })
        .andWhere("t.status = :status", { status: TransactionStatus.confirmed })
        .groupBy("t.type")
        .getRawMany<{ type: TransactionType; count: string }>();
      const countOf = (type: TransactionType): number =>
        Number(participants.find((p) => p.type === type)?.count ?? 0);

      const base = {
        vtTicker: vault.vault_token_ticker ?? null,
        vtDecimals,
        vtSupply: vtSupply.toString(),
        acquirersPercent: Number(vault.tokens_for_acquires ?? 0),
        lpPercent: Number(vault.liquidity_pool_contribution ?? 0),
        contributorsCount: countOf(TransactionType.contribute),
        acquirersCount: countOf(TransactionType.acquire),
      };

      if (isEvm) {
        const snapshot = await this.evmSnapshotRepository.findOne({
          where: { vault_id: vault.id, status: EvmSnapshotStatus.confirmed },
          order: { created_at: "ASC" },
        });
        if (!snapshot) return null;
        const lp = snapshot.lp_carveout as Partial<EvmLpCarveoutRecord>;
        const lpVt = BigInt(lp.lpVtAmount ?? 0);
        // Mirrors computeEvmAllocationRows: the acquirer pool is a share of the supply left after the LP.
        const acquirersVt =
          ((vtSupply - lpVt) *
            BigInt(Math.round(base.acquirersPercent * 100))) /
          10_000n;
        const contributorsVt =
          BigInt(snapshot.total_vt_allocation) - acquirersVt;
        return {
          ...base,
          nativeSymbol: "ETH",
          nativeDecimals: 18,
          assetsValue: snapshot.total_asset_value_native,
          totalRaised: snapshot.total_native_raised,
          fdv: snapshot.fdv_native ?? null,
          // Per-wallet floors can leave the allocation total a few units under the pools.
          contributorsVt: (contributorsVt > 0n
            ? contributorsVt
            : 0n
          ).toString(),
          acquirersVt: acquirersVt.toString(),
          lpVt: lpVt.toString(),
          contributorsNative: snapshot.total_native_allocation,
          lpNative: String(lp.lpNativeAmount ?? "0"),
          txHash: vault.evm_close_cycle_tx_hash ?? null,
        };
      }

      const totals = await this.claimRepository
        .createQueryBuilder("c")
        .select("c.type", "type")
        .addSelect("COALESCE(SUM(c.amount), 0)::text", "vt")
        .addSelect("COALESCE(SUM(c.lovelace_amount), 0)::text", "native")
        .where("c.vault_id = :id", { id: vault.id })
        .andWhere("c.type IN (:...types)", {
          types: [ClaimType.CONTRIBUTOR, ClaimType.ACQUIRER, ClaimType.LP],
        })
        .groupBy("c.type")
        .getRawMany<{ type: ClaimType; vt: string; native: string }>();
      if (totals.length === 0) return null;
      const total = (type: ClaimType, field: "vt" | "native"): string =>
        BigInt(
          totals.find((t) => t.type === type)?.[field]?.split(".")[0] ?? "0",
        ).toString();
      const toLovelace = (ada: unknown): string =>
        BigInt(Math.round(Number(ada ?? 0) * 1_000_000)).toString();

      return {
        ...base,
        nativeSymbol: "ADA",
        nativeDecimals: 6,
        assetsValue: toLovelace(vault.total_assets_cost_ada),
        totalRaised: toLovelace(vault.total_acquired_value_ada),
        fdv: vault.fdv ? toLovelace(vault.fdv) : null,
        contributorsVt: total(ClaimType.CONTRIBUTOR, "vt"),
        acquirersVt: total(ClaimType.ACQUIRER, "vt"),
        lpVt: total(ClaimType.LP, "vt"),
        contributorsNative: total(ClaimType.CONTRIBUTOR, "native"),
        lpNative: total(ClaimType.LP, "native"),
        txHash: null,
      };
    } catch (error) {
      this.logger.warn(
        `Lock summary for vault ${vault.id} unavailable: ${(error as Error).message}`,
      );
      return null;
    }
  }

  /**
   * One item per proposal: the lifecycle stages it reached plus the swaps and
   * rebalance runs it executed, picked out of `transactions` / `rebalances`.
   */
  private async getProposalsActivity(
    vault_id: string,
    transactions: TransactionActivityEvent[],
    rebalances: IndexRebalanceActivityEvent[],
  ): Promise<ProposalActivityEvent[]> {
    // Exclude UNPAID proposals from activity feed (they're awaiting payment)
    const proposals = await this.proposalRepository.find({
      where: {
        vaultId: vault_id,
        status: Not(ProposalStatus.UNPAID),
      },
      order: { createdAt: "DESC" },
    });

    const actionsByProposal = new Map<
      string,
      ProposalActivityEvent["actions"]
    >();
    const addAction = (
      proposalId: string,
      action: ProposalActivityEvent["actions"][number],
    ): void => {
      actionsByProposal.set(proposalId, [
        ...(actionsByProposal.get(proposalId) ?? []),
        action,
      ]);
    };

    const swaps = transactions.filter(
      (tx) => tx.type === TransactionType.evmSwap,
    );
    if (swaps.length > 0) {
      // Swaps recorded before `metadata.proposalId` existed are matched by their
      // operationId, which is derived from (vault, proposal, action index).
      const proposalByOperationId = new Map<string, string>();
      for (const proposal of proposals) {
        (proposal.metadata?.marketplaceActions ?? []).forEach((_, i) =>
          proposalByOperationId.set(
            buildOperationId(vault_id, proposal.id, i).toLowerCase(),
            proposal.id,
          ),
        );
      }
      for (const tx of swaps) {
        const proposalId =
          tx.metadata?.proposalId ??
          proposalByOperationId.get(
            String(tx.metadata?.operationId ?? "").toLowerCase(),
          );
        if (proposalId) addAction(proposalId, tx);
      }
    }
    for (const run of rebalances) {
      if (run.proposalId) addAction(run.proposalId, run);
    }

    const events: ProposalActivityEvent[] = [];
    const now = new Date();

    for (const proposal of proposals) {
      const lifecycle: ProposalActivityEvent["lifecycle"] = [
        {
          stage: ProposalLifecycleStage.CREATED,
          at: new Date(proposal.createdAt),
        },
      ];
      const startDate = new Date(proposal.startDate);
      const endDate = new Date(proposal.endDate);
      if (startDate < now)
        lifecycle.push({
          stage: ProposalLifecycleStage.STARTED,
          at: startDate,
        });
      if (endDate < now)
        lifecycle.push({ stage: ProposalLifecycleStage.ENDED, at: endDate });

      const actions = (actionsByProposal.get(proposal.id) ?? []).sort(
        (a, b) =>
          new Date(a.created_at).getTime() - new Date(b.created_at).getTime(),
      );
      const latest = Math.max(
        ...lifecycle.map((e) => e.at.getTime()),
        ...actions.map((a) => new Date(a.created_at).getTime()),
      );

      events.push({
        id: proposal.id,
        activityType: ActivityType.PROPOSAL,
        proposalId: proposal.id,
        proposalType: proposal.proposalType,
        title: proposal.title,
        description: proposal.description,
        status: proposal.status,
        stage: lifecycle[lifecycle.length - 1].stage,
        lifecycle,
        // Lets the feed show the upcoming "Voting ends" step while voting is open.
        endDate: proposal.endDate ? endDate : null,
        actions,
        creatorId: proposal.creatorId,
        created_at: new Date(latest),
        executionError: proposal.metadata?.executionError?.message,
        distribution: proposal.metadata?.evmDistribution
          ? {
              asset: proposal.metadata.evmDistribution.asset,
              netPot: proposal.metadata.evmDistribution.netPot,
              openTxHash: proposal.metadata.evmDistribution.txHash ?? null,
              payouts: proposal.metadata.evmDistribution.payouts ?? [],
            }
          : undefined,
      });
    }

    return events;
  }

  /**
   * Fetches collection names and verification status for given policies.
   * One row per policy_id in DB: if a record exists for the policy, it is returned without calling external APIs.
   * @param collections - Array of policy objects to look up
   * @returns Array of TokenVerification records (saved or unsaved) with verification data
   */
  async getCollections(
    collections: CollectionItemDto[],
  ): Promise<TokenVerification[]> {
    return await Promise.all(
      collections.map((collection) =>
        this.getCollectionInfoByCollectionItem(collection),
      ),
    );
  }

  private async getCollectionInfoByCollectionItem(
    collection: CollectionItemDto,
  ): Promise<TokenVerification> {
    const { policyId, assetName } = collection;

    // Always check database first for manually registered tokens (including LP tokens)
    const existing = await this.tokenVerificationRepository.findOne({
      where: { policy_id: policyId },
      order: { updated_at: "DESC" },
    });
    if (existing) {
      return existing;
    }

    // For testnet, return default verification if not found in DB
    if (!this.isMainnet) {
      return Object.assign(new TokenVerification(), {
        policy_id: policyId,
        token_id: null,
        collection_name: null,
        is_verified: true,
        platform: VerificationPlatform.MANUAL,
        is_lp_token: false,
        lp_pool_onchain_id: null,
      });
    }

    const tokenId = `${policyId}${assetName}`;

    const dexHunterData =
      await this.dexHunterService.fetchTokenVerification(tokenId);
    if (dexHunterData !== null) {
      return await this.tokenVerificationRepository.save(
        Object.assign(new TokenVerification(), {
          policy_id: policyId,
          token_id: tokenId,
          collection_name: dexHunterData.collectionName,
          is_verified: dexHunterData.isVerified,
          platform: VerificationPlatform.DEXHUNTER,
        }),
      );
    }

    try {
      const adaAnvilData = await this.fetchCollectionInfoFromApi(policyId);
      if (!adaAnvilData.hasResults) {
        return await this.tokenVerificationRepository.save(
          Object.assign(new TokenVerification(), {
            policy_id: policyId,
            token_id: null,
            collection_name: null,
            is_verified: false,
            platform: null,
          }),
        );
      }
      return await this.tokenVerificationRepository.save(
        Object.assign(new TokenVerification(), {
          policy_id: policyId,
          token_id: null,
          collection_name: adaAnvilData.collectionName,
          is_verified: adaAnvilData.isVerified,
          platform: VerificationPlatform.WAYUP,
        }),
      );
    } catch (error: any) {
      this.logger.warn(
        `Failed to fetch collection info for policyId ${policyId}: ${error.message}`,
      );

      return Object.assign(new TokenVerification(), {
        policy_id: policyId,
        token_id: null,
        collection_name: null,
        is_verified: false,
        platform: null,
      });
    }
  }

  private async fetchCollectionInfoFromApi(
    policyId: string,
  ): Promise<{
    collectionName: string | null;
    isVerified: boolean;
    hasResults: boolean;
  }> {
    const response = await this.wayUpPricingService.getCollectionAssets({
      policyId,
    });

    const firstAsset = response.results?.[0];
    const hasResults =
      Array.isArray(response.results) && response.results.length > 0;
    const collectionName =
      firstAsset?.collection?.name ||
      firstAsset?.attributes?.["Ticker"] ||
      null;
    const isVerified: boolean = firstAsset?.collection?.verified || false;

    return { collectionName, isVerified, hasResults };
  }

  /**
   * Cancels a vault owned by the user after eligibility checks in `checkVaultToCancel`.
   * If confirmed contribution/acquisition flows exist, marks vault as failed/canceled,
   * updates on-chain metadata, and creates cancellation claims.
   * Otherwise, marks pending create-vault transactions as failed and soft-deletes the vault.
   */
  async cancelVaultByOwner(
    vaultId: string,
    ownerId: string,
  ): Promise<{ success: boolean }> {
    const vault = await this.checkVaultToCancel(vaultId, ownerId);

    const [contribCount, acquireCount] = await Promise.all([
      this.transactionRepository.count({
        where: {
          vault_id: vault.id,
          type: TransactionType.contribute,
          status: TransactionStatus.confirmed,
        },
      }),
      this.transactionRepository.count({
        where: {
          vault_id: vault.id,
          type: TransactionType.acquire,
          status: TransactionStatus.confirmed,
        },
      }),
    ]);

    const hasRefundableFlows = contribCount > 0 || acquireCount > 0;

    if (vault.chain_type === ChainType.robinhood) {
      return this.cancelEvmVaultByOwner(vault, hasRefundableFlows);
    }

    if (hasRefundableFlows) {
      const response = await this.vaultContractService.updateVaultMetadataTx({
        vault,
        vaultStatus: SmartContractVaultStatus.CANCELLED,
      });

      await this.claimsService.createCancellationClaims(
        vault,
        "manual_owner_cancel",
      );

      vault.vault_status = VaultStatus.failed;
      vault.vault_sc_status = SmartContractVaultStatus.CANCELLED;
      vault.last_update_tx_hash = response.txHash;
      vault.failure_reason = VaultFailureReason.MANUAL_CANCELLATION;
      vault.failure_details = { message: "Cancelled by owner" };
      vault.deactivated_at = new Date();
      await this.vaultsRepository.save(vault);

      return { success: true };
    }

    vault.deleted = true;
    vault.deactivated_at = new Date();
    await this.vaultsRepository.save(vault);

    return { success: true };
  }

  /**
   * EVM (Robinhood) owner cancel.
   *
   * The DB can lag behind the chain (webhook/receipt not processed yet), so the
   * "delete vs refund" decision is made from on-chain state, not from DB rows:
   *   1. Freeze the vault: admin `cancelCurrentCycle()` while the cycle is Active.
   *      After this no new contribution can land.
   *   2. Materialize any contributions the DB hasn't seen yet (backfill from logs),
   *      so EvmRefundOrchestrator can refund them.
   *   3. Soft-delete only when the chain confirms zero contributions; otherwise mark
   *      the vault failed and let the refund cron return the assets.
   */
  private async cancelEvmVaultByOwner(
    vault: Vault,
    hasRefundableFlows: boolean,
  ): Promise<{ success: boolean }> {
    if (!vault.contract_address) {
      if (hasRefundableFlows) {
        throw new BadRequestException(
          "Vault contract is not synced yet. Please try again later.",
        );
      }
      return this.softDeleteCancelledVault(vault);
    }

    const vaultAddress = vault.contract_address as Address;
    let cancelTxHash: string | undefined = vault.evm_cancel_cycle_tx_hash;

    // The DB can lag behind the chain: pull in on-chain acquires before the irreversible cancel,
    // so a non-owner acquire the API has not seen yet still blocks it.
    if (
      !cancelTxHash &&
      isRobinhoodAcquireOnlyCancel(
        vault,
        this.systemSettingsService.evmVaultCancelEnabled,
      )
    ) {
      try {
        await this.evmContributionBackfillService.backfillVault(vault.id);
      } catch (err) {
        this.logger.error(
          `Owner cancel: pre-cancel sync failed for vault ${vault.id}: ${(err as Error).message}`,
        );
        throw new BadRequestException(
          "Failed to verify vault contributions on-chain. Please try again later.",
        );
      }
      if (await this.hasForeignEvmFunds(vault)) {
        throw new BadRequestException(
          "Vault cannot be cancelled because other users have already acquired",
        );
      }
    }

    const onChainStatus = cancelTxHash
      ? null
      : await this.readEvmVaultStatus(vaultAddress);

    // In the acquire phase the cycle must still be open on-chain; a closing/locked cycle cannot be cancelled.
    if (
      !cancelTxHash &&
      isRobinhoodAcquireOnlyCancel(
        vault,
        this.systemSettingsService.evmVaultCancelEnabled,
      ) &&
      onChainStatus !== EvmVaultOnchainStatus.Active
    ) {
      throw new BadRequestException(
        "The acquire window is already closing; the vault can no longer be cancelled",
      );
    }

    if (!cancelTxHash && onChainStatus === EvmVaultOnchainStatus.Active) {
      try {
        const { txHash } = await this.evmCycleCloseService.cancelCurrentCycle(
          vault.id,
          "Cancelled by owner",
          "Cancelled by the vault owner",
        );
        cancelTxHash = txHash;
        vault.evm_cancel_cycle_tx_hash = txHash;
      } catch (err) {
        this.logger.error(
          `Owner cancel: cancelCurrentCycle failed for vault ${vault.id}: ${(err as Error).message}`,
        );
        throw new BadRequestException(
          "Failed to cancel vault on-chain. Please try again later.",
        );
      }
    }

    let onChainContributions: bigint;
    try {
      await this.evmContributionBackfillService.backfillVault(vault.id);
      onChainContributions =
        await this.evmContractReader.totalContributions(vaultAddress);
    } catch (err) {
      // Cycle may already be cancelled here; the vault stays listed and the owner can retry.
      this.logger.error(
        `Owner cancel: contribution sync failed for vault ${vault.id}: ${(err as Error).message}`,
      );
      throw new BadRequestException(
        "Failed to verify vault contributions on-chain. Please try again later.",
      );
    }

    if (onChainContributions === 0n && !hasRefundableFlows) {
      if (cancelTxHash) {
        // Cancelled on-chain: leave no live phase status behind, or phase crons keep picking the vault up.
        vault.vault_status = VaultStatus.failed;
        vault.vault_sc_status = SmartContractVaultStatus.CANCELLED;
        vault.last_update_tx_hash = cancelTxHash;
        vault.failure_reason = VaultFailureReason.MANUAL_CANCELLATION;
        vault.failure_details = {
          message: "Cancelled by owner",
          chainType: ChainType.robinhood,
        };
      }
      return this.softDeleteCancelledVault(vault);
    }

    const inDb = await this.evmContributionsRepository.count({
      where: { vault_id: vault.id },
    });
    if (BigInt(inDb) < onChainContributions) {
      // Contributors can still self-refund on-chain since the cycle is Cancelled.
      this.logger.warn(
        `Owner cancel: vault ${vault.id} has ${onChainContributions} on-chain contributions but only ${inDb} in DB`,
      );
    }

    vault.vault_status = VaultStatus.failed;
    vault.vault_sc_status = SmartContractVaultStatus.CANCELLED;
    vault.last_update_tx_hash = cancelTxHash;
    vault.failure_reason = VaultFailureReason.MANUAL_CANCELLATION;
    vault.failure_details = {
      message: "Cancelled by owner",
      chainType: ChainType.robinhood,
    };
    vault.deactivated_at = new Date();
    await this.vaultsRepository.save(vault);

    return { success: true };
  }

  /** True when anyone but the owner has put funds into this EVM vault (recorded, or still in flight). */
  private async hasForeignEvmFunds(vault: Vault): Promise<boolean> {
    const ownerAddress = vault.owner?.address?.toLowerCase();
    const foreignOnChain = await this.evmContributionsRepository
      .createQueryBuilder("c")
      .where("c.vault_id = :vaultId", { vaultId: vault.id })
      .andWhere(ownerAddress ? "LOWER(c.contributor) <> :owner" : "1=1", {
        owner: ownerAddress,
      })
      .getExists();
    if (foreignOnChain) return true;

    return this.transactionRepository.exists({
      where: {
        vault_id: vault.id,
        type: In([TransactionType.contribute, TransactionType.acquire]),
        status: In([
          TransactionStatus.pending,
          TransactionStatus.submitted,
          TransactionStatus.confirmed,
        ]),
        user_id: Not(vault.owner.id),
      },
    });
  }

  private async readEvmVaultStatus(
    vaultAddress: Address,
  ): Promise<EvmVaultOnchainStatus> {
    try {
      return Number(
        await this.evmContractReader.publicClient.readContract({
          address: vaultAddress,
          abi: VAULT_ABI,
          functionName: "status",
        }),
      ) as EvmVaultOnchainStatus;
    } catch (err) {
      this.logger.error(
        `Owner cancel: status read failed for ${vaultAddress}: ${(err as Error).message}`,
      );
      throw new BadRequestException(
        "Failed to read vault state on-chain. Please try again later.",
      );
    }
  }

  private async softDeleteCancelledVault(
    vault: Vault,
  ): Promise<{ success: boolean }> {
    vault.deleted = true;
    vault.deactivated_at = new Date();
    await this.vaultsRepository.save(vault);

    return { success: true };
  }

  private async checkVaultToCancel(
    vaultId: string,
    ownerId: string,
  ): Promise<Vault> {
    const vault = await this.vaultsRepository.findOne({
      where: { id: vaultId },
      relations: ["owner"],
    });

    if (!vault || vault.deleted) {
      throw new NotFoundException("Vault not found");
    }

    if (vault.owner.id !== ownerId) {
      throw new UnauthorizedException("You must be an owner of vault!");
    }

    // Robinhood acquire-only vaults can also be cancelled while the acquire window is open, as long
    // as only the owner has acquired; the cycle is cancelled on-chain and the owner's ETH refunded.
    const isRhAcquireCancel = isRobinhoodAcquireOnlyCancel(
      vault,
      this.systemSettingsService.evmVaultCancelEnabled,
    );

    if (
      !VAULT_CANCELLABLE_STATUSES.includes(vault.vault_status) &&
      !isRhAcquireCancel
    ) {
      throw new BadRequestException(
        "Vault cannot be cancelled in its current status",
      );
    }

    if (
      isRhAcquireCancel &&
      vault.acquire_phase_start &&
      vault.acquire_window_duration
    ) {
      const endsAt =
        new Date(vault.acquire_phase_start).getTime() +
        Number(vault.acquire_window_duration);
      if (Date.now() >= endsAt) {
        throw new BadRequestException(
          "The acquire window has ended; the vault can no longer be cancelled",
        );
      }
    }

    if (vault.vault_status === VaultStatus.contribution) {
      const oneDayMs = 86_400_000;
      const phaseStart = vault.contribution_phase_start;
      if (phaseStart) {
        const ageMs = Date.now() - new Date(phaseStart).getTime();
        if (ageMs > oneDayMs) {
          throw new BadRequestException(
            "Vault can only be cancelled within 24 hours after the contribution phase has started",
          );
        }
      }
    }

    if (vault.chain_type === ChainType.robinhood) {
      // A broadcast contribution may not have produced asset rows yet.
      const hasInFlightTx = await this.transactionRepository.exists({
        where: {
          vault_id: vault.id,
          type: In([TransactionType.contribute, TransactionType.acquire]),
          status: In([TransactionStatus.pending, TransactionStatus.submitted]),
        },
      });
      if (hasInFlightTx) {
        throw new BadRequestException(
          "Vault cannot be cancelled while a contribution is being processed",
        );
      }
    }

    if (isRhAcquireCancel) {
      if (await this.hasForeignEvmFunds(vault)) {
        throw new BadRequestException(
          "Vault cannot be cancelled because other users have already acquired",
        );
      }
      return vault;
    }

    const blockingAsset = await this.assetsRepository
      .createQueryBuilder("asset")
      .where("asset.vault_id = :vaultId", { vaultId })
      .andWhere("asset.deleted = false")
      .andWhere(
        new Brackets((qb) => {
          qb.where("asset.status = :status", { status: AssetStatus.PENDING })
            .orWhere("asset.added_by IS NULL")
            .orWhere("asset.added_by != :ownerId", { ownerId });
        }),
      )
      .getOne();

    if (blockingAsset) {
      if (blockingAsset.status === AssetStatus.PENDING) {
        throw new BadRequestException(
          "Vault cannot be cancelled because it has pending assets",
        );
      }

      throw new BadRequestException(
        "Vault cannot be cancelled because it already contains assets from other users",
      );
    }

    return vault;
  }

  private async canCancelVaultByOwner(
    vaultId: string,
    ownerId: string,
  ): Promise<boolean> {
    try {
      await this.checkVaultToCancel(vaultId, ownerId);
      return true;
    } catch {
      return false;
    }
  }

  async editUpcomingVaultSettings(
    userId: string,
    vaultId: string,
    data: EditUpcomingVaultDto,
  ): Promise<boolean> {
    const vault = await this.vaultsRepository.findOne({
      where: { id: vaultId },
      relations: ["owner", "tags", "vault_image", "ft_token_img"],
    });

    if (!vault || vault.deleted) {
      throw new NotFoundException("Vault not found");
    }

    if (vault.owner.id !== userId) {
      throw new UnauthorizedException("You must be an owner of vault!");
    }

    if (vault.vault_status !== VaultStatus.published) {
      throw new BadRequestException("Only upcoming vaults can be edited");
    }

    const existingVaultWithTicker = await this.vaultsRepository.exists({
      where: {
        id: Not(vaultId),
        vault_token_ticker: data.vaultTokenTicker,
        vault_status: In([
          VaultStatus.published,
          VaultStatus.contribution,
          VaultStatus.acquire,
          VaultStatus.locked,
        ]),
      },
    });

    if (existingVaultWithTicker) {
      throw new BadRequestException(
        "Ticker is already in use by another active vault",
      );
    }

    if (
      vault.chain_type === ChainType.robinhood &&
      data.vaultTokenTicker !== vault.vault_token_ticker
    ) {
      const supported = await this.vaultsRepository.manager.find(
        SupportedTokenRow,
        { select: ["symbol", "name"] },
      );
      const reason = findTickerImpersonation(
        data.vaultTokenTicker,
        null,
        supported.map((s) => s.symbol),
      );
      if (reason) throw new BadRequestException(reason);
    }

    const fieldMapping: Partial<Record<keyof Vault, any>> = {
      description: data.description,
      tokens_for_acquires: data.tokensForAcquires,
      acquire_reserve: data.acquireReserve,
      liquidity_pool_contribution: data.liquidityPoolContribution,
      creation_threshold: data.creationThreshold,
      cosigning_threshold: data.cosigningThreshold,
      execution_threshold: data.executionThreshold,
      vault_token_ticker: data.vaultTokenTicker,
      token_description: data.tokenDescription,
    };

    // Only update fields that are actually provided (not undefined)
    Object.entries(fieldMapping).forEach(([key, value]) => {
      if (value !== undefined) {
        (vault as any)[key] = value;
      }
    });

    await this.linksRepository.delete({ vault: { id: vault.id } });

    if (data.socialLinks.length) {
      const newLinks = data.socialLinks.map((linkItem) =>
        this.linksRepository.create({
          name: linkItem.name,
          url: linkItem.url,
          vault: { id: vault.id },
        }),
      );

      await this.linksRepository.save(newLinks);
    }

    if (data.tags.length) {
      vault.tags = await Promise.all(
        data.tags.map(async (tagName) => {
          let tag = await this.tagsRepository.findOne({
            where: { name: tagName },
          });
          if (!tag) {
            tag = await this.tagsRepository.save({ name: tagName });
          }
          return tag;
        }),
      );
    } else {
      vault.tags = [];
    }

    const imgKey = data.vaultImage.split("image/")[1];
    if (!imgKey) {
      throw new BadRequestException("Invalid vault image key");
    }
    vault.vault_image = await this.gcsService.createFileRecordForVault(imgKey);

    const ftTokenImgKey = data.ftTokenImg.split("image/")[1];
    if (!ftTokenImgKey) {
      throw new BadRequestException("Invalid FT token image key");
    }
    vault.ft_token_img =
      await this.gcsService.createFileRecordForVault(ftTokenImgKey);

    await this.vaultsRepository.save(vault);

    return true;
  }
}

/** Robinhood acquire-only vault in its acquire phase: cancellable by the owner, acquirers refunded. */
function isRobinhoodAcquireOnlyCancel(vault: Vault, enabled: boolean): boolean {
  return (
    enabled &&
    vault.chain_type === ChainType.robinhood &&
    vault.is_acquire_only === true &&
    vault.vault_status === VaultStatus.acquire
  );
}
