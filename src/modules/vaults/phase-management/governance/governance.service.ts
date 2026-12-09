import { BlockFrostAPI } from "@blockfrost/blockfrost-js";
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { Cron, CronExpression } from "@nestjs/schedule";
import { InjectRepository } from "@nestjs/typeorm";
import { plainToInstance } from "class-transformer";
import NodeCache from "node-cache";
import { Brackets, In, IsNull, Not, Repository } from "typeorm";
import { parseAbi, formatEther, formatUnits } from "viem";

import { TransactionsService } from "../../processing-tx/offchain-tx/transactions.service";
import { BlockchainService } from "../../processing-tx/onchain/blockchain.service";
import { VAULT_ABI } from "../../processing-tx/onchain/vault.abi";

import { DistributionService } from "./distribution.service";
import { CreateProposalReq, ExecType } from "./dto/create-proposal.req";
import { CreateProposalRes } from "./dto/create-proposal.res";
import { AssetBuySellDto, GetTerminationAssetsDto } from "./dto/get-assets.dto";
import { GetProposalDetailRes } from "./dto/get-proposal-detail.res";
import { GetProposalsResItem } from "./dto/get-proposal.dto";
import { VoteReq } from "./dto/vote.req";
import { VoteRes } from "./dto/vote.res";
import { EvmDistributionService } from "./evm-distribution.service";
import {
  EvmGovernanceFeeService,
  FeePaymentNotVisibleError,
} from "./evm-governance-fee.service";
import { EvmSnapshotService } from "./evm-snapshot.service";
import { GovernanceFeeService } from "./governance-fee.service";
import { GovernanceRefundService } from "./governance-refund.service";
import { SnapshotService } from "./snapshot.service";
import { VoteCountingService } from "./vote-counting.service";
import {
  totalVotingPower as snapshotVotingPower,
  votingBalances,
} from "./voting-power.util";

import { createBlockfrostApi } from "@/common/cardano/blockfrost-api";
import { ipfsGatewayUrl } from "@/common/cardano/ipfs-gateway";
import { MIN_LP_LIQUIDITY_FOR_MARKET_EXPANSION } from "@/constants/expansion.constants";
import { Asset } from "@/database/asset.entity";
import { AssetsWhitelistEntity } from "@/database/assetsWhitelist.entity";
import { Claim } from "@/database/claim.entity";
import { Proposal } from "@/database/proposal.entity";
import { Snapshot } from "@/database/snapshot.entity";
import { TokenVerification } from "@/database/token-verification.entity";
import { Transaction } from "@/database/transaction.entity";
import { User } from "@/database/user.entity";
import {
  ExpansionScheduleStatus,
  VaultExpansionSchedule,
} from "@/database/vault-expansion-schedule.entity";
import { Vault } from "@/database/vault.entity";
import { Vote } from "@/database/vote.entity";
import { DexHunterPricingService } from "@/modules/dexhunter/dexhunter-pricing.service";
import { DexHunterService } from "@/modules/dexhunter/dexhunter.service";
import { SystemSettingsService } from "@/modules/globals/system-settings/system-settings.service";
import { RewardEventProducer } from "@/modules/rewards/services/reward-event-producer.service";
import { TapToolsClient } from "@/modules/taptools/taptools.client";
import { PaginatedResponseDto } from "@/modules/vaults/dto/paginated-response.dto";
import { IndexVaultService } from "@/modules/vaults/index-vault/index-vault.service";
import { GetAssetsToListRes } from "@/modules/vaults/phase-management/governance/dto/get-assets-to-list.res";
import { EvmContractReader } from "@/modules/vaults/processing-tx/onchain/evm-contract-reader.service";
import { EvmLiquidityService } from "@/modules/vaults/processing-tx/onchain/evm-liquidity.service";
import { EvmLpStatus } from "@/modules/vaults/processing-tx/onchain/evm-lp.config";
import { buildOperationId } from "@/modules/vaults/processing-tx/onchain/evm-position.service";
import {
  acquireExpansionVtForWei,
  readV13DistributionTiming,
  V13_MIN_EXPANSION_WINDOW_SEC,
  VAULT_V13_ABI,
  vaultIsV13,
  type V13DistributionTiming,
} from "@/modules/vaults/processing-tx/onchain/evm-v13";
import { UniswapQuoteService } from "@/modules/vaults/processing-tx/onchain/uniswap-quote.service";
import { TreasuryWalletService } from "@/modules/vaults/treasure/treasure-wallet.service";
import { WayUpPricingService } from "@/modules/wayup/wayup-pricing.service";
import {
  AssetOriginType,
  AssetStatus,
  AssetType,
  AssetValuationMethod,
} from "@/types/asset.types";
import { ClaimStatus, ClaimType } from "@/types/claim.types";
import { VaultArchetype } from "@/types/index-vault.types";
import { ProposalStatus, ProposalType } from "@/types/proposal.types";
import { RewardActivityType } from "@/types/rewards.types";
import { TransactionStatus, TransactionType } from "@/types/transaction.types";
import { ChainType, VaultStatus } from "@/types/vault.types";
import { VoteType } from "@/types/vote.types";

/*
        .-""""-.
       / -   -  \
      |  .-. .- |
      |  \o| |o (
      \     ^    \
       '.  )--'  /
         '-...-'`
    BLOCKCHAIN COUNCIL
    { } { } { } { } { }
     |   |   |   |   |
    /     VOTING     \
   /-------------------\
  |  YES   NO  ABSTAIN |
  |   |     |     |    |
  |  [X]   [ ]   [ ]   |
   \__________________/
      /   |   |   \
     /    |   |    \
    /     |   |     \
   /      |   |      \
  /_______|___|_______\

*/

/** `address(0)` — native asset sentinel on EVM vaults. */
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const EMPTY_VAULT_TERMINATION_REASON =
  "The vault holds nothing to distribute, so there is nothing to terminate. " +
  "Holders can open an expansion to bring new assets in, if the vault allows it.";

/**
 * How long an unpaid index re-weight keeps the vault's single re-weight slot.
 * Long enough to cover paying the governance fee, short enough that a proposal
 * nobody ever pays for does not block the vault.
 */
const UNPAID_REWEIGHT_GRACE_MS = 60 * 60_000;

/** What one Robinhood swap action of a proposal actually did on-chain. */
interface EvmSwapExecution {
  status: string;
  txHash: string | null;
  amountIn: string | null;
  /** Output before the protocol fee, in the output token's base units. */
  amountOut: string | null;
  fee: string | null;
  assetInSymbol: string | null;
  assetInDecimals: number | null;
  assetOutSymbol: string | null;
  assetOutDecimals: number | null;
  executedAt: Date;
}

@Injectable()
export class GovernanceService {
  private readonly logger = new Logger(GovernanceService.name);

  private normalizeAddress(address?: string | null): string {
    return (address || "").toLowerCase();
  }
  private blockfrost: BlockFrostAPI;
  private readonly isMainnet: boolean;
  private isDailySnapshotJobRunning = false;
  private readonly votingPowerCache: NodeCache;
  /** vaultId → epoch ms before which a failed on-demand EVM snapshot is not retried. */
  private readonly evmOnDemandSnapshotRetryAt = new Map<string, number>();
  private readonly proposalCreationCache: NodeCache;
  private readonly assetMetadataCache: NodeCache;
  private readonly poolAddress: string;
  private readonly adminAddress: string;
  private readonly MIN_LP_ADA_FOR_MARKET_PRICING = 5000;
  /**
   * Quantity-based DEX contract detection threshold (2^62).
   *
   * Some DEXes (Minswap, SundaeSwap) lock LP tokens at the pool's own script address using
   * sentinel-style quantities close to int64 max (2^63-1 = 9,223,372,036,854,775,807) instead
   * of burning them. A real user LP position never approaches this — any holder at or above
   * 2^62 is the DEX contract itself, not a user, so it's excluded from voting power.
   */
  private readonly LP_DEX_CONTRACT_THRESHOLD = BigInt("4611686018427387904");

  // private readonly snapshotCache: NodeCache;

  private readonly CACHE_TTL = {
    VOTING_POWER: 300, // 5 minutes - for general voting power checks
    CAN_CREATE_PROPOSAL: 1800, // 30 minutes - for canCreateProposal checks
    SNAPSHOT_DATA: 1800, // 30 minutes - for snapshot data
    NO_VOTING_POWER: 600, // 10 minutes - cache negative results longer to reduce spam
    PROPOSAL_DATA: 120, // 2 minutes - for proposal-specific data
  };

  constructor(
    @InjectRepository(Vault)
    private readonly vaultRepository: Repository<Vault>,
    @InjectRepository(Snapshot)
    private readonly snapshotRepository: Repository<Snapshot>,
    @InjectRepository(Proposal)
    private readonly proposalRepository: Repository<Proposal>,
    @InjectRepository(Claim)
    private readonly claimRepository: Repository<Claim>,
    @InjectRepository(Vote)
    private readonly voteRepository: Repository<Vote>,
    @InjectRepository(Asset)
    private readonly assetRepository: Repository<Asset>,
    @InjectRepository(AssetsWhitelistEntity)
    private readonly assetsWhitelistRepository: Repository<AssetsWhitelistEntity>,
    @InjectRepository(TokenVerification)
    private readonly tokenVerificationRepository: Repository<TokenVerification>,
    @InjectRepository(Transaction)
    private readonly transactionRepository: Repository<Transaction>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly configService: ConfigService,
    private readonly eventEmitter: EventEmitter2,
    private readonly voteCountingService: VoteCountingService,
    private readonly distributionService: DistributionService,
    private readonly evmDistributionService: EvmDistributionService,
    private readonly governanceFeeService: GovernanceFeeService,
    private readonly evmGovernanceFeeService: EvmGovernanceFeeService,
    private readonly transactionsService: TransactionsService,
    private readonly governanceRefundService: GovernanceRefundService,
    private readonly dexHunterPricingService: DexHunterPricingService,
    private readonly dexHunterService: DexHunterService,
    private readonly blockchainService: BlockchainService,
    private readonly systemSettingsService: SystemSettingsService,
    private readonly wayUpPricingService: WayUpPricingService,
    private readonly tapToolsClient: TapToolsClient,
    private readonly treasuryWalletService: TreasuryWalletService,
    private readonly rewardEventProducer: RewardEventProducer,
    private readonly snapshotService: SnapshotService,
    private readonly evmSnapshotService: EvmSnapshotService,
    private readonly uniswapQuoteService: UniswapQuoteService,
    private readonly indexVaultService: IndexVaultService,
    private readonly evmLiquidityService: EvmLiquidityService,
    private readonly evmContractReader: EvmContractReader,
  ) {
    this.isMainnet =
      this.configService.get<string>("CARDANO_NETWORK") === "mainnet";
    this.poolAddress = this.configService.get<string>("POOL_ADDRESS");
    this.adminAddress = this.configService.get<string>("ADMIN_ADDRESS");

    this.blockfrost = createBlockfrostApi(this.configService);
    this.votingPowerCache = new NodeCache({
      stdTTL: this.CACHE_TTL.VOTING_POWER,
      checkperiod: 120,
      useClones: false,
    });

    this.proposalCreationCache = new NodeCache({
      stdTTL: this.CACHE_TTL.CAN_CREATE_PROPOSAL,
      checkperiod: 300,
      useClones: false,
    });

    this.assetMetadataCache = new NodeCache({
      stdTTL: 3600, // 1 hour
      checkperiod: 600,
      useClones: false,
    });
  }

  @Cron(CronExpression.EVERY_3_HOURS)
  async createDailySnapshots(): Promise<void> {
    if (this.isDailySnapshotJobRunning) {
      return;
    }

    this.isDailySnapshotJobRunning = true;
    const startedAt = Date.now();
    this.logger.log("Starting daily snapshot creation");

    try {
      // Include both locked and expansion vaults for snapshot creation
      const lockedVaults = await this.vaultRepository.find({
        where: [
          {
            vault_status: VaultStatus.locked,
            asset_vault_name: Not(IsNull()),
            script_hash: Not(IsNull()),
            distribution_processed: true,
          },
          {
            vault_status: VaultStatus.expansion,
            asset_vault_name: Not(IsNull()),
            script_hash: Not(IsNull()),
            distribution_processed: true,
          },
        ],
        select: ["id", "asset_vault_name", "script_hash"],
      });

      if (lockedVaults.length === 0) {
        this.logger.log("No eligible vaults found for snapshot creation");
      } else {
        this.logger.log(
          `Found ${lockedVaults.length} locked/expansion vaults for snapshots`,
        );

        const results = await Promise.allSettled(
          lockedVaults.map(async (vault, index) => {
            if (index > 0) {
              await new Promise((resolve) => setTimeout(resolve, 1000)); //  Add delay between requests to avoid overwhelming BlockFrost
            }
            return await this.createAutomaticSnapshot(
              vault.id,
              `${vault.script_hash}${vault.asset_vault_name}`,
            );
          }),
        );

        const successful = results.filter(
          (r) => r.status === "fulfilled",
        ).length;
        const failed = results.filter((r) => r.status === "rejected").length;

        this.logger.log(
          `Daily snapshot creation completed: ${successful} successful, ${failed} failed`,
        );
      }

      // EVM vaults: scan VaultToken Transfer events to build holder snapshots.
      await this.createDailyEvmSnapshots();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const stack = error instanceof Error ? error.stack : undefined;
      this.logger.error(`Failed to create daily snapshots: ${message}`, stack);
    } finally {
      this.isDailySnapshotJobRunning = false;
      const durationMs = Date.now() - startedAt;
      this.logger.log(`[Snapshot Job] Run finished in ${durationMs}ms`);
    }
  }

  private async createDailyEvmSnapshots(): Promise<void> {
    const sweepStartedAt = Date.now();
    this.logger.log("[EVM Snapshot] Daily EVM snapshot sweep started");

    try {
      const evmVaults = await this.evmSnapshotService.findEligibleVaults();
      if (evmVaults.length === 0) {
        this.logger.log(
          "[EVM Snapshot] No eligible EVM vaults found for snapshot sweep",
        );
        return;
      }

      let successful = 0;
      let failed = 0;

      for (let index = 0; index < evmVaults.length; index++) {
        const vault = evmVaults[index];

        try {
          await this.evmSnapshotService.createSnapshot(vault.id);
          successful++;
        } catch (error) {
          failed++;
          const message =
            error instanceof Error ? error.message : String(error);
          this.logger.error(
            `[EVM Snapshot] [${index + 1}/${evmVaults.length}] Snapshot failed for vault ${vault.id}: ${message}`,
          );
        }
      }

      const durationMs = Date.now() - sweepStartedAt;
      this.logger.log(
        `[EVM Snapshot] Sweep finished: ${successful} successful, ${failed} failed, totalVaults=${evmVaults.length}, durationMs=${durationMs}`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      this.logger.error(
        `[EVM Snapshot] Daily EVM snapshot sweep failed: ${message}`,
        stack,
      );
    }
  }

  /**
   * Creates an automatic snapshot for a vault.
   * @param vaultId - The ID of the vault
   * @param assetId - Concatenation of the policy ID and hex-encoded asset name
   * @returns - List of a addresses containing a specific asset.
   */
  async createAutomaticSnapshot(
    vaultId: string,
    assetId: string,
  ): Promise<Snapshot> {
    try {
      // Fetch vault info including token unit for LP detection
      const vault: Pick<
        Vault,
        | "id"
        | "ft_token_decimals"
        | "policy_id"
        | "asset_vault_name"
        | "has_active_lp"
      > = await this.vaultRepository.findOne({
        where: { id: vaultId },
        select: [
          "id",
          "ft_token_decimals",
          "policy_id",
          "asset_vault_name",
          "has_active_lp",
        ],
      });

      if (!vault) {
        throw new NotFoundException(`Vault ${vaultId} not found`);
      }

      // First, check if there's at least one claimed contribution or acquisition for this vault
      const claimedContributions = await this.claimRepository.count({
        where: {
          vault: { id: vaultId },
          status: ClaimStatus.CLAIMED,
          type: In([ClaimType.CONTRIBUTOR, ClaimType.ACQUIRER]),
        },
      });

      if (claimedContributions === 0) {
        throw new BadRequestException(
          `No claimed contributions or acquisitions found for vault ${vaultId}. Cannot create snapshot.`,
        );
      }

      const decimals = vault.ft_token_decimals || 0;

      // Balances stored as bigint to avoid JS safe-integer precision loss for large on-chain quantities
      const addressBalances: Record<string, bigint> = {};
      let totalSupplyRaw = BigInt(0); // Total supply INCLUDING LP tokens
      let page = 1;
      let hasMorePages = true;

      while (hasMorePages) {
        try {
          const response = await this.blockfrost.assetsAddresses(assetId, {
            page,
            order: "desc",
          });

          if (response.length === 0) {
            hasMorePages = false;
          } else {
            // Process all addresses
            for (const item of response) {
              // ALWAYS add to total supply (includes LP tokens)
              totalSupplyRaw += BigInt(item.quantity);

              // Only add to snapshot if NOT an LP-related address (exclude LP from voting power)
              if (
                item.address !== this.poolAddress &&
                item.address !== this.adminAddress
              ) {
                addressBalances[item.address] = BigInt(item.quantity);
              } else {
                this.logger.log(
                  `Excluded LP address ${item.address} from snapshot (${item.quantity} VT in liquidity pool)`,
                );
              }
            }
            page++;
          }
        } catch (error) {
          if (
            error.message.includes("not been found") ||
            error.status_code === 404
          ) {
            this.logger.warn(
              `Asset ${assetId} not found on blockchain. Verify policy ID and asset name are correct.`,
            );

            if (Object.keys(addressBalances).length === 0) {
              try {
                await this.blockfrost.assetsById(assetId);
              } catch (assetError) {
                // Only a real 404 means the asset is missing; 429/5xx must not be reported as "not found".
                if (
                  assetError?.status_code !== 404 &&
                  !assetError?.message?.includes("not been found")
                ) {
                  throw assetError;
                }
                this.logger.error(
                  `Asset ${assetId} does not exist on blockchain: ${assetError.message}`,
                );
                throw new NotFoundException(
                  `Asset ${assetId} not found on blockchain. Check policy ID and asset name.`,
                );
              }
            }
          }

          // Stop fetching more pages on any error
          hasMorePages = false;
        }
      }

      if (vault.has_active_lp) {
        const pools = await this.tapToolsClient.getTokenPools(assetId);
        this.logger.debug(
          `[LP] Fetched ${pools.length} pool(s) from TapTools for asset ${assetId.slice(0, 16)}...`,
        );

        // Real DEX pool/order contract addresses, detected by TWO complementary strategies
        // instead of guessing after the fact by matching balance values:
        //  1) Address-based: DEXes that expose their validator addresses directly (VyFi's
        //     poolValidatorAddress / orderValidatorAddress) — added as soon as we see them.
        //  2) Quantity-based: DEXes that don't expose an address (Minswap, SundaeSwap) but lock
        //     LP tokens at their own script address using sentinel-sized quantities
        //     (>= LP_DEX_CONTRACT_THRESHOLD) — the holder of such a balance IS the pool
        //     contract, discovered while scanning LP token holders below.
        const dexContractAddresses = new Set<string>();
        if (this.poolAddress) dexContractAddresses.add(this.poolAddress);
        if (this.adminAddress) dexContractAddresses.add(this.adminAddress);
        for (const pool of pools) {
          if (pool.poolValidatorAddress)
            dexContractAddresses.add(pool.poolValidatorAddress);
          if (pool.orderValidatorAddress)
            dexContractAddresses.add(pool.orderValidatorAddress);
        }

        for (const pool of pools) {
          try {
            const lpAssetId = pool.lpTokenUnit;

            // Convert TapTools float (human-readable) to raw bigint units without floating-point drift
            const lockedVaultTokensRaw = this.floatToRawBigInt(
              pool.tokenA === assetId ? pool.tokenALocked : pool.tokenBLocked,
              decimals,
            );

            this.logger.debug(
              `[LP] Pool ${pool.exchange} (onchainID=${pool.onchainID?.slice(0, 10)}...): ` +
                `lockedVaultTokensRaw=${lockedVaultTokensRaw}n, lpTokenUnit=${lpAssetId?.slice(0, 16)}..., ` +
                `knownPoolAddress=${pool.poolValidatorAddress ?? "UNKNOWN (relying on quantity-based detection)"}`,
            );

            let lpPage = 1;
            let lpHasMore = true;

            let activeLpSupply = BigInt(0);
            let quantityDetectedCount = 0;
            const realLpHolders: { address: string; lpBalance: bigint }[] = [];

            while (lpHasMore) {
              const lpHolders = await this.blockfrost.assetsAddresses(
                lpAssetId,
                { page: lpPage, order: "desc" },
              );

              if (lpHolders.length === 0) {
                lpHasMore = false;
              } else {
                for (const holder of lpHolders) {
                  const holderLpBalance = BigInt(holder.quantity);

                  // Quantity-based detection: this holder IS the DEX contract, not a real user position
                  if (holderLpBalance >= this.LP_DEX_CONTRACT_THRESHOLD) {
                    quantityDetectedCount++;
                    dexContractAddresses.add(holder.address);
                    this.logger.debug(
                      `[LP] Pool ${pool.exchange}: quantity-based filter matched DEX contract ${holder.address} (${holderLpBalance}n LP tokens >= ${this.LP_DEX_CONTRACT_THRESHOLD}n)`,
                    );
                    continue;
                  }

                  activeLpSupply += holderLpBalance;
                  realLpHolders.push({
                    address: holder.address,
                    lpBalance: holderLpBalance,
                  });
                }
                lpPage++;
              }
            }

            // Defensive: drop any holder that's since been identified as a DEX contract address
            // (address-based detection above, or quantity-based detection from another pool
            // sharing the same script address) before computing supply and distributing.
            const filteredHolders = realLpHolders.filter(
              (h) => !dexContractAddresses.has(h.address),
            );
            if (filteredHolders.length !== realLpHolders.length) {
              activeLpSupply = filteredHolders.reduce(
                (sum, h) => sum + h.lpBalance,
                BigInt(0),
              );
            }

            this.logger.debug(
              `[LP] Pool ${pool.exchange}: activeLpSupply=${activeLpSupply}n across ${filteredHolders.length} real holder(s), ` +
                `${quantityDetectedCount} DEX contract balance(s) detected by quantity`,
            );

            if (activeLpSupply === BigInt(0)) {
              this.logger.warn(
                `[LP] Pool ${pool.exchange}: activeLpSupply is 0 — skipping redistribution (locked ${lockedVaultTokensRaw}n VT will NOT be attributed to any holder)`,
              );
              continue;
            }

            let distributedTotal = BigInt(0);
            for (const user of filteredHolders) {
              // Integer division: (userLp * lockedVaultTokens) / totalLpSupply — no float rounding
              const underlyingTokens =
                (user.lpBalance * lockedVaultTokensRaw) / activeLpSupply;
              addressBalances[user.address] =
                (addressBalances[user.address] ?? BigInt(0)) + underlyingTokens;
              distributedTotal += underlyingTokens;
            }
            this.logger.debug(
              `[LP] Pool ${pool.exchange}: distributed ${distributedTotal}n of ${lockedVaultTokensRaw}n locked VT ` +
                `(rounding remainder=${lockedVaultTokensRaw - distributedTotal}n) to ${filteredHolders.length} holder(s)`,
            );
            this.logger.log(`Processed LP pool ${pool.exchange} successfully.`);
          } catch (poolError) {
            this.logger.error(
              `Failed to process pool ${pool.exchange}: ${poolError.message}`,
            );
          }
        }

        // Remove DEX pool contract addresses from the snapshot by real address membership —
        // no value-matching involved. Each pool contract's VT balance was already redistributed
        // proportionally to real LP holders above, so leaving the pool address in the snapshot
        // would double-count that VT in voting power.
        let removedCount = 0;
        for (const address of dexContractAddresses) {
          const balance = addressBalances[address];
          if (balance !== undefined) {
            this.logger.log(
              `Excluded DEX pool contract ${address} from snapshot (${balance}n VT in liquidity pool)`,
            );
            delete addressBalances[address];
            removedCount++;
          }
        }

        this.logger.debug(
          `[LP] Removed ${removedCount} DEX contract address(es) from snapshot out of ${dexContractAddresses.size} tracked (pools+admin+pool addresses).`,
        );
      }

      const divisor = BigInt(10) ** BigInt(decimals);
      const adjustedSupply = Number(totalSupplyRaw / divisor);

      // Update vault supply with TOTAL supply (including LP tokens)
      await this.vaultRepository.update(vaultId, {
        ft_token_supply: adjustedSupply,
      });

      // this.logger.log(
      //   `Updated vault ${vaultId} total supply: ${adjustedSupply.toLocaleString()} tokens (raw: ${totalSupplyRaw.toLocaleString()}, decimals: ${decimals}). ` +
      //     `Snapshot created for ${Object.keys(addressBalances).length} addresses (LP tokens excluded from voting power)`
      // );

      const addressBalancesForSnapshot: Record<string, string> = {};
      for (const [address, balance] of Object.entries(addressBalances)) {
        addressBalancesForSnapshot[address] = String(balance);
      }

      const snapshot = this.snapshotRepository.create({
        vaultId,
        assetId,
        addressBalances: addressBalancesForSnapshot,
      });

      await this.snapshotRepository.save(snapshot);

      // this.logger.log(
      //   `Automatic snapshot created for vault ${vaultId} with ${Object.keys(addressBalances).length} voting addresses`
      // );

      return snapshot;
    } catch (error) {
      this.logger.error(
        `Failed to create automatic snapshot: ${error.message}`,
        error.stack,
      );
      throw error;
    }
  }

  async createProposal(
    vaultId: string,
    createProposalReq: CreateProposalReq,
    userId: string,
  ): Promise<CreateProposalRes> {
    // Check governance kill switch
    if (!this.systemSettingsService.governanceEnabled) {
      throw new BadRequestException(
        "Governance proposals are temporarily unavailable. Please try again later or contact support if this persists.",
      );
    }

    const vault: Pick<
      Vault,
      | "id"
      | "vault_status"
      | "script_hash"
      | "asset_vault_name"
      | "name"
      | "assets_whitelist"
      | "is_expandable_asset_whitelist"
      | "chain_type"
      | "chain_id"
      | "evm_protocol_version"
      | "contract_address"
      | "vault_archetype"
      | "evm_current_cycle_id"
    > = await this.vaultRepository.findOne({
      where: { id: vaultId },
      select: [
        "id",
        "vault_status",
        "script_hash",
        "asset_vault_name",
        "name",
        "assets_whitelist",
        "is_expandable_asset_whitelist",
        "chain_type",
        "chain_id",
        "evm_protocol_version",
        "contract_address",
        "vault_archetype",
        "evm_current_cycle_id",
      ],
      relations: ["assets_whitelist"],
    });

    if (!vault) {
      throw new NotFoundException("Vault not found");
    }

    if (
      vault.chain_type === ChainType.robinhood &&
      !this.systemSettingsService.evmEnabled
    ) {
      throw new BadRequestException(
        "Robinhood Chain vaults are temporarily unavailable. Please try again later or contact support if this persists.",
      );
    }

    // Allow governance for locked, expansion, and acquire_expansion statuses
    // Expansion windows can be long/indefinite, so governance should continue
    if (
      vault.vault_status !== VaultStatus.locked &&
      vault.vault_status !== VaultStatus.expansion &&
      vault.vault_status !== VaultStatus.acquire_expansion
    ) {
      throw new BadRequestException(
        "Governance is only available for locked, expansion, or acquire expansion vaults",
      );
    }

    // While an index vault's basket buy is trading, the raised ETH shows as free but is being spent:
    // a proposal created now could plan around (or reserve) it. Only the running buy blocks.
    if (
      vault.chain_type === ChainType.robinhood &&
      vault.vault_archetype === VaultArchetype.index_weighted &&
      vault.vault_status === VaultStatus.locked
    ) {
      const buying = await this.indexVaultService.basketBuyInProgress(vault);
      if (buying) {
        throw new BadRequestException(
          `Proposals open once ${buying} finishes. Please try again in a few minutes.`,
        );
      }
    }

    // A passed termination is a one-way door: the vault's DB status only becomes `terminating`
    // once rates are committed, so until then block new proposals here. Anything executed in
    // that window (a distribution, a swap) would fail on-chain or eat the termination pot.
    const terminationUnderway = await this.proposalRepository.exist({
      where: {
        vaultId,
        proposalType: ProposalType.TERMINATION,
        status: In([ProposalStatus.PASSED, ProposalStatus.EXECUTED]),
      },
    });
    if (terminationUnderway) {
      throw new BadRequestException(
        "This vault is being terminated; new proposals are not accepted.",
      );
    }

    // During expansion or acquire expansion, only Distribution proposals are allowed
    // All other proposal types involve extracting assets from vault which conflicts with expansion
    if (
      vault.vault_status === VaultStatus.expansion ||
      vault.vault_status === VaultStatus.acquire_expansion
    ) {
      if (createProposalReq.type !== ProposalType.DISTRIBUTION) {
        throw new BadRequestException(
          "During vault expansion, only Distribution proposals are allowed. " +
            "Proposals that extract assets (Marketplace Actions, Burning, Termination, or new Expansions) must wait until the current expansion completes.",
        );
      }
    }

    // One termination vote at a time: two passing together would both try to terminate the vault.
    if (
      vault.chain_type === ChainType.robinhood &&
      createProposalReq.type === ProposalType.TERMINATION
    ) {
      const pendingTermination = await this.proposalRepository.findOne({
        where: {
          vaultId,
          proposalType: ProposalType.TERMINATION,
          status: In([ProposalStatus.UPCOMING, ProposalStatus.ACTIVE]),
        },
        select: ["id", "title", "status"],
      });
      if (pendingTermination) {
        throw new BadRequestException(
          `A termination proposal ("${pendingTermination.title}") is already ${pendingTermination.status}. ` +
            "Vote on it instead of creating another.",
        );
      }
    }

    // Expansions run one at a time: a vault opens a new cycle only from locked. A second expansion
    // proposal while one is upcoming, in voting or passed but not yet run would only queue behind it.
    const expansionTypes = [
      ProposalType.EXPANSION,
      ProposalType.ACQUIRE_EXPANSION,
    ];
    if (
      vault.chain_type === ChainType.robinhood &&
      expansionTypes.includes(createProposalReq.type)
    ) {
      const pendingExpansion = await this.proposalRepository.findOne({
        where: {
          vaultId,
          proposalType: In(expansionTypes),
          status: In([
            ProposalStatus.UPCOMING,
            ProposalStatus.ACTIVE,
            ProposalStatus.PASSED,
          ]),
        },
        select: ["id", "title", "status"],
      });
      if (pendingExpansion) {
        throw new BadRequestException(
          `Another expansion proposal ("${pendingExpansion.title}") is ${pendingExpansion.status}. ` +
            "A vault runs one expansion at a time; create this one after it has finished.",
        );
      }
    }

    let latestSnapshot = await this.snapshotRepository.findOne({
      where: { vaultId },
      order: { createdAt: "DESC" },
    });

    // EVM vault: every proposal gets a fresh on-chain snapshot. The periodic one can
    // predate VT claims or transfers, and the proposal's weights are fixed to it.
    if (vault.chain_type === ChainType.robinhood) {
      try {
        latestSnapshot = await this.evmSnapshotService.createSnapshot(vaultId);
      } catch (err) {
        throw new BadRequestException(
          `Could not create voting snapshot for EVM vault: ${(err as Error).message}`,
        );
      }
    }

    // Get user early as we'll need their address for potential fee transaction
    const user = await this.userRepository.findOneBy({ id: userId });
    if (!user) {
      throw new NotFoundException("User not found");
    }

    await this.getVotingPower(vaultId, userId, "create_proposal");

    const isEvmVote = vault.chain_type === ChainType.robinhood;
    const minVotingDuration = isEvmVote
      ? this.systemSettingsService.minVotingDurationEvm
      : this.systemSettingsService.minVotingDuration;
    const maxVotingDuration = isEvmVote
      ? this.systemSettingsService.maxVotingDurationEvm
      : this.systemSettingsService.maxVotingDuration;

    if (createProposalReq.duration < minVotingDuration) {
      throw new BadRequestException(
        `Voting duration must be at least ${minVotingDuration / 3600000} hours (${minVotingDuration}ms). Provided: ${createProposalReq.duration}ms`,
      );
    }

    if (createProposalReq.duration > maxVotingDuration) {
      throw new BadRequestException(
        `Voting duration cannot exceed ${maxVotingDuration / 3600000} hours (${maxVotingDuration}ms). Provided: ${createProposalReq.duration}ms`,
      );
    }

    // ===== PROPOSAL TYPE SPECIFIC CONSTRAINTS =====
    const startDate = new Date(
      createProposalReq.startDate ?? createProposalReq.proposalStart,
    );

    // Check for only 1 active expansion proposal at a time
    if (createProposalReq.type === ProposalType.EXPANSION) {
      const activeExpansionProposal = await this.proposalRepository.findOne({
        where: {
          vaultId,
          proposalType: ProposalType.EXPANSION,
          status: In([ProposalStatus.ACTIVE, ProposalStatus.UPCOMING]),
        },
      });

      if (activeExpansionProposal) {
        throw new BadRequestException(
          `Only one expansion proposal can be active at a time. ` +
            `Please wait for the current expansion proposal "${activeExpansionProposal.title}" to complete before creating a new one.`,
        );
      }
    }

    if (createProposalReq.type === ProposalType.ASSET_WHITELIST_UPDATE) {
      const activeAssetWhitelistProposal =
        await this.proposalRepository.findOne({
          where: {
            vaultId,
            proposalType: ProposalType.ASSET_WHITELIST_UPDATE,
            status: In([ProposalStatus.ACTIVE, ProposalStatus.UPCOMING]),
          },
        });

      if (activeAssetWhitelistProposal) {
        throw new BadRequestException(
          `Only one asset whitelist update proposal can be active at a time. ` +
            `Please wait for the current proposal "${activeAssetWhitelistProposal.title}" to complete before creating a new one.`,
        );
      }
    }

    // Check for only 1 active market action proposal for the same asset at a time
    // EVM vaults skip all Cardano-specific marketplace action validation —
    // asset IDs are ERC-20 addresses, not DB UUIDs.
    if (
      createProposalReq.type === ProposalType.MARKETPLACE_ACTION &&
      vault.chain_type !== ChainType.robinhood
    ) {
      const requestedActions = createProposalReq.marketplaceActions || [];

      if (requestedActions.length > 0) {
        const requestedAssetIds = requestedActions
          .filter(
            (action) =>
              action.exec !== ExecType.BUY && action.exec !== ExecType.OFFER,
          )
          .map((action) => action.assetId);

        const requestedBuyAssetIds = requestedActions
          .filter((action) => action.exec === ExecType.BUY)
          .map((action) => action.assetId);

        const requestedOfferAssetIds = requestedActions
          .filter((action) => action.exec === ExecType.OFFER)
          .map((action) => action.assetId);

        const requestedCancelOfferAssetIds = requestedActions
          .filter((action) => action.exec === ExecType.CANCEL_OFFER)
          .map((action) => action.assetId);

        const activeMarketProposals = await this.proposalRepository.find({
          where: {
            vaultId,
            proposalType: ProposalType.MARKETPLACE_ACTION,
            status: In([ProposalStatus.ACTIVE, ProposalStatus.UPCOMING]),
          },
        });

        for (const existingProposal of activeMarketProposals) {
          const existingActions =
            existingProposal.metadata?.marketplaceActions || [];

          // Check DB assets (SELL / UNLIST / UPDATE_LISTING)
          if (requestedAssetIds.length > 0) {
            const existingDbAssetIds = existingActions
              .filter(
                (a: any) =>
                  a.exec !== ExecType.BUY && a.exec !== ExecType.OFFER,
              )
              .map((a: any) => a.assetId);

            const overlapping = requestedAssetIds.filter((id) =>
              existingDbAssetIds.includes(id),
            );

            if (overlapping.length > 0) {
              const records = await this.assetRepository.find({
                where: { id: In(overlapping) },
                select: ["id", "name"],
              });
              const assetNames = records.map((a) => a.name || a.id).join(", ");

              throw new BadRequestException(
                `Cannot create market action proposal. The following assets are already in an active proposal "${existingProposal.title}": ${assetNames}. ` +
                  `Please wait for that proposal to complete before creating a new one for these assets.`,
              );
            }
          }

          // Check BUY and OFFER assets — they are mutually exclusive for the same NFT
          // (cannot BUY if an active OFFER exists for it, and vice versa)
          const allRequestedExternalIds = [
            ...requestedBuyAssetIds,
            ...requestedOfferAssetIds,
          ];

          if (allRequestedExternalIds.length > 0) {
            const existingExternalIds = existingActions
              .filter(
                (a: any) =>
                  a.exec === ExecType.BUY || a.exec === ExecType.OFFER,
              )
              .map((a: any) => a.assetId);

            const overlapping = allRequestedExternalIds.filter((id) =>
              existingExternalIds.includes(id),
            );

            if (overlapping.length > 0) {
              throw new BadRequestException(
                `Cannot create proposal. Some NFTs already have an active buy or offer proposal "${existingProposal.title}". ` +
                  `Please wait for that proposal to complete before creating a new one for these NFTs.`,
              );
            }
          }

          // Check CANCEL_OFFER assets — one active cancel-offer proposal per offered asset
          if (requestedCancelOfferAssetIds.length > 0) {
            const existingCancelOfferAssetIds = existingActions
              .filter((a: any) => a.exec === ExecType.CANCEL_OFFER)
              .map((a: any) => a.assetId);

            const overlapping = requestedCancelOfferAssetIds.filter((id) =>
              existingCancelOfferAssetIds.includes(id),
            );

            if (overlapping.length > 0) {
              const records = await this.assetRepository.find({
                where: { id: In(overlapping) },
                select: ["id", "name"],
              });
              const assetNames = records.map((a) => a.name || a.id).join(", ");

              throw new BadRequestException(
                `Cannot create cancel-offer proposal. The following assets already have an active cancel-offer proposal "${existingProposal.title}": ${assetNames}. ` +
                  `Please wait for that proposal to complete before creating a new one for these assets.`,
              );
            }
          }

          // Check that new OFFER actions don't conflict with existing CANCEL_OFFER proposals for
          // the same NFT (identified by policy_id + asset_id). An active cancel-offer proposal
          // means the vault is in the process of withdrawing a prior offer on that NFT — creating
          // a new offer on the same NFT while cancellation is pending would cause conflicting
          // on-chain operations.
          if (requestedOfferAssetIds.length > 0) {
            const existingCancelOfferDbAssetIds = existingActions
              .filter((a: any) => a.exec === ExecType.CANCEL_OFFER)
              .map((a: any) => a.assetId);

            if (existingCancelOfferDbAssetIds.length > 0) {
              const cancelOfferAssets = await this.assetRepository.find({
                where: { id: In(existingCancelOfferDbAssetIds) },
                select: ["id", "policy_id", "asset_id", "name"],
              });

              for (const action of requestedActions.filter(
                (a: any) => a.exec === ExecType.OFFER,
              )) {
                const policyId =
                  action.assetId.length >= 56
                    ? action.assetId.slice(0, 56)
                    : action.assetId;
                const hexAssetName =
                  action.assetId.length > 56 ? action.assetId.slice(56) : null;

                const conflict = cancelOfferAssets.find(
                  (ca) =>
                    ca.policy_id.toLowerCase() === policyId.toLowerCase() &&
                    (!hexAssetName ||
                      ca.asset_id.toLowerCase() === hexAssetName.toLowerCase()),
                );

                if (conflict) {
                  throw new BadRequestException(
                    `Cannot create offer proposal. NFT "${conflict.name || policyId}" already has an active cancel-offer proposal "${existingProposal.title}". ` +
                      `Please wait for that cancel-offer proposal to complete before placing a new offer on this NFT.`,
                  );
                }
              }
            }
          }
        }
      }
    }

    // Create the proposal with the appropriate fields based on type
    const proposal = this.proposalRepository.create({
      vaultId,
      title: createProposalReq.title,
      description: createProposalReq.description,
      proposalType: createProposalReq.type,
      status:
        startDate <= new Date()
          ? ProposalStatus.ACTIVE
          : ProposalStatus.UPCOMING,
      startDate,
      endDate: new Date(startDate.getTime() + createProposalReq.duration),
      creatorId: userId,
      snapshotId: latestSnapshot.id,
    });

    // Initialize metadata object
    proposal.metadata = {};

    // Set type-specific fields based on proposal type
    switch (createProposalReq.type) {
      case ProposalType.STAKING:
        proposal.metadata.fungibleTokens = createProposalReq.fts || [];
        proposal.metadata.nonFungibleTokens = createProposalReq.nfts || [];
        break;

      case ProposalType.DISTRIBUTION: {
        // EVM and Cardano distributions share nothing but the proposal type.
        // Cardano pays from a backend-held treasury wallet in 6-decimal
        // lovelace; EVM reserves funds inside the vault contract in 18-decimal
        // base units and holders claim trustlessly. Routing both through the
        // Cardano validator is what made this proposal type unusable on RH.
        if (vault.chain_type === ChainType.robinhood) {
          const asset = createProposalReq.distributionAsset || ZERO_ADDRESS;
          const amount = createProposalReq.distributionAmount;

          if (!amount) {
            throw new BadRequestException(
              "distributionAmount (base units, as a string) is required for EVM distribution proposals. " +
                "distributionLovelaceAmount is Cardano-only.",
            );
          }

          const validation =
            await this.evmDistributionService.validateDistribution(
              vaultId,
              asset,
              amount,
            );
          if (!validation.valid) {
            throw new BadRequestException(
              validation.reason ?? "Distribution validation failed",
            );
          }

          proposal.metadata.distributionAsset = asset;
          proposal.metadata.distributionAmount = amount;

          // Pin the timepoint NOW, from the snapshot this proposal is voted
          // on, so execution commits exactly the holder set that was voted on
          // rather than whatever it looks like whenever execution runs.
          if (validation.timepoint) {
            proposal.metadata.distributionTimepoint = validation.timepoint;
          }
          break;
        }

        const lovelaceAmount = createProposalReq.distributionLovelaceAmount;

        if (!lovelaceAmount || lovelaceAmount <= 0) {
          throw new BadRequestException(
            "Distribution lovelace amount is required and must be greater than 0",
          );
        }

        // Validate distribution using DistributionService
        const validation = await this.distributionService.validateDistribution(
          vaultId,
          lovelaceAmount.toString(),
        );

        if (!validation.valid) {
          throw new BadRequestException(validation.errors.join("; "));
        }

        // Store the lovelace amount in metadata
        proposal.metadata.distributionLovelaceAmount =
          lovelaceAmount.toString();
        break;
      }

      case ProposalType.TERMINATION: {
        // Termination redeems VT for the vault's free assets; with none it cannot run on-chain
        // (`beginTermination` needs at least one asset), so refuse at creation.
        if (
          vault.chain_type === ChainType.robinhood &&
          vault.contract_address
        ) {
          const free = await this.evmFreeTerminationAssets(
            vault.contract_address,
          );
          if (free.native === 0n && free.erc20Count === 0) {
            throw new BadRequestException(EMPTY_VAULT_TERMINATION_REASON);
          }
        }
        if (createProposalReq.metadata) {
          proposal.terminationDate = createProposalReq.metadata.terminationDate
            ? new Date(createProposalReq.metadata.terminationDate)
            : undefined;
        }

        // Skip LP pool validation on testnet (no real DEXes)
        if (!this.isMainnet) {
          this.logger.log(
            "Skipping LP pool validation for termination on testnet",
          );
          break;
        }

        // The checks below are Cardano-only (TapTools / VyFi / Blockfrost by policy unit).
        // EVM vaults withdraw their own pool on close, so there is nothing to validate here.
        if (vault.chain_type !== ChainType.cardano) {
          break;
        }

        // Check for unrecoverable LP pools before allowing termination
        if (!vault.script_hash || !vault.asset_vault_name) {
          this.logger.warn(
            `Cannot validate LP pools for termination: vault ${vault.id} missing script_hash or asset_vault_name`,
          );
          break;
        }

        try {
          const vtUnit = `${vault.script_hash}${vault.asset_vault_name}`;

          // Get all pools for this token from TapTools (includes lpTokenUnit)
          const allPools = await this.tapToolsClient.getTokenPools(vtUnit);

          if (!allPools || allPools.length === 0) {
            this.logger.log(
              `No LP pools detected for vault ${vault.id}. Termination can proceed.`,
            );
            break;
          }

          // Get VyFi pools and check which LP tokens exist in admin wallet
          const vyfiPools = allPools.filter((pool) =>
            pool.exchange.toLowerCase().includes("vyfi"),
          );
          let recoverableLpTokenUnit: string | null = null;

          if (vyfiPools.length > 0) {
            try {
              // Get admin wallet assets to check which VyFi LP tokens we actually hold
              const adminAddressInfo = await this.blockfrost.addressesExtended(
                this.adminAddress,
              );
              const adminAssetUnits =
                adminAddressInfo.amount?.map((a) => a.unit) || [];

              // Find which VyFi LP token unit exists in admin wallet
              for (const vyfiPool of vyfiPools) {
                if (adminAssetUnits.includes(vyfiPool.lpTokenUnit)) {
                  recoverableLpTokenUnit = vyfiPool.lpTokenUnit;
                  this.logger.log(
                    `Found recoverable VyFi LP token in admin wallet: ${recoverableLpTokenUnit.slice(0, 16)}...${recoverableLpTokenUnit.slice(-8)}`,
                  );
                  break;
                }
              }

              if (!recoverableLpTokenUnit) {
                this.logger.warn(
                  `Found ${vyfiPools.length} VyFi pool(s) but none of the LP tokens exist in admin wallet`,
                );
              }
            } catch (error) {
              const errorMessage =
                error instanceof Error ? error.message : "Unknown error";
              this.logger.warn(
                `Failed to check admin wallet for VyFi LP tokens: ${errorMessage}`,
              );
            }
          }

          // Now check for unrecoverable pools
          // A pool is unrecoverable if:
          // 1. It's not VyFi, OR
          // 2. It's VyFi but the LP token unit is not in admin wallet
          const unrecoverablePools = allPools.filter((pool) => {
            const isVyFi = pool.exchange.toLowerCase().includes("vyfi");

            if (!isVyFi) {
              // Non-VyFi pools are always unrecoverable
              return true;
            }

            // For VyFi pools, check if we hold this specific LP token in admin wallet
            // If we don't have a recoverable LP token unit, all VyFi pools are unrecoverable
            if (!recoverableLpTokenUnit) {
              return true;
            }

            // VyFi pool is unrecoverable if its LP token doesn't match what we hold
            return pool.lpTokenUnit !== recoverableLpTokenUnit;
          });

          if (unrecoverablePools.length > 0) {
            // Calculate total ADA in unrecoverable pools
            // tokenB is null for ADA, so use tokenBLocked when tokenB is null/empty
            const totalUnrecoverableAda = unrecoverablePools.reduce(
              (sum, pool) => {
                const adaAmount =
                  !pool.tokenB || pool.tokenB === ""
                    ? pool.tokenBLocked
                    : pool.tokenALocked;
                return sum + adaAmount;
              },
              0,
            );

            // Only block if there's more than 10 ADA in unrecoverable pools
            const MIN_ADA_TO_BLOCK_TERMINATION = 10;

            if (totalUnrecoverableAda >= MIN_ADA_TO_BLOCK_TERMINATION) {
              const poolDetails = unrecoverablePools
                .map((pool) => {
                  const adaAmount =
                    !pool.tokenB || pool.tokenB === ""
                      ? pool.tokenBLocked
                      : pool.tokenALocked;
                  const vtAmount =
                    !pool.tokenB || pool.tokenB === ""
                      ? pool.tokenALocked
                      : pool.tokenBLocked;
                  return `${pool.exchange} (${adaAmount.toFixed(2)} ADA, ~${vtAmount.toFixed(0)} VT)`;
                })
                .join(", ");

              throw new BadRequestException(
                `Cannot initiate termination: Vault has ${totalUnrecoverableAda.toFixed(2)} ADA in unrecoverable liquidity pools. ` +
                  `Found on: ${poolDetails}. ` +
                  `${recoverableLpTokenUnit ? `Only the VyFi pool with LP token ${recoverableLpTokenUnit.slice(0, 16)}... can be automatically recovered.` : "No recoverable VyFi LP found."} ` +
                  `Please remove liquidity from ${unrecoverablePools.map((p) => p.exchange).join(", ")} before creating a termination proposal, ` +
                  `or create a marketplace proposal to remove LP tokens first.`,
              );
            } else {
              // Log warning but allow termination
              this.logger.warn(
                `Termination proposal for vault ${vault.id} has ${totalUnrecoverableAda.toFixed(2)} ADA in unrecoverable pools (below ${MIN_ADA_TO_BLOCK_TERMINATION} ADA threshold). ` +
                  `Pools: ${unrecoverablePools.map((p) => p.exchange).join(", ")}. Proceeding with termination.`,
              );
            }
          } else {
            this.logger.log(
              `Termination proposal validated: All ${allPools.length} LP pool(s) are recoverable. Safe to proceed.`,
            );
          }
        } catch (error) {
          // If it's already a BadRequestException (from our validation), re-throw it
          if (error instanceof BadRequestException) {
            throw error;
          }
          // For other errors (API failures, etc), log warning but don't block termination
          const errorMessage =
            error instanceof Error ? error.message : "Unknown error";
          this.logger.warn(
            `Failed to check LP pools for termination validation: ${errorMessage}. Proceeding with termination proposal.`,
          );
        }
        break;
      }

      case ProposalType.BURNING:
        if (createProposalReq.metadata) {
          proposal.metadata.burnAssets =
            createProposalReq.metadata.burnAssets || [];
        }
        break;

      case ProposalType.BUY_SELL: // Deprecated - use MARKETPLACE_ACTION instead
        if (createProposalReq.metadata) {
          // Prefer the canonical `marketplaceActions` field if present, otherwise fall back to
          // the legacy `buyingSellingOptions` field for backward compatibility.
          proposal.metadata.marketplaceActions =
            createProposalReq.metadata.marketplaceActions ??
            createProposalReq.metadata.buyingSellingOptions ??
            [];
          proposal.abstain = createProposalReq.metadata.abstain || false;

          for (const option of proposal.metadata.marketplaceActions) {
            const asset = await this.assetRepository.findOne({
              where: { id: option.assetId },
            });

            if (!asset) {
              throw new BadRequestException(
                `Asset with ID ${option.assetId} not found`,
              );
            }
          }
        }
        break;

      case ProposalType.MARKETPLACE_ACTION: {
        // Use direct marketplaceActions from request body
        const actions = createProposalReq.marketplaceActions || [];

        // EVM vaults: store actions directly — no Cardano asset DB lookups needed.
        if (vault.chain_type === ChainType.robinhood) {
          // Index vaults trade only through re-weights: a one-off swap moves the basket off its
          // weights, the next rebalance trades it back, and it bypasses the re-weight cap checks.
          // Closing an LP position is not a trade and stays allowed.
          if (
            vault.vault_archetype === VaultArchetype.index_weighted &&
            actions.some(
              (a) => (a as Record<string, any>)?.exec !== "CLOSE_POSITION",
            )
          ) {
            throw new BadRequestException(
              "Index vaults cannot create swap proposals. Change the basket with a re-weight proposal instead.",
            );
          }
          this.indexVaultService.assertMarketSwapOutputsAllowed(
            actions as Array<Record<string, any>>,
          );
          // Mainnet token trades run through the Uniswap swap adapter; refuse
          // any that cannot be routed now rather than after the vote.
          if (Number(vault.chain_id) === 4663) {
            await this.indexVaultService.assertMarketSwapsRoutable(
              vault,
              actions as Array<Record<string, any>>,
            );
          }
          proposal.metadata.marketplaceActions = actions;
          break;
        }

        // Validate that all actions use the same market (no mixing DexHunter and WayUp)
        const markets = new Set(actions.map((a) => a.market?.toLowerCase()));
        if (markets.size > 1) {
          throw new BadRequestException(
            "Cannot mix different markets in same proposal. Use either DexHunter or WayUp, not both.",
          );
        }

        const market = actions[0]?.market;

        // Pre-check (mainnet only): ensure treasury has enough ADA for WayUp BUY and OFFER operations
        if (this.isMainnet && market?.toLowerCase() === "wayup") {
          const buyActions = actions.filter((a) => a.exec === ExecType.BUY);
          const offerActions = actions.filter((a) => a.exec === ExecType.OFFER);

          const totalBuyAda = buyActions.reduce((sum, a) => {
            const maxPrice = a.price ? parseFloat(a.price) : 0;
            return sum + (isNaN(maxPrice) ? 0 : maxPrice);
          }, 0);

          const totalOfferAda = offerActions.reduce((sum, a) => {
            const offerPrice = a.price ? parseFloat(a.price) : 0;
            return sum + (isNaN(offerPrice) ? 0 : offerPrice);
          }, 0);

          const totalMaxAda = totalBuyAda + totalOfferAda;

          if (totalMaxAda > 0) {
            try {
              const balance =
                await this.treasuryWalletService.getTreasuryWalletBalance(
                  vaultId,
                );
              const adaBalance = balance.lovelace / 1_000_000;

              if (adaBalance < totalMaxAda) {
                throw new BadRequestException(
                  `Treasury wallet has insufficient ADA for this proposal. ` +
                    `Required up to ${totalMaxAda} ADA for WayUp buys/offers, available: ${adaBalance.toFixed(2)} ADA.`,
                );
              }
            } catch (error) {
              this.logger.error(
                `Failed to validate treasury balance for vault ${vaultId}: ${error.message}`,
                error.stack,
              );

              if (error instanceof BadRequestException) {
                throw error;
              }

              throw new BadRequestException(
                "Unable to validate treasury wallet balance for this proposal. Please try again later.",
              );
            }
          }
        }

        // For DexHunter, fetch all assets and aggregate by token to allow multi-asset swaps
        const assetsByToken = new Map<
          string,
          Array<
            Pick<
              Asset,
              | "id"
              | "status"
              | "type"
              | "policy_id"
              | "asset_id"
              | "quantity"
              | "name"
            >
          >
        >();

        if (market?.toLowerCase() === "dexhunter") {
          // Fetch all swappable FT assets (LOCKED in vault + EXTRACTED in treasury)
          const allFTs = await this.assetRepository.find({
            where: {
              vault: { id: vaultId },
              type: AssetType.FT,
              status: In([AssetStatus.LOCKED, AssetStatus.EXTRACTED]),
            },
            select: [
              "id",
              "status",
              "type",
              "policy_id",
              "asset_id",
              "quantity",
              "name",
            ],
          });

          // Group assets by token (policy_id + asset_id)
          allFTs.forEach((asset) => {
            const tokenKey = asset.policy_id + asset.asset_id;
            if (!assetsByToken.has(tokenKey)) {
              assetsByToken.set(tokenKey, []);
            }
            assetsByToken.get(tokenKey).push(asset);
          });
        }

        // Validate all assets exist and handle market-specific validation
        await Promise.all(
          actions.map(async (action) => {
            // BUY actions target external NFTs (not in our DB) — skip DB lookup, validate via WayUp API below
            if (action.exec === ExecType.BUY) {
              if (market?.toLowerCase() === "wayup") {
                const policyId =
                  action.assetId.length >= 56
                    ? action.assetId.slice(0, 56)
                    : action.assetId;

                const isWhitelisted = vault.assets_whitelist?.some(
                  (whitelistItem) => whitelistItem.policy_id === policyId,
                );

                if (!isWhitelisted) {
                  throw new BadRequestException(
                    `Policy ID ${policyId.substring(0, 6)}...${policyId.substring(policyId.length - 6)} is not whitelisted for this vault.`,
                  );
                }

                const collectionResponse =
                  await this.wayUpPricingService.getCollectionAssets({
                    policyId,
                    saleType: "listedOnly",
                    orderBy: "priceAsc",
                    term: action.assetName,
                    limit: 1,
                  });

                const exactAsset = collectionResponse.results?.[0];

                const displayName =
                  exactAsset?.name || action.assetName || action.assetId;

                if (!exactAsset?.listing) {
                  throw new BadRequestException(
                    `NFT ${displayName} is not available for purchase — no active listing found on WayUp.`,
                  );
                }

                const listingPriceAda = exactAsset.listing.price / 1_000_000;
                const maxPriceAda = action.price
                  ? parseFloat(action.price)
                  : null;

                if (maxPriceAda != null && listingPriceAda > maxPriceAda) {
                  throw new BadRequestException(
                    `NFT ${displayName} current listing price is ${listingPriceAda} ADA, ` +
                      `but proposal max price is ${maxPriceAda} ADA. Update the price or choose a different asset.`,
                  );
                }

                action.nftSnapshot = {
                  name: exactAsset.name,
                  image: exactAsset.image ?? null,
                  listingPriceAda,
                  policyId: exactAsset.policyId,
                  assetName: exactAsset.assetName,
                  collectionName: exactAsset.collection?.name ?? null,
                };
              }
              return;
            }

            // OFFER actions target external NFTs — validate policy whitelist and NFT existence via WayUp API
            if (action.exec === ExecType.OFFER) {
              if (market?.toLowerCase() === "wayup") {
                const policyId =
                  action.assetId.length >= 56
                    ? action.assetId.slice(0, 56)
                    : action.assetId;

                const isWhitelisted = vault.assets_whitelist?.some(
                  (whitelistItem) => whitelistItem.policy_id === policyId,
                );

                if (!isWhitelisted) {
                  throw new BadRequestException(
                    `Policy ID ${policyId.substring(0, 6)}...${policyId.substring(policyId.length - 6)} is not whitelisted for this vault.`,
                  );
                }

                if (
                  !action.price ||
                  isNaN(parseFloat(action.price)) ||
                  parseFloat(action.price) <= 0
                ) {
                  throw new BadRequestException(
                    `Offer price is required and must be greater than 0 for OFFER action on NFT ${action.assetName || action.assetId}.`,
                  );
                }

                const MIN_OFFER_PRICE_ADA = 5;
                if (parseFloat(action.price) < MIN_OFFER_PRICE_ADA) {
                  throw new BadRequestException(
                    `Minimum offer price is ${MIN_OFFER_PRICE_ADA} ADA for NFT ${action.assetName || action.assetId}.`,
                  );
                }

                // Query WayUp to confirm the NFT exists and resolve hex assetName for nftSnapshot
                // Unlike BUY, the NFT doesn't need to be listed — we can offer on any NFT in the collection
                const collectionResponse =
                  await this.wayUpPricingService.getCollectionAssets({
                    policyId,
                    term: action.assetName,
                    limit: 1,
                  });

                const exactAsset = collectionResponse.results?.[0];
                const displayName =
                  exactAsset?.name || action.assetName || action.assetId;

                if (!exactAsset) {
                  throw new BadRequestException(
                    `NFT ${displayName} was not found in collection ${policyId.substring(0, 8)}... on WayUp. Cannot place an offer.`,
                  );
                }

                const existingOfferedAsset = await this.assetRepository.findOne(
                  {
                    where: {
                      vault: { id: vaultId },
                      policy_id: exactAsset.policyId,
                      asset_id: exactAsset.assetName,
                      status: AssetStatus.OFFERED,
                      origin_type: AssetOriginType.OFFERED,
                      deleted: false,
                    },
                    select: ["id", "name"],
                  },
                );

                if (existingOfferedAsset) {
                  throw new BadRequestException(
                    `An active offer already exists in this vault for NFT ${displayName}. ` +
                      `Wait until the offer is accepted, cancelled, or removed before creating a new offer proposal.`,
                  );
                }

                const offerPriceAda = parseFloat(action.price);
                const currentListingPriceAda = exactAsset.listing
                  ? exactAsset.listing.price / 1_000_000
                  : null;

                action.nftSnapshot = {
                  name: exactAsset.name,
                  image: exactAsset.image ?? null,
                  listingPriceAda: currentListingPriceAda ?? offerPriceAda,
                  policyId: exactAsset.policyId,
                  assetName: exactAsset.assetName,
                  collectionName: exactAsset.collection?.name ?? null,
                };
              }
              return;
            }

            // CANCEL_OFFER actions cancel an existing vault offer (DB asset with OFFERED status)
            if (action.exec === ExecType.CANCEL_OFFER) {
              if (market?.toLowerCase() !== "wayup") {
                throw new BadRequestException(
                  "CANCEL_OFFER is only supported on WayUp marketplace",
                );
              }

              const offeredAsset = await this.assetRepository.findOne({
                where: {
                  id: action.assetId,
                  vault: { id: vaultId },
                  deleted: false,
                },
                select: [
                  "id",
                  "status",
                  "origin_type",
                  "type",
                  "policy_id",
                  "asset_id",
                  "quantity",
                  "name",
                  "image",
                  "metadata",
                  "listing_tx_hash",
                  "listing_price",
                  "floor_price",
                ],
              });

              if (!offeredAsset) {
                throw new BadRequestException(
                  `Asset with ID ${action.assetId} not found`,
                );
              }

              if (offeredAsset.type !== AssetType.NFT) {
                throw new BadRequestException(
                  `CANCEL_OFFER only supports NFT assets. Asset ${action.assetId} is not an NFT.`,
                );
              }

              if (offeredAsset.status !== AssetStatus.OFFERED) {
                throw new BadRequestException(
                  `Asset "${offeredAsset.name || action.assetId}" is not in OFFERED status. Only active offers can be cancelled.`,
                );
              }

              if (offeredAsset.origin_type !== AssetOriginType.OFFERED) {
                throw new BadRequestException(
                  `Asset "${offeredAsset.name || action.assetId}" is not an active vault offer. Only OFFERED-origin assets can be cancelled.`,
                );
              }

              if (!offeredAsset.listing_tx_hash) {
                throw new BadRequestException(
                  `Asset "${offeredAsset.name || action.assetId}" is missing offer transaction reference. Cannot create cancel-offer proposal.`,
                );
              }

              if (this.isMainnet) {
                const treasuryWallet =
                  await this.treasuryWalletService.getTreasuryWallet(vaultId);
                if (!treasuryWallet?.address) {
                  throw new BadRequestException(
                    "Treasury wallet is not configured for this vault. Cannot verify offer status on WayUp.",
                  );
                }

                try {
                  const offerState =
                    await this.wayUpPricingService.getVaultOfferMarketplaceState(
                      treasuryWallet.address,
                      offeredAsset.policy_id,
                      offeredAsset.asset_id,
                    );

                  if (offerState !== "active") {
                    const assetLabel = offeredAsset.name || action.assetId;
                    throw new BadRequestException(
                      this.wayUpPricingService.getOfferResolutionUserMessage(
                        offerState,
                        assetLabel,
                      ) + " Cancel-offer proposal cannot be created.",
                    );
                  }
                } catch (error) {
                  if (error instanceof BadRequestException) {
                    throw error;
                  }

                  const errorMessage =
                    error instanceof Error ? error.message : String(error);
                  this.logger.error(
                    `Failed to verify offer status on WayUp for asset ${offeredAsset.id}: ${errorMessage}`,
                    error instanceof Error ? error.stack : undefined,
                  );
                  throw new BadRequestException(
                    "Unable to verify offer status on WayUp. Please try again later.",
                  );
                }
              }

              const offerPriceAda = Number(
                offeredAsset.listing_price ?? offeredAsset.floor_price ?? 0,
              );

              action.nftSnapshot = {
                name:
                  offeredAsset.name ||
                  offeredAsset.metadata?.name ||
                  "Unknown NFT",
                image: offeredAsset.image ?? null,
                listingPriceAda: offerPriceAda,
                policyId: offeredAsset.policy_id,
                assetName: offeredAsset.asset_id,
                collectionName: null,
              };

              return;
            }

            const asset: Pick<
              Asset,
              | "id"
              | "status"
              | "type"
              | "policy_id"
              | "asset_id"
              | "quantity"
              | "name"
              | "listing_tx_hash"
            > = await this.assetRepository.findOne({
              where: { id: action.assetId },
              select: [
                "id",
                "status",
                "type",
                "policy_id",
                "asset_id",
                "quantity",
                "name",
                "listing_tx_hash",
              ],
            });

            if (!asset) {
              throw new BadRequestException(
                `Asset with ID ${action.assetId} not found`,
              );
            }

            // DexHunter swap validation (FT tokens only)
            if (market?.toLowerCase() === "dexhunter") {
              // Validate it's a fungible token
              if (asset.type !== AssetType.FT) {
                throw new BadRequestException(
                  `DexHunter swaps only support fungible tokens. Asset ${action.assetId} is not an FT.`,
                );
              }

              // Validate quantity against TOTAL available across all assets of this token
              const swapQuantity = parseFloat(action.quantity || "0");
              const tokenKey = asset.policy_id + asset.asset_id;
              const allTokenAssets = assetsByToken.get(tokenKey) || [];
              const totalAvailable = allTokenAssets.reduce(
                (sum, a) => sum + a.quantity,
                0,
              );

              if (swapQuantity <= 0 || swapQuantity > totalAvailable) {
                throw new BadRequestException(
                  `Invalid swap quantity for ${asset.name || "token"}. Requested: ${swapQuantity}, Available across all assets: ${totalAvailable}.`,
                );
              }

              // Validate that swap quantity is a valid combination of individual asset quantities
              // This ensures we can swap complete asset entries (no partial swaps within an asset)
              const individualQuantities = allTokenAssets.map(
                (a) => a.quantity,
              );
              const isValidCombination = this.isValidQuantityCombination(
                swapQuantity,
                individualQuantities,
              );

              if (!isValidCombination) {
                throw new BadRequestException(
                  `Invalid swap quantity for ${asset.name || "token"}. ` +
                    `Amount ${swapQuantity} is not a valid combination of available asset quantities. ` +
                    `Available individual amounts: [${individualQuantities.join(", ")}]. ` +
                    `Please select a quantity that equals a sum of one or more of these amounts.`,
                );
              }

              // Validate slippage
              const slippage = action.slippage || 0.5;
              if (slippage < 0.5 || slippage > 5) {
                throw new BadRequestException(
                  `Slippage must be between 0.5% and 5%. Got ${slippage}%`,
                );
              }

              // Validate that swap pool exists and amount is sufficient by calling estimate endpoint
              try {
                const tokenId = asset.policy_id + asset.asset_id;
                await this.dexHunterService.estimateSwap({
                  tokenIn: tokenId,
                  tokenOut: "ADA",
                  amountIn: swapQuantity,
                  slippage,
                });
                this.logger.log(
                  `Swap pool verified for ${action.assetId} with quantity ${swapQuantity}`,
                );
              } catch (error) {
                // Check if error is pool not found - could be no pool OR amount too low
                if (
                  error.message?.includes("pool_not_found") ||
                  error.message?.includes("not found")
                ) {
                  // Try with a high amount (1M tokens) to distinguish between "no pool" and "amount too low"
                  // This amount is high enough to exceed most minimums but reasonable for most pools
                  try {
                    const tokenId = asset.policy_id + asset.asset_id;
                    const testAmount = Math.min(1_000_000, asset.quantity); // Use 1M or available quantity, whichever is smaller
                    await this.dexHunterService.estimateSwap({
                      tokenIn: tokenId,
                      tokenOut: "ADA",
                      amountIn: testAmount,
                      slippage,
                    });
                    // If higher amount works, the issue is insufficient swap amount
                    throw new BadRequestException(
                      `Swap amount too low for token ${asset.policy_id.slice(0, 8)}...${asset.asset_id.slice(0, 8)}. ` +
                        `Quantity ${swapQuantity} is below the minimum liquidity threshold. ` +
                        `Try using the maximum available amount (${asset.quantity}) or check DexHunter for minimum swap requirements.`,
                    );
                  } catch (maxError) {
                    // If higher amount also fails, pool genuinely doesn't exist
                    if (maxError instanceof BadRequestException) {
                      throw maxError; // Re-throw our custom error
                    }
                    throw new BadRequestException(
                      `No liquidity pool available for token ${asset.policy_id.slice(0, 8)}...${asset.asset_id.slice(0, 8)}. ` +
                        `This token cannot be swapped via DexHunter.`,
                    );
                  }
                }
                // Re-throw other errors
                throw new BadRequestException(
                  `Failed to validate swap for ${action.assetId}: ${error.message}`,
                );
              }

              // Validate custom price if not using market price
              if (action.useMarketPrice === false) {
                const customPrice = action.customPriceAda;
                if (!customPrice || customPrice <= 0) {
                  throw new BadRequestException(
                    `Custom price must be greater than 0 when not using market price. Got ${customPrice}`,
                  );
                }
              }
            }
            // WayUp marketplace validation (NFTs)
            else if (market?.toLowerCase() === "wayup") {
              // Validate price is provided for SELL (LIST) actions
              if (action.exec === ExecType.SELL) {
                // For List sellType, price is REQUIRED
                // For Market sellType, price is optional (will use floor price if not provided)
                if (action.sellType === "List") {
                  const price = parseFloat(action.price || "0");
                  if (!action.price || isNaN(price) || price <= 0) {
                    throw new BadRequestException(
                      `Price is required for List sellType on asset ${action.assetId}. Please provide a valid price in ADA.`,
                    );
                  }
                  if (price < 5) {
                    throw new BadRequestException(
                      `Minimum listing price is 5 ADA. Asset ${action.assetId} has price ${price} ADA.`,
                    );
                  }
                } else if (action.sellType === "Market") {
                  // Market sellType allows no price (uses floor price) or custom price
                  if (action.price) {
                    const price = parseFloat(action.price);
                    if (isNaN(price) || price <= 0) {
                      throw new BadRequestException(
                        `Invalid price for Market sellType on asset ${action.assetId}. Price must be a positive number.`,
                      );
                    }
                    if (price < 5) {
                      throw new BadRequestException(
                        `Minimum listing price is 5 ADA. Asset ${action.assetId} has price ${price} ADA.`,
                      );
                    }
                  }
                  // If no price provided for Market, it will use floor price at execution
                }
              }

              // Validate new price is provided for UPDATE_LISTING actions
              if (action.exec === ExecType.UPDATE_LISTING) {
                const newPrice = parseFloat(action.newPrice || "0");
                if (!action.newPrice || isNaN(newPrice) || newPrice <= 0) {
                  throw new BadRequestException(
                    `New price is required for updating listing of asset ${action.assetId}. Please provide a valid new price in ADA.`,
                  );
                }
                if (newPrice < 5) {
                  throw new BadRequestException(
                    `Minimum listing price is 5 ADA. Asset ${action.assetId} has new price ${newPrice} ADA.`,
                  );
                }
              }

              // For UNLIST and UPDATE_LISTING, verify asset is currently listed
              if (
                action.exec === ExecType.UNLIST ||
                action.exec === ExecType.UPDATE_LISTING
              ) {
                if (asset.status !== "listed") {
                  throw new BadRequestException(
                    `Asset ${action.assetId} is not currently listed`,
                  );
                }
              }
            }
          }),
        );

        // For DexHunter swaps, resolve specific asset IDs needed for each action
        if (market?.toLowerCase() === "dexhunter") {
          for (const action of actions) {
            const asset = await this.assetRepository.findOne({
              where: { id: action.assetId },
              select: ["id", "policy_id", "asset_id", "quantity"],
            });

            // Get all assets for this token type
            const tokenKey = asset.policy_id + asset.asset_id;
            const allTokenAssets = assetsByToken.get(tokenKey) || [];

            // Sort by quantity descending (largest first) for greedy algorithm
            const sorted = [...allTokenAssets].sort(
              (a, b) => b.quantity - a.quantity,
            );

            // Resolve which specific assets to use
            const swapQuantity = parseFloat(action.quantity);
            const resolvedAssets = [];
            let remaining = swapQuantity;

            for (const record of sorted) {
              if (remaining <= 0) break;

              const takeAmount = Math.min(record.quantity, remaining);
              resolvedAssets.push({
                assetId: record.id,
                quantity: takeAmount,
              });
              remaining -= takeAmount;
            }

            // Store resolved assets in action metadata
            action.resolvedAssets = resolvedAssets;

            this.logger.log(
              `Resolved ${resolvedAssets.length} asset records for swap of ${swapQuantity} ${asset.policy_id}${asset.asset_id}`,
            );
          }
        }

        // Store only the action data, asset details will be fetched in getProposal
        proposal.metadata.marketplaceActions = actions;

        break;
      }

      case ProposalType.EXPANSION: {
        // Validate expansion fields
        const {
          expansionPolicyIds,
          expansionEvmAssets,
          expansionDuration,
          expansionNoLimit,
          expansionAssetMax,
          expansionNoMax,
          expansionPriceType,
          expansionLimitPrice,
        } = createProposalReq;

        // ── EVM expansion ────────────────────────────────────────────────────
        if (vault.chain_type === ChainType.robinhood) {
          if (!expansionEvmAssets || expansionEvmAssets.length === 0) {
            throw new BadRequestException(
              "At least one ERC-20/ERC-721 contract address must be selected for expansion",
            );
          }

          if (expansionNoLimit && expansionNoMax) {
            throw new BadRequestException(
              'At least one limit must be specified. You cannot have both "No Duration Limit" and "No Asset Max" enabled simultaneously.',
            );
          }
          if (
            !expansionNoLimit &&
            (!expansionDuration || expansionDuration <= 0)
          ) {
            throw new BadRequestException(
              'Expansion duration is required when "No Limit" is not selected',
            );
          }
          const minExpansionDurationEvm =
            this.systemSettingsService.minExpansionDuration;
          if (
            !expansionNoLimit &&
            expansionDuration < minExpansionDurationEvm
          ) {
            throw new BadRequestException(
              `Expansion duration must be at least ${minExpansionDurationEvm / 86400000} day(s). Provided: ${expansionDuration}ms`,
            );
          }
          if (
            !expansionNoMax &&
            (!expansionAssetMax || expansionAssetMax <= 0)
          ) {
            throw new BadRequestException(
              'Asset max is required when "No Max" is not selected',
            );
          }
          if (
            !expansionPriceType ||
            !["limit", "market"].includes(expansionPriceType)
          ) {
            throw new BadRequestException(
              'Price type must be either "limit" or "market"',
            );
          }
          if (expansionPriceType === "limit") {
            if (!expansionLimitPrice || expansionLimitPrice <= 0) {
              throw new BadRequestException(
                "Limit price is required when using limit pricing",
              );
            }
            const MAX_LIMIT_PRICE = 1_000_000;
            if (expansionLimitPrice > MAX_LIMIT_PRICE) {
              throw new BadRequestException(
                `Limit price cannot exceed ${MAX_LIMIT_PRICE.toLocaleString()} VT per asset.`,
              );
            }
          }
          if (expansionPriceType === "market") {
            const vaultForEvmCheck = await this.vaultRepository.findOne({
              where: { id: vaultId },
              select: ["contract_address", "name"],
            });
            if (!vaultForEvmCheck?.contract_address) {
              throw new BadRequestException(
                "Market pricing requires vault contract address to be set",
              );
            }
            try {
              // Verify a Uniswap pool exists for this vault's VT
              await this.uniswapQuoteService.quoteExactInput(
                vaultForEvmCheck.contract_address as `0x${string}`,
                "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", // native placeholder
                BigInt(1e12), // small test amount
                50,
              );
              this.logger.log(
                `EVM expansion market pricing validated: pool exists for vault ${vaultForEvmCheck.name}`,
              );
            } catch (error) {
              if (error instanceof BadRequestException) throw error;
              throw new BadRequestException(
                "Market pricing requires an active Uniswap pool for this vault token. " +
                  "No liquidity pool found on the Robinhood Chain. Please use limit pricing or create a pool first.",
              );
            }
          }

          proposal.metadata.expansion = {
            evmAssets: expansionEvmAssets.map((a) => ({
              contractAddress: a.contractAddress,
              label: a.label,
            })),
            duration: expansionNoLimit ? undefined : expansionDuration,
            noLimit: expansionNoLimit || false,
            assetMax: expansionNoMax ? undefined : expansionAssetMax,
            noMax: expansionNoMax || false,
            priceType: expansionPriceType,
            limitPrice:
              expansionPriceType === "limit" ? expansionLimitPrice : undefined,
            currentAssetCount: 0,
          };
          break;
        }

        // ── Cardano expansion ─────────────────────────────────────────────────
        if (!expansionPolicyIds || expansionPolicyIds.length === 0) {
          throw new BadRequestException(
            "At least one policy ID must be selected for expansion",
          );
        }

        const policyIdStrings = expansionPolicyIds.map((p) => p.policyId);
        const policyLabels = expansionPolicyIds.map(
          (p) => p.label ?? p.policyId,
        );

        // Validate policy IDs are whitelisted for this vault
        const whitelistedPolicies = await this.assetsWhitelistRepository.find({
          where: { vault: { id: vaultId } },
        });

        const whitelistedPolicyIds = whitelistedPolicies.map(
          (w) => w.policy_id,
        );

        for (const policyId of policyIdStrings) {
          if (!whitelistedPolicyIds.includes(policyId)) {
            throw new BadRequestException(
              `Policy ID ${policyId} is not whitelisted for this vault`,
            );
          }
        }

        // Validate that at least one limit is set (cannot have both noLimit and noMax true)
        if (expansionNoLimit && expansionNoMax) {
          throw new BadRequestException(
            'At least one limit must be specified. You cannot have both "No Duration Limit" and "No Asset Max" enabled simultaneously.',
          );
        }

        // Validate duration if no limit is not set
        if (
          !expansionNoLimit &&
          (!expansionDuration || expansionDuration <= 0)
        ) {
          throw new BadRequestException(
            'Expansion duration is required when "No Limit" is not selected',
          );
        }

        const minExpansionDuration =
          this.systemSettingsService.minExpansionDuration;
        if (!expansionNoLimit && expansionDuration < minExpansionDuration) {
          throw new BadRequestException(
            `Expansion duration must be at least ${minExpansionDuration / 86400000} day(s) (${minExpansionDuration}ms). Provided: ${expansionDuration}ms`,
          );
        }

        // Validate asset max if no max is not set
        if (!expansionNoMax && (!expansionAssetMax || expansionAssetMax <= 0)) {
          throw new BadRequestException(
            'Asset max is required when "No Max" is not selected',
          );
        }

        // Validate asset max is within reasonable limits
        const MAX_ASSET_LIMIT = 1_000_000_000_000; // 1 trillion
        if (!expansionNoMax && expansionAssetMax > MAX_ASSET_LIMIT) {
          throw new BadRequestException(
            `Asset max cannot exceed ${MAX_ASSET_LIMIT.toLocaleString()} (1 trillion). ` +
              `For NFTs, 1 million is typically sufficient. For FTs, consider if ${expansionAssetMax.toLocaleString()} is truly needed.`,
          );
        }

        // Validate price type
        if (
          !expansionPriceType ||
          !["limit", "market"].includes(expansionPriceType)
        ) {
          throw new BadRequestException(
            'Price type must be either "limit" or "market"',
          );
        }

        // Validate limit price if using limit pricing
        if (expansionPriceType === "limit") {
          if (!expansionLimitPrice || expansionLimitPrice <= 0) {
            throw new BadRequestException(
              "Limit price is required when using limit pricing",
            );
          }

          const MAX_LIMIT_PRICE = 1_000_000; // 1 million VT per asset
          if (expansionLimitPrice > MAX_LIMIT_PRICE) {
            throw new BadRequestException(
              `Limit price cannot exceed ${MAX_LIMIT_PRICE.toLocaleString()} VT per asset. ` +
                "Please set a reasonable price.",
            );
          }
        }

        // Validate market pricing requirements
        if (expansionPriceType === "market") {
          // Check if vault has FT token configured (required for market pricing)
          const vaultForLpCheck: Pick<
            Vault,
            "script_hash" | "asset_vault_name" | "name"
          > = await this.vaultRepository.findOne({
            where: { id: vaultId },
            select: ["script_hash", "asset_vault_name", "name"],
          });

          if (
            !vaultForLpCheck.script_hash ||
            !vaultForLpCheck.asset_vault_name
          ) {
            throw new BadRequestException(
              "Market pricing requires vault token configuration. Vault must have a Token ID",
            );
          }

          try {
            const liquidityCheck =
              await this.dexHunterPricingService.checkTokenLiquidity(
                `${vaultForLpCheck.script_hash}${vaultForLpCheck.asset_vault_name}`,
              );

            if (!liquidityCheck || !liquidityCheck.hasLiquidity) {
              throw new BadRequestException(
                "Market pricing requires an active Liquidity Pool. " +
                  "No LP found on any DEX (checked MinSwap, VyFi, SundaeSwap, Spectrum). " +
                  "Please use limit pricing or create an LP first.",
              );
            }

            if (
              liquidityCheck.totalAdaLiquidity <
              this.MIN_LP_ADA_FOR_MARKET_PRICING
            ) {
              const dexList = liquidityCheck.pools
                .map((p) => `${p.dex} (${p.adaAmount.toFixed(2)} ADA)`)
                .join(", ");
              throw new BadRequestException(
                `Market pricing requires LP TVL of at least ${this.MIN_LP_ADA_FOR_MARKET_PRICING.toLocaleString()} ADA across all DEXes. ` +
                  `Current total LP TVL: ${liquidityCheck.totalAdaLiquidity.toFixed(2)} ADA. ` +
                  `Found on: ${dexList}. ` +
                  "Please use limit pricing or wait for LP to accumulate more liquidity.",
              );
            }

            // Log success with DEX details
            const dexList = liquidityCheck.pools.map((p) => p.dex).join(", ");
            this.logger.log(
              `Expansion proposal validated: Vault ${vaultForLpCheck.name} has active LP on ${liquidityCheck.pools.length} DEX(es): ${dexList}. ` +
                `Total TVL: ${liquidityCheck.totalAdaLiquidity.toFixed(2)} ADA`,
            );
          } catch (error) {
            // If it's already a BadRequestException, re-throw it
            if (error instanceof BadRequestException) {
              throw error;
            }
            // For other errors (API failures, etc), log and throw a user-friendly error
            this.logger.error(
              `Error checking LP status for expansion proposal: ${error.message}`,
              error.stack,
            );
            throw new BadRequestException(
              "Unable to verify Liquidity Pool status. Please try again later or contact support.",
            );
          }
        }

        // Store expansion config in metadata
        proposal.metadata.expansion = {
          policyIds: policyIdStrings,
          labels: policyLabels,
          duration: expansionNoLimit ? undefined : expansionDuration,
          noLimit: expansionNoLimit || false,
          assetMax: expansionNoMax ? undefined : expansionAssetMax,
          noMax: expansionNoMax || false,
          priceType: expansionPriceType,
          limitPrice:
            expansionPriceType === "limit" ? expansionLimitPrice : undefined,
          currentAssetCount: 0,
        };

        break;
      }

      case ProposalType.ASSET_WHITELIST_UPDATE: {
        if (!vault.is_expandable_asset_whitelist) {
          throw new BadRequestException(
            "This vault does not allow expanding the asset whitelist. Only vaults marked as expandable can create asset whitelist update proposals.",
          );
        }

        const assetsWhitelist = createProposalReq.assetsWhitelist || [];

        if (assetsWhitelist.length === 0) {
          throw new BadRequestException(
            "Provide at least one asset to add. Asset whitelist update proposals require a non-empty assetsWhitelist array.",
          );
        }

        // Deduplicate by policyId only (matching the DB constraint: unique on vault + policy_id)
        const uniqueWhitelistItems = Array.from(
          new Map(
            assetsWhitelist.map((item) => [item.policyId, item]),
          ).values(),
        );

        const existingWhitelist = await this.assetsWhitelistRepository.find({
          where: { vault: { id: vaultId } },
          select: ["policy_id"],
        });

        if (existingWhitelist.length + uniqueWhitelistItems.length > 30) {
          throw new BadRequestException(
            `The vault whitelist cannot exceed 30 policies in total. This vault already has ${existingWhitelist.length}, and this proposal would add ${uniqueWhitelistItems.length}.`,
          );
        }

        const duplicatePolicyIds = uniqueWhitelistItems
          .map((item) => item.policyId)
          .filter((policyId) =>
            existingWhitelist.some((item) => item.policy_id === policyId),
          );

        if (duplicatePolicyIds.length > 0) {
          throw new BadRequestException(
            `Provided policy IDs are already on this vault's whitelist and cannot be added again.`,
          );
        }

        await this.ensureAssetWhitelistTokensAreVerified(uniqueWhitelistItems);

        const policyIds = uniqueWhitelistItems
          .map((item) => item.policyId)
          .filter(Boolean);
        const lpTokensData =
          policyIds.length > 0
            ? await this.tokenVerificationRepository.find({
                where: { policy_id: In(policyIds) },
                select: ["policy_id", "lp_pool_onchain_id", "is_lp_token"],
              })
            : [];
        const lpTokenMap = new Map(
          lpTokensData.map((lp) => [
            lp.policy_id,
            { onchainId: lp.lp_pool_onchain_id, isLp: lp.is_lp_token },
          ]),
        );

        for (const assetItem of uniqueWhitelistItems) {
          const lpData = lpTokenMap.get(assetItem.policyId);

          if (lpData?.isLp) {
            if (!lpData.onchainId) {
              throw new BadRequestException(
                `Policy ${assetItem.policyId} is registered as an LP token but has no lp_pool_onchain_id in token_verifications. ` +
                  "Add a valid on-chain pool ID for this token before it can be whitelisted.",
              );
            }
            assetItem.valuationMethod = AssetValuationMethod.LP_TOKEN_DYNAMIC;
          } else if (
            assetItem.valuationMethod === AssetValuationMethod.LP_TOKEN_DYNAMIC
          ) {
            throw new BadRequestException(
              `Policy ${assetItem.policyId} is not an LP token and cannot use the "lp_token_dynamic" valuation method. ` +
                "Mark it as an LP token in token_verifications, or choose a different valuation method.",
            );
          }
        }

        proposal.metadata.assetsWhitelist = uniqueWhitelistItems.map(
          (assetItem) => {
            const lpData = lpTokenMap.get(assetItem.policyId);
            const rawFallbackCollectionName =
              assetItem.collectionName ||
              assetItem.name ||
              assetItem.policyName ||
              null;
            const fallbackCollectionName = rawFallbackCollectionName
              ? rawFallbackCollectionName.slice(0, 255)
              : null;

            return {
              policyId: assetItem.policyId,
              assetName: assetItem.assetName,
              collectionName: fallbackCollectionName,
              valuationMethod:
                assetItem.valuationMethod || AssetValuationMethod.MARKET,
              customPriceAda: assetItem.customPriceAda ?? null,
              customPriceNativeWei: assetItem.customPriceNativeWei ?? null,
              lpPoolOnchainId: lpData?.onchainId || null,
            };
          },
        );

        break;
      }

      case ProposalType.ACQUIRE_EXPANSION: {
        // Validate acquire expansion fields
        const {
          acquireExpansionDuration,
          acquireExpansionNoLimit,
          acquireExpansionMaxAda,
          acquireExpansionNoMax,
          acquireExpansionPriceType,
          acquireExpansionLimitPrice,
        } = createProposalReq;

        // Validate vault allows acquire expansion
        const vaultForAcquireExpansionCheck: Pick<
          Vault,
          | "allow_acquire_expansion"
          | "script_hash"
          | "asset_vault_name"
          | "name"
          | "ft_token_decimals"
          | "contract_address"
        > = await this.vaultRepository.findOne({
          where: { id: vaultId },
          select: [
            "allow_acquire_expansion",
            "script_hash",
            "asset_vault_name",
            "name",
            "ft_token_decimals",
            "contract_address",
          ],
        });

        if (!vaultForAcquireExpansionCheck.allow_acquire_expansion) {
          throw new BadRequestException(
            "This vault does not allow acquire expansion proposals. Acquire expansion must be enabled during vault creation.",
          );
        }

        // Validate that at least one limit is set
        if (acquireExpansionNoLimit && acquireExpansionNoMax) {
          throw new BadRequestException(
            'At least one limit must be specified. You cannot have both "No Duration Limit" and "No Max ADA" enabled simultaneously.',
          );
        }

        // Validate duration if no limit is not set
        if (
          !acquireExpansionNoLimit &&
          (!acquireExpansionDuration || acquireExpansionDuration <= 0)
        ) {
          throw new BadRequestException(
            'Expansion duration is required when "No Limit" is not selected',
          );
        }

        // Validate minimum expansion duration (1 day)
        const minAcquireExpansionDuration =
          this.systemSettingsService.minExpansionDuration;
        if (
          !acquireExpansionNoLimit &&
          acquireExpansionDuration < minAcquireExpansionDuration
        ) {
          throw new BadRequestException(
            `Acquire expansion duration must be at least ${minAcquireExpansionDuration / 86400000} day(s) (${minAcquireExpansionDuration}ms). Provided: ${acquireExpansionDuration}ms`,
          );
        }

        // Validate max ADA if no max is not set
        if (
          !acquireExpansionNoMax &&
          (!acquireExpansionMaxAda || acquireExpansionMaxAda <= 0)
        ) {
          throw new BadRequestException(
            'Max ADA is required when "No Max" is not selected',
          );
        }

        // Validate price type
        if (
          !acquireExpansionPriceType ||
          !["limit", "market", "nav"].includes(acquireExpansionPriceType)
        ) {
          throw new BadRequestException(
            'Price type must be "limit", "market" or "nav"',
          );
        }
        // NAV pricing reads the index basket at close: Robinhood index vaults only.
        if (
          acquireExpansionPriceType === "nav" &&
          (vault.chain_type !== ChainType.robinhood ||
            vault.vault_archetype !== VaultArchetype.index_weighted)
        ) {
          throw new BadRequestException(
            "NAV pricing is only available for Robinhood index vaults.",
          );
        }

        // ── EVM acquire expansion ─────────────────────────────────────────────
        if (vault.chain_type === ChainType.robinhood) {
          // "No duration limit" would open the on-chain acquire window for a year. Every
          // Robinhood acquire expansion must end at a set time.
          if (acquireExpansionNoLimit) {
            throw new BadRequestException(
              'Acquire expansion on Robinhood vaults needs a duration. "No duration limit" is not available.',
            );
          }
          // One expansion can mint only a share of the VT supply, so "No Max" never meant unlimited
          // ETH. Every Robinhood acquire expansion states its ETH maximum, and the window closes
          // early once it is reached.
          if (
            acquireExpansionNoMax ||
            !acquireExpansionMaxAda ||
            acquireExpansionMaxAda <= 0
          ) {
            throw new BadRequestException(
              "Acquire expansion on Robinhood vaults needs a maximum ETH amount.",
            );
          }
          // Market price is not applied when an EVM acquire-expansion cycle is allocated: the
          // buyers would receive the vault's full VT supply again. Limit price only until it is.
          const maxEvmExpansionDuration =
            this.systemSettingsService.maxAcquireExpansionDurationEvm;
          if (acquireExpansionDuration > maxEvmExpansionDuration) {
            throw new BadRequestException(
              `Acquire expansion duration cannot exceed ${maxEvmExpansionDuration / 86400000} days on Robinhood vaults.`,
            );
          }
          // acquireExpansionMaxAda is stored in micro-units (ETH * 1e6) on Robinhood as well.
          const maxEvmExpansionEth =
            this.systemSettingsService.maxAcquireExpansionEth;
          if (
            !acquireExpansionNoMax &&
            acquireExpansionMaxAda > maxEvmExpansionEth * 1_000_000
          ) {
            throw new BadRequestException(
              `Maximum ETH for acquire expansion cannot exceed ${maxEvmExpansionEth.toLocaleString()} ETH.`,
            );
          }
          if (acquireExpansionPriceType === "market") {
            throw new BadRequestException(
              "Market price is not available for acquire expansion on Robinhood vaults yet. Use a fixed price.",
            );
          }
          if (acquireExpansionPriceType === "limit") {
            if (
              !acquireExpansionLimitPrice ||
              acquireExpansionLimitPrice <= 0
            ) {
              throw new BadRequestException(
                "Limit price is required when using limit pricing",
              );
            }
            const MAX_LIMIT_PRICE_EVM = 1_000_000_000;
            if (acquireExpansionLimitPrice > MAX_LIMIT_PRICE_EVM) {
              throw new BadRequestException(
                `Limit price cannot exceed ${MAX_LIMIT_PRICE_EVM.toLocaleString()} VT per 1 native unit.`,
              );
            }
          }
          if (vaultIsV13(vault)) {
            // V13 keeps an expansion that mints VT open for at least 24 h, whatever the duration.
            const minMs = Number(V13_MIN_EXPANSION_WINDOW_SEC) * 1000;
            if (acquireExpansionDuration < minMs) {
              throw new BadRequestException(
                "Acquire expansion on this vault must last at least 24 hours.",
              );
            }
            if (
              !acquireExpansionNoMax &&
              acquireExpansionPriceType === "limit" &&
              vault.contract_address
            ) {
              await this.assertAcquireExpansionFitsVtCap(
                vault.contract_address as `0x${string}`,
                Number(vaultForAcquireExpansionCheck.ft_token_decimals ?? 18),
                acquireExpansionMaxAda,
                acquireExpansionLimitPrice,
              );
            }
          }
          // Every round of a series reads the latest executed acquire-expansion proposal, so a
          // one-off expansion during a series would change the terms of the rounds after it.
          const activeSeries = await this.findActiveExpansionSchedule(vaultId);
          if (activeSeries) {
            throw new BadRequestException(
              'This vault has a recurring expansion running. Stop it with a "Stop recurring expansion" proposal first.',
            );
          }
          if (acquireExpansionPriceType === "nav") {
            // VT is sized at close; a round that raised more than the expansion cap allows would
            // be clamped and buyers would overpay. A maximum, checked against today's NAV with a
            // margin, keeps every round inside the cap.
            if (acquireExpansionNoMax || !acquireExpansionMaxAda) {
              throw new BadRequestException(
                "NAV pricing needs a maximum ETH per round.",
              );
            }
            const maxRaiseWei = await this.indexVaultService.maxNavRaiseWei(
              await this.indexVaultService.requireIndexVault(vaultId),
              8_000,
            );
            const maxWei =
              BigInt(Math.round(acquireExpansionMaxAda)) * 10n ** 12n;
            if (maxWei > maxRaiseWei) {
              throw new BadRequestException(
                `One round can raise at most about ${formatEther(maxRaiseWei)} ETH at the vault's current value. ` +
                  "Lower the maximum.",
              );
            }
          }
          const recurring = createProposalReq.acquireExpansionRecurring;
          if (recurring) {
            if (acquireExpansionPriceType !== "nav") {
              throw new BadRequestException(
                "A recurring expansion must use NAV pricing.",
              );
            }
            if (
              recurring.intervalHours * 3_600_000 <
              acquireExpansionDuration
            ) {
              throw new BadRequestException(
                "The time between rounds cannot be shorter than one round.",
              );
            }
          }
          proposal.metadata.acquireExpansion = {
            duration: acquireExpansionNoLimit
              ? undefined
              : acquireExpansionDuration,
            noLimit: acquireExpansionNoLimit || false,
            maxAda: acquireExpansionNoMax ? undefined : acquireExpansionMaxAda,
            noMax: acquireExpansionNoMax || false,
            priceType: acquireExpansionPriceType,
            limitPrice:
              acquireExpansionPriceType === "limit"
                ? acquireExpansionLimitPrice
                : undefined,
            currentAdaRaised: 0,
            ...(recurring
              ? {
                  recurring: {
                    intervalHours: recurring.intervalHours,
                    maxRounds: recurring.maxRounds ?? null,
                  },
                }
              : {}),
          };
          break;
        }

        // ── Cardano acquire expansion ─────────────────────────────────────────
        // Validate limit price if using limit pricing
        if (acquireExpansionPriceType === "limit") {
          if (!acquireExpansionLimitPrice || acquireExpansionLimitPrice <= 0) {
            throw new BadRequestException(
              "Limit price is required when using limit pricing",
            );
          }

          const MAX_LIMIT_PRICE = 1_000_000; // 1 million VT per 1 ADA
          if (acquireExpansionLimitPrice > MAX_LIMIT_PRICE) {
            throw new BadRequestException(
              `Limit price cannot exceed ${MAX_LIMIT_PRICE.toLocaleString()} VT per 1 ADA. ` +
                "Please set a reasonable price.",
            );
          }

          // Prevent multiplier = 0: on-chain multiplier = floor(limitPrice * 10^vtDecimals / 10^6)
          // Must be >= 1, meaning limitPrice >= 10^(6 - vtDecimals) (at least 1 raw VT per lovelace)
          const decimals = vaultForAcquireExpansionCheck.ft_token_decimals || 6;
          const minLimitPrice = Math.pow(10, 6 - decimals);
          if (acquireExpansionLimitPrice < minLimitPrice) {
            throw new BadRequestException(
              `Limit price too low: With ${decimals} decimals, minimum limit price is ${minLimitPrice} VT per 1 ADA. ` +
                `Current: ${acquireExpansionLimitPrice}. This would result in 0 tokens minted per lovelace.`,
            );
          }

          // Verify on-chain multiplier calculation won't be 0: floor(limitPrice * 10^decimals / 10^6)
          const testMultiplier = Math.floor(
            (acquireExpansionLimitPrice * Math.pow(10, decimals)) / 1_000_000,
          );
          if (testMultiplier === 0) {
            throw new BadRequestException(
              `Invalid limit price: Would result in 0 multiplier. ` +
                `With ${decimals} decimals, limit price must be at least ${minLimitPrice} VT per 1 ADA.`,
            );
          }
        }

        // Validate market pricing requirements
        if (acquireExpansionPriceType === "market") {
          // Check if vault has FT token configured (required for market pricing)
          if (
            !vaultForAcquireExpansionCheck.script_hash ||
            !vaultForAcquireExpansionCheck.asset_vault_name
          ) {
            throw new BadRequestException(
              "Market pricing requires vault token configuration. Vault must have a script_hash and asset_vault_name.",
            );
          }

          try {
            const liquidityCheck =
              await this.dexHunterPricingService.checkTokenLiquidity(
                `${vaultForAcquireExpansionCheck.script_hash}${vaultForAcquireExpansionCheck.asset_vault_name}`,
              );

            if (!liquidityCheck || !liquidityCheck.hasLiquidity) {
              throw new BadRequestException(
                "Market pricing requires an active Liquidity Pool. " +
                  "No LP found on any DEX (checked MinSwap, VyFi, SundaeSwap, Spectrum). " +
                  "Please use limit pricing or create an LP first.",
              );
            }

            // Check minimum liquidity (1000 ADA)
            const minLiquidityAda =
              MIN_LP_LIQUIDITY_FOR_MARKET_EXPANSION / 1_000_000;
            if (liquidityCheck.totalAdaLiquidity < minLiquidityAda) {
              const dexList = liquidityCheck.pools
                .map((p) => `${p.dex} (${p.adaAmount.toFixed(2)} ADA)`)
                .join(", ");
              throw new BadRequestException(
                `Market pricing requires LP TVL of at least ${minLiquidityAda.toLocaleString()} ADA across all DEXes. ` +
                  `Current total LP TVL: ${liquidityCheck.totalAdaLiquidity.toFixed(2)} ADA. ` +
                  `Found on: ${dexList}. ` +
                  "Please use limit pricing or wait for LP to accumulate more liquidity.",
              );
            }

            // Log success with DEX details
            const dexList = liquidityCheck.pools.map((p) => p.dex).join(", ");
            this.logger.log(
              `Acquire expansion proposal validated: Vault ${vaultForAcquireExpansionCheck.name} has active LP on ${liquidityCheck.pools.length} DEX(es): ${dexList}. ` +
                `Total TVL: ${liquidityCheck.totalAdaLiquidity.toFixed(2)} ADA`,
            );

            // Store market price snapshot for display
            const currentVtPrice =
              await this.dexHunterPricingService.getTokenPrice(
                `${vaultForAcquireExpansionCheck.script_hash}${vaultForAcquireExpansionCheck.asset_vault_name}`,
              );

            // Prevent multiplier = 0: on-chain multiplier = floor((1/vtPrice) * 10^decimals / 10^6)
            // Must be >= 1, meaning vtPrice <= 10^(decimals - 6) (at least 1 raw VT per lovelace)
            const decimals =
              vaultForAcquireExpansionCheck.ft_token_decimals || 6;
            const maxVtPrice = Math.pow(10, decimals - 6);
            if (currentVtPrice > maxVtPrice) {
              throw new BadRequestException(
                `Market price too high: With ${decimals} decimals, max VT price is ${maxVtPrice} ADA per VT. ` +
                  `Current market price: ${currentVtPrice.toFixed(6)} ADA per VT. This would result in 0 tokens minted per lovelace. ` +
                  "Please use limit pricing or wait for market price to decrease.",
              );
            }

            // Verify on-chain multiplier calculation won't be 0: floor((1/vtPrice) * 10^decimals / 10^6)
            const testMultiplier = Math.floor(
              ((1 / currentVtPrice) * Math.pow(10, decimals)) / 1_000_000,
            );
            if (testMultiplier === 0) {
              throw new BadRequestException(
                `Invalid market price: Would result in 0 multiplier. ` +
                  `With ${decimals} decimals, VT price must be at most ${maxVtPrice} ADA per VT. ` +
                  `Current: ${currentVtPrice.toFixed(6)} ADA per VT.`,
              );
            }

            // Store acquire expansion config in metadata
            proposal.metadata.acquireExpansion = {
              duration: acquireExpansionNoLimit
                ? undefined
                : acquireExpansionDuration,
              noLimit: acquireExpansionNoLimit || false,
              maxAda: acquireExpansionNoMax
                ? undefined
                : acquireExpansionMaxAda,
              noMax: acquireExpansionNoMax || false,
              priceType: acquireExpansionPriceType,
              limitPrice: undefined, // Market pricing doesn't use limit price
              currentAdaRaised: 0,
              marketPriceSnapshot: currentVtPrice, // Store for display purposes only
            };
          } catch (error) {
            // If it's already a BadRequestException, re-throw it
            if (error instanceof BadRequestException) {
              throw error;
            }
            // For other errors (API failures, etc), log and throw a user-friendly error
            this.logger.error(
              `Error checking LP status for acquire expansion proposal: ${error.message}`,
              error.stack,
            );
            throw new BadRequestException(
              "Unable to verify Liquidity Pool status. Please try again later or contact support.",
            );
          }
        } else {
          // Store acquire expansion config for limit pricing (no market price snapshot needed)
          proposal.metadata.acquireExpansion = {
            duration: acquireExpansionNoLimit
              ? undefined
              : acquireExpansionDuration,
            noLimit: acquireExpansionNoLimit || false,
            maxAda: acquireExpansionNoMax ? undefined : acquireExpansionMaxAda,
            noMax: acquireExpansionNoMax || false,
            priceType: acquireExpansionPriceType,
            limitPrice: acquireExpansionLimitPrice, // Limit pricing uses the configured limit price
            currentAdaRaised: 0,
          };
        }

        break;
      }

      case ProposalType.STOP_RECURRING_EXPANSION: {
        if (vault.chain_type !== ChainType.robinhood) {
          throw new BadRequestException(
            "Recurring expansions exist only on Robinhood vaults",
          );
        }
        const series = await this.findActiveExpansionSchedule(vaultId);
        if (!series) {
          throw new BadRequestException(
            "This vault has no recurring expansion to stop.",
          );
        }
        proposal.metadata.stopRecurringExpansion = { scheduleId: series.id };
        break;
      }

      case ProposalType.INDEX_REWEIGHT: {
        const reweight = createProposalReq.indexReweight;
        if (vault.chain_type !== ChainType.robinhood) {
          throw new BadRequestException(
            "Index re-weight proposals are only available on Robinhood vaults",
          );
        }
        if (!reweight?.targets?.length) {
          throw new BadRequestException(
            "A re-weight proposal needs the new target basket",
          );
        }

        const indexVault =
          await this.indexVaultService.requireIndexVault(vaultId);
        const openReweight = await this.findOpenReweight(vaultId);
        if (openReweight) {
          throw new BadRequestException(
            `Only one re-weight proposal can be open at a time. Wait for "${openReweight.title}" to finish.`,
          );
        }

        // Resolved now, not at execution: holders vote on exact assets and
        // decimals, and a basket the adapter cannot trade is rejected up front.
        const targets = await this.indexVaultService.resolveBasket(
          reweight.targets,
          indexVault,
        );

        const current = indexVault.index_config;
        const schedule = this.indexVaultService.resolveSchedule(
          {
            autoRebalance: reweight.autoRebalance,
            rebalanceCadenceDays: reweight.rebalanceCadenceDays,
          },
          current,
        );
        const weightsKey = (
          list: { assetAddress: string; weightBps: number }[],
        ): string =>
          list
            .map((t) => `${t.assetAddress.toLowerCase()}:${t.weightBps}`)
            .sort()
            .join(",");
        const weightsUnchanged =
          !!current &&
          current.reserveBps === reweight.reserveBps &&
          weightsKey(current.targets) === weightsKey(targets);
        const scheduleUnchanged =
          schedule.autoRebalance === (current?.autoRebalance ?? false) &&
          schedule.rebalanceCadenceDays ===
            (current?.rebalanceCadenceDays ?? null);
        if (weightsUnchanged && scheduleUnchanged) {
          throw new BadRequestException(
            "This proposal does not change the basket or the rebalance schedule",
          );
        }

        // A re-weight that would make no trade (every needed leg below the minimum trade or
        // unfunded) only changes stored weights, and nothing re-trades later — reject it.
        // Only "within tolerance" is a legitimate no-trade outcome. A schedule-only
        // proposal trades nothing by design, so it skips the check.
        if (!weightsUnchanged) {
          await this.indexVaultService.assertReweightTrades(
            vaultId,
            reweight.targets,
            reweight.reserveBps,
          );
        }
        proposal.metadata.indexReweight = {
          targets,
          reserveBps: reweight.reserveBps,
          previousTargets: current?.targets ?? [],
          previousReserveBps: current?.reserveBps ?? null,
          autoRebalance: schedule.autoRebalance,
          rebalanceCadenceDays: schedule.rebalanceCadenceDays,
          previousAutoRebalance: current?.autoRebalance ?? false,
          previousRebalanceCadenceDays: current?.rebalanceCadenceDays ?? null,
          scheduleOnly: weightsUnchanged,
        };
        break;
      }
    }

    // Check if governance fee is required for this proposal type.
    // Cardano fees are lovelace and built server-side; EVM fees are wei and paid
    // by the user's own wallet as a native transfer (see EvmGovernanceFeeService).
    // marketplace_action proposals are charged per NFT (one fee unit per marketplace action).
    // BUY_SELL is the deprecated predecessor of MARKETPLACE_ACTION and shares the same fee rate,
    // so it's scaled the same way, reading its actions from the legacy metadata location.
    let feeQuantity = 1;
    if (createProposalReq.type === ProposalType.MARKETPLACE_ACTION) {
      feeQuantity = Math.max(
        createProposalReq.marketplaceActions?.length || 0,
        1,
      );
    } else if (createProposalReq.type === ProposalType.BUY_SELL) {
      const legacyActions =
        createProposalReq.metadata?.marketplaceActions ??
        createProposalReq.metadata?.buyingSellingOptions ??
        [];
      feeQuantity = Math.max(legacyActions.length || 0, 1);
    }
    const isEvmVault = vault.chain_type === ChainType.robinhood;
    // Per-item scaling applies to Cardano only: the EVM payment is built from the flat
    // per-type fee (buildProposalFeePayment) and verified against it.
    const feeAmount = isEvmVault
      ? this.evmGovernanceFeeService
          .getProposalFeeWei(createProposalReq.type)
          .toString()
      : this.governanceFeeService.getProposalFee(
          createProposalReq.type,
          feeQuantity,
        );
    const requiresPayment = isEvmVault
      ? BigInt(feeAmount as string) > 0n
      : (feeAmount as number) > 0;

    // If payment is required, set status to UNPAID and clear dates
    // Store original duration and start date in metadata so we can set correct dates after payment
    if (requiresPayment) {
      proposal.status = ProposalStatus.UNPAID;
      proposal.metadata._pendingPayment = {
        duration: createProposalReq.duration,
        originalStartDate: startDate.toISOString(),
        feeAmount,
        chain: isEvmVault ? "evm" : "cardano",
        ...(isEvmVault
          ? { feeRecipient: this.evmGovernanceFeeService.feeRecipient }
          : {}),
      };
      proposal.startDate = null;
      proposal.endDate = null;
    }

    await this.proposalRepository.save(proposal);

    // If payment is required, build fee transaction and return WITHOUT emitting events
    // Events will be emitted when user submits payment via submitProposalFeePayment
    if (requiresPayment) {
      try {
        const createdProposal = {
          id: proposal.id,
          vaultId,
          title: proposal.title,
          description: proposal.description,
          creatorId: userId,
          status: proposal.status,
          createdAt: proposal.createdAt,
          endDate: proposal.endDate,
        };

        // EVM: nothing to pre-build. Hand the wallet the transfer parameters and
        // let it broadcast; we verify the resulting hash in submitProposalFeePayment.
        if (isEvmVault) {
          const evmPayment =
            this.evmGovernanceFeeService.buildProposalFeePayment(
              createProposalReq.type,
            );
          // requiresPayment already established fee > 0, so this is defensive only.
          if (!evmPayment) {
            throw new Error(
              "EVM governance fee payment parameters could not be built",
            );
          }
          return {
            success: true,
            message: "Proposal created. Please complete payment to activate.",
            proposal: createdProposal,
            requiresPayment: true,
            evmPayment,
            feeAmount: evmPayment.feeAmount,
          };
        }

        const feeTransaction =
          await this.governanceFeeService.buildProposalFeeTransaction({
            userAddress: user.address,
            proposalType: createProposalReq.type,
            vaultId,
            quantity: feeQuantity,
          });

        return {
          success: true,
          message: "Proposal created. Please complete payment to activate.",
          proposal: createdProposal,
          requiresPayment: true,
          presignedTx: feeTransaction.presignedTx,
          feeAmount: feeTransaction.feeAmount,
        };
      } catch (error) {
        // If fee transaction build fails, delete the proposal and throw error
        await this.proposalRepository.remove(proposal);
        this.logger.error(
          `Failed to build governance fee transaction: ${error.message}`,
          error.stack,
        );
        throw new InternalServerErrorException(
          `Failed to build governance fee transaction: ${error.message}`,
        );
      }
    }

    // No payment required - emit all events to schedule and notify
    // 1. proposal.created - triggers scheduling in governance-execution service
    this.eventEmitter.emit("proposal.created", {
      proposalId: proposal.id,
      startDate: proposal.startDate,
      endDate: proposal.endDate,
      status: proposal.status,
    });

    // 2. governance.proposal_created - sends notifications
    this.eventEmitter.emit("governance.proposal_created", {
      address: user.address,
      vaultId: vault.id,
      proposalId: proposal.id,
      vaultName: vault.name,
      proposalName: proposal.title,
      creatorId: proposal.creatorId,
    });

    // Note: Reward event for governance proposals is emitted in activateProposal()
    // (only ACTIVE proposals count toward governance participation)

    return {
      success: true,
      message: "Proposal created successfully",
      proposal: {
        id: proposal.id,
        vaultId,
        title: proposal.title,
        description: proposal.description,
        creatorId: userId,
        status: proposal.status,
        createdAt: proposal.createdAt,
        endDate: proposal.endDate,
      },
    };
  }

  async getProposals(
    vaultId: string,
    page: number = 1,
    limit: number = 10,
    userId?: string,
  ): Promise<PaginatedResponseDto<GetProposalsResItem>> {
    const vaultExists = await this.vaultRepository.exists({
      where: { id: vaultId },
    });

    if (!vaultExists) {
      throw new NotFoundException("Vault not found");
    }

    // Exclude UNPAID proposals from public list (they're awaiting payment)
    const [proposals, total] = await this.proposalRepository.findAndCount({
      where: {
        vaultId,
        status: Not(ProposalStatus.UNPAID),
      },
      order: { createdAt: "DESC" },
      skip: (page - 1) * limit,
      take: limit,
    });

    // The list must show the same "you voted" state as the detail view, which matches votes by
    // the user's address. One query for the whole page instead of one per proposal.
    const userVotes = new Map<string, VoteType>();
    const snapshotsWithPower = new Set<string>();
    if (userId && proposals.length) {
      const user = await this.userRepository.findOne({
        where: { id: userId },
        select: ["id", "address"],
      });
      if (user?.address) {
        const rows = await this.voteRepository
          .createQueryBuilder("vote")
          .select("vote.proposalId", "proposalId")
          .addSelect("vote.vote", "vote")
          .where("vote.proposalId IN (:...ids)", {
            ids: proposals.map((p) => p.id),
          })
          .andWhere("LOWER(vote.voterAddress) = :voterAddress", {
            voterAddress: this.normalizeAddress(user.address),
          })
          .getRawMany<{ proposalId: string; vote: VoteType }>();
        rows.forEach((row) => userVotes.set(row.proposalId, row.vote));

        // Snapshots where this user has voting power (same rule as the detail view's canVote:
        // address + LP balances, keys compared lowercased). Computed in Postgres so the balance
        // JSON never leaves the DB. Only active proposals the user hasn't voted on need it.
        const activeSnapshotIds = [
          ...new Set(
            proposals
              .filter(
                (p) =>
                  p.status === ProposalStatus.ACTIVE &&
                  !userVotes.has(p.id) &&
                  p.snapshotId,
              )
              .map((p) => p.snapshotId),
          ),
        ];
        if (activeSnapshotIds.length) {
          const powerOf = (column: string): string =>
            `COALESCE(CASE WHEN jsonb_typeof(${column}) = 'object' ` +
            `THEN (SELECT SUM(e.value::numeric) FROM jsonb_each_text(${column}) e WHERE LOWER(e.key) = :addr) END, 0)`;
          try {
            const powerRows = await this.snapshotRepository
              .createQueryBuilder("s")
              .select("s.id", "id")
              .where("s.id IN (:...ids)", { ids: activeSnapshotIds })
              .andWhere(
                `(${powerOf("s.address_balances")} + ${powerOf("s.lp_balances")}) > 0`,
                {
                  addr: this.normalizeAddress(user.address).toLowerCase(),
                },
              )
              .getRawMany<{ id: string }>();
            powerRows.forEach((row) => snapshotsWithPower.add(row.id));
          } catch (error) {
            this.logger.warn(
              `Proposal list voting-power lookup failed: ${(error as Error)?.message}`,
            );
          }
        }
      }
    }

    // Vote tallies + snapshot voting power for the whole page in 2 aggregate queries
    // (previously 3 queries per proposal, each pulling the full snapshot JSON into Node).
    const voteSummary = await this.getProposalListVoteSummary(
      proposals.filter((p) => p.status !== ProposalStatus.UPCOMING),
    );

    // Process each proposal to add vote information
    const items = await Promise.all(
      proposals.map(async (proposal) => {
        const baseProposal = {
          id: proposal.id,
          title: proposal.title,
          description: proposal.description,
          proposalType: proposal.proposalType,
          creatorId: proposal.creatorId,
          status: proposal.status,
          createdAt: proposal.createdAt,
          startDate: proposal.startDate
            ? proposal.startDate.toISOString()
            : null,
          endDate: proposal.endDate ? proposal.endDate.toISOString() : null,
          abstain: proposal.abstain,
          selectedVote: userVotes.get(proposal.id) ?? null,
          // Same meaning as the detail view: active, not voted yet, and voting power at the snapshot.
          canVote:
            proposal.status === ProposalStatus.ACTIVE &&
            (!proposal.endDate || new Date() <= proposal.endDate) &&
            !userVotes.has(proposal.id) &&
            snapshotsWithPower.has(proposal.snapshotId),
          executionError: proposal.metadata?.executionError?.userFriendlyMessage
            ? proposal.metadata.executionError.userFriendlyMessage
            : proposal.metadata?.executionError?.message,
        };

        if (proposal.status === ProposalStatus.UPCOMING) {
          return baseProposal;
        }

        const totalVotingPower = voteSummary?.totalPowerBySnapshot.get(
          proposal.snapshotId,
        );
        if (totalVotingPower === undefined) {
          // Summary unavailable (query failed) or snapshot missing — same fallback as before
          return baseProposal;
        }

        const tally = voteSummary.talliesByProposal.get(proposal.id);
        const now = new Date();
        const syntheticVotes = (
          [
            [VoteType.YES, tally?.yes ?? 0n],
            [VoteType.NO, tally?.no ?? 0n],
            [VoteType.ABSTAIN, tally?.abstain ?? 0n],
          ] as const
        ).map(([vote, weight]) => ({
          id: vote,
          voterAddress: "",
          voteWeight: weight.toString(),
          vote,
          timestamp: now,
        }));
        const voteResult = this.voteCountingService.calculateResult(
          syntheticVotes,
          0,
          0,
          totalVotingPower,
        );

        return {
          ...baseProposal,
          votes: {
            yes: voteResult.yesVotePercent,
            no: voteResult.noVotePercent,
            abstain: proposal.abstain ? voteResult.abstainVotePercent : 0,
          },
        };
      }),
    );

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Aggregated vote data for the proposals list. Sums are computed in Postgres so the
   * (potentially large) snapshot balance JSON never leaves the DB. Total voting power matches
   * voting-power.util `totalVotingPower`: sum of addressBalances + lpBalances values.
   * Returns null if the queries fail, so the caller degrades to proposals without vote %.
   */
  private async getProposalListVoteSummary(proposals: Proposal[]): Promise<{
    talliesByProposal: Map<
      string,
      { yes: bigint; no: bigint; abstain: bigint }
    >;
    totalPowerBySnapshot: Map<string, bigint>;
  } | null> {
    const talliesByProposal = new Map<
      string,
      { yes: bigint; no: bigint; abstain: bigint }
    >();
    const totalPowerBySnapshot = new Map<string, bigint>();
    if (proposals.length === 0)
      return { talliesByProposal, totalPowerBySnapshot };

    try {
      const sumJsonObject = (column: string): string =>
        `COALESCE(CASE WHEN jsonb_typeof(${column}) = 'object' ` +
        `THEN (SELECT SUM(value::numeric) FROM jsonb_each_text(${column})) END, 0)`;

      const [voteRows, snapshotRows] = await Promise.all([
        this.voteRepository
          .createQueryBuilder("vote")
          .select("vote.proposalId", "proposalId")
          .addSelect("vote.vote", "vote")
          .addSelect("SUM(CAST(vote.vote_weight AS numeric))::text", "weight")
          .where("vote.proposalId IN (:...ids)", {
            ids: proposals.map((p) => p.id),
          })
          .groupBy("vote.proposalId")
          .addGroupBy("vote.vote")
          .getRawMany<{ proposalId: string; vote: VoteType; weight: string }>(),
        this.snapshotRepository
          .createQueryBuilder("s")
          .select("s.id", "id")
          .addSelect(
            `(${sumJsonObject("s.address_balances")} + ${sumJsonObject("s.lp_balances")})::text`,
            "total",
          )
          .where("s.id IN (:...ids)", {
            ids: [...new Set(proposals.map((p) => p.snapshotId))],
          })
          .getRawMany<{ id: string; total: string }>(),
      ]);

      for (const row of voteRows) {
        const tally = talliesByProposal.get(row.proposalId) ?? {
          yes: 0n,
          no: 0n,
          abstain: 0n,
        };
        const weight = BigInt(row.weight ?? "0");
        if (row.vote === VoteType.YES) tally.yes += weight;
        else if (row.vote === VoteType.NO) tally.no += weight;
        else if (row.vote === VoteType.ABSTAIN) tally.abstain += weight;
        talliesByProposal.set(row.proposalId, tally);
      }
      for (const row of snapshotRows) {
        totalPowerBySnapshot.set(row.id, BigInt(row.total ?? "0"));
      }

      return { talliesByProposal, totalPowerBySnapshot };
    } catch (error) {
      this.logger.error(
        `Error fetching vote summary for proposals list: ${error.message}`,
        error.stack,
      );
      return null;
    }
  }

  /**
   * The swap each Robinhood market action ran, keyed by action index: matched by its operation id,
   * which is derived from (vault, proposal, action index), so swaps recorded before
   * `metadata.proposalId` existed are found too.
   */
  private async getEvmSwapExecutions(
    proposal: Proposal,
  ): Promise<Map<number, EvmSwapExecution>> {
    const actions: any[] = proposal.metadata?.marketplaceActions ?? [];
    const out = new Map<number, EvmSwapExecution>();
    if (!actions.some((a) => a?.market === "Uniswap" && a?.inputAsset))
      return out;

    const indexByOperationId = new Map<string, number>();
    actions.forEach((_, i) =>
      indexByOperationId.set(
        buildOperationId(proposal.vaultId, proposal.id, i).toLowerCase(),
        i,
      ),
    );
    const txs = await this.transactionRepository
      .createQueryBuilder("tx")
      .where("tx.vault_id = :vaultId", { vaultId: proposal.vaultId })
      .andWhere("tx.type = :type", { type: TransactionType.evmSwap })
      .andWhere(`LOWER(tx.metadata->>'operationId') IN (:...ids)`, {
        ids: [...indexByOperationId.keys()],
      })
      .orderBy("tx.created_at", "ASC")
      .getMany();

    for (const tx of txs) {
      const m: any = tx.metadata ?? {};
      const index = indexByOperationId.get(
        String(m.operationId ?? "").toLowerCase(),
      );
      if (index === undefined) continue;
      // A later attempt of the same action (after a failed broadcast) replaces an earlier one.
      out.set(index, {
        status: tx.status,
        txHash: tx.tx_hash ?? null,
        amountIn: m.amountIn ?? null,
        amountOut: m.grossOut ?? null,
        fee: m.fee ?? null,
        assetInSymbol: m.assetInSymbol ?? null,
        assetInDecimals: m.assetInDecimals ?? null,
        assetOutSymbol: m.assetOutSymbol ?? null,
        assetOutDecimals: m.assetOutDecimals ?? null,
        executedAt: tx.updated_at ?? tx.created_at,
      });
    }
    return out;
  }

  async getProposal(
    proposalId: string,
    userId: string,
  ): Promise<GetProposalDetailRes> {
    const proposal = await this.proposalRepository.findOne({
      where: { id: proposalId },
      relations: ["vault", "snapshot"],
      select: {
        vault: {
          id: true,
          name: true,
          vault_token_ticker: true,
          vault_status: true,
          // The client branches on this to pick the chain's fee and payment
          // path, so it must be selected — without it every vault reads as
          // Cardano and EVM voting fees can never be paid.
          chain_type: true,
          vault_archetype: true,
          contract_address: true,
          termination_type: true,
          termination_metadata: true,
        },
      },
    });

    if (!proposal) {
      throw new NotFoundException("Proposal not found");
    }

    // Parallelize independent queries for better performance
    const [user, proposer, { votes, totals }] = await Promise.all([
      this.userRepository.findOne({
        where: { id: userId },
        select: ["id", "address"],
      }),
      this.userRepository.findOne({
        where: { id: proposal.creatorId },
        select: ["id", "address"],
      }),
      this.getVotes(proposalId),
    ]);

    // Calculate voting eligibility
    let canVote = false;
    let selectedVote: VoteType | null = null;

    try {
      const isActive =
        proposal.status === ProposalStatus.ACTIVE &&
        proposal.endDate &&
        new Date() <= proposal.endDate;

      if (user?.address && proposal.snapshot) {
        const normalizedUserAddress = this.normalizeAddress(user.address);
        const voteWeight =
          votingBalances(proposal.snapshot).get(
            normalizedUserAddress.toLowerCase(),
          ) ?? 0n;
        const hasVotingPower = voteWeight > 0n;

        const existingVote = await this.voteRepository
          .createQueryBuilder("vote")
          .select("vote.vote", "vote")
          .where("vote.proposalId = :proposalId", { proposalId })
          .andWhere("LOWER(vote.voterAddress) = :voterAddress", {
            voterAddress: normalizedUserAddress,
          })
          .getRawOne<{ vote: VoteType }>();

        if (existingVote) {
          selectedVote = existingVote.vote;
        } else {
          canVote = isActive && hasVotingPower;
        }
      }
    } catch (error) {
      this.logger.error(
        `Error checking voting eligibility for user ${userId} on proposal ${proposalId}: ${error.message}`,
      );
    }

    // Consolidate all asset IDs from metadata
    const allAssetIds = new Set<string>();
    const burnAssetIds = proposal.metadata?.burnAssets || [];
    const fungibleTokenIds =
      proposal.metadata?.fungibleTokens?.map((ft) => ft.id) || [];
    const nonFungibleTokenIds =
      proposal.metadata?.nonFungibleTokens?.map((nft) => nft.id) || [];
    const marketplaceActionIds =
      proposal.metadata?.marketplaceActions
        ?.filter((ma) => ma.exec !== ExecType.BUY && ma.exec !== ExecType.OFFER)
        .map((ma) => ma.assetId) || [];

    [
      ...burnAssetIds,
      ...fungibleTokenIds,
      ...nonFungibleTokenIds,
      ...marketplaceActionIds,
    ].forEach((id) => {
      // Skip empty strings and EVM addresses — only DB UUIDs are valid here.
      if (
        id &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          id,
        )
      ) {
        allAssetIds.add(id);
      }
    });

    // Fetch all assets in a single query
    const allAssets =
      allAssetIds.size > 0
        ? await this.assetRepository.find({
            where: { id: In(Array.from(allAssetIds)) },
            select: [
              "id",
              "policy_id",
              "asset_id",
              "type",
              "quantity",
              "image",
              "name",
              "metadata",
              "floor_price",
              "dex_price",
              "listing_price",
              "status",
            ],
          })
        : [];

    // Create asset lookup map for O(1) access
    const assetMap = new Map(allAssets.map((asset) => [asset.id, asset]));

    // Transform assets using direct properties and imageUrl getter
    const burnAssetsWithNames = burnAssetIds
      .map((id) => assetMap.get(id))
      .filter(Boolean)
      .map((asset) => ({
        id: asset.id,
        name: asset.name || asset.metadata?.name || "Unknown Asset",
        imageUrl: asset.image,
        policyId: asset.policy_id,
        assetId: asset.asset_id,
        type: asset.type,
        quantity: asset.quantity,
      }));

    // Get distribution info for DISTRIBUTION proposals
    const distributionLovelaceAmount =
      proposal.metadata?.distributionLovelaceAmount || null;
    let distributionInfo = null;

    if (
      proposal.proposalType === ProposalType.DISTRIBUTION &&
      distributionLovelaceAmount
    ) {
      // Calculate distribution info from snapshot
      const snapshot = proposal.snapshot;
      if (snapshot?.addressBalances) {
        const totalLovelace = BigInt(distributionLovelaceAmount);
        const minAdaPerRecipient = BigInt(2_000_000); // 2 ADA minimum

        // Calculate total VT supply and eligible holders
        const totalVtSupply = Object.values(snapshot.addressBalances).reduce(
          (sum, balance) => sum + BigInt(balance as string),
          BigInt(0),
        );

        let eligibleHolders = 0;

        for (const balance of Object.values(snapshot.addressBalances)) {
          const vtBalance = BigInt(balance as string);
          if (vtBalance === BigInt(0)) continue;

          // Calculate proportional share
          const share = (totalLovelace * vtBalance) / totalVtSupply;
          if (share >= minAdaPerRecipient) {
            eligibleHolders++;
          }
        }

        const totalHolders = Object.values(snapshot.addressBalances).filter(
          (b) => BigInt(b as string) > BigInt(0),
        ).length;
        const skippedHolders = totalHolders - eligibleHolders;

        // Calculate average ADA per eligible holder
        const avgLovelacePerHolder =
          eligibleHolders > 0 ? Number(totalLovelace) / eligibleHolders : 0;

        distributionInfo = {
          totalAdaAmount: Number(totalLovelace) / 1_000_000,
          totalHolders,
          eligibleHolders,
          skippedHolders,
          avgAdaPerHolder: avgLovelacePerHolder / 1_000_000,
          minAdaPerRecipient: Number(minAdaPerRecipient) / 1_000_000,
        };
      }
    }

    const amountMap = new Map(
      proposal.metadata?.fungibleTokens?.map((ft) => [ft.id, ft.amount]) || [],
    );
    const fungibleTokensWithNames = fungibleTokenIds
      .map((id) => assetMap.get(id))
      .filter(Boolean)
      .map((asset) => ({
        id: asset.id,
        name: asset.name || asset.metadata?.name || "Unknown Asset",
        imageUrl: asset.image,
        policyId: asset.policy_id,
        assetId: asset.asset_id,
        type: asset.type,
        quantity: asset.quantity,
        amount: amountMap.get(asset.id),
      }));

    const marketMap = new Map(
      proposal.metadata?.nonFungibleTokens?.map((nft) => [
        nft.id,
        nft.market,
      ]) || [],
    );
    const nonFungibleTokensWithNames = nonFungibleTokenIds
      .map((id) => assetMap.get(id))
      .filter(Boolean)
      .map((asset) => ({
        id: asset.id,
        name: asset.name || asset.metadata?.name || "Unknown Asset",
        imageUrl: asset.image,
        policyId: asset.policy_id,
        assetId: asset.asset_id,
        type: asset.type,
        quantity: asset.quantity,
        market: marketMap.get(asset.id),
      }));

    // Transform marketplace actions with enriched asset data and WayUp URLs
    // For DexHunter swaps, combine quantities by token (policy_id + asset_id)
    const swapExecutions = await this.getEvmSwapExecutions(proposal);
    const marketplaceActions = (
      proposal.metadata?.marketplaceActions || []
    ).map((action, index) => {
      // Robinhood swaps: no catalogue asset, but the swap this action ran (if it ran).
      if (action.market === "Uniswap" && action.inputAsset) {
        return { ...action, execution: swapExecutions.get(index) ?? null };
      }

      const isBuy = action.exec === ExecType.BUY;
      const isOffer = action.exec === ExecType.OFFER;
      const isCancelOffer = action.exec === ExecType.CANCEL_OFFER;
      const isSwapAction =
        action.slippage !== undefined ||
        action.market?.toLowerCase() === "dexhunter";

      if (isBuy || isOffer || isCancelOffer) {
        let wayupUrl: string | undefined;
        if (!isSwapAction && action.nftSnapshot) {
          wayupUrl = `https://www.wayup.io/collection/${action.nftSnapshot.policyId}/asset/${action.nftSnapshot.assetName}?tab=activity`;
        }

        const cleanId = action.nftSnapshot?.image
          ?.split("/")
          .pop()
          ?.split("?")[0];
        const assetImg = cleanId ? ipfsGatewayUrl(cleanId) : undefined;

        return {
          ...action,
          assetName: action.nftSnapshot?.name ?? action.assetId,
          assetImg,
          assetPrice: action.nftSnapshot?.listingPriceAda ?? 0,
          listingPrice: null,
          assetStatus: null,
          wayupUrl,
        };
      }

      // Handling internal assets (those that exist in the database)
      const asset = assetMap.get(action.assetId);

      let wayupUrl: string | undefined;
      if (!isSwapAction && asset?.policy_id && asset?.asset_id) {
        wayupUrl = `https://www.wayup.io/collection/${asset.policy_id}/asset/${asset.asset_id}?tab=activity`;
      }

      return {
        ...action,
        assetName: asset?.name || asset?.metadata?.name || "Unknown Asset",
        assetImg: asset?.image,
        assetPrice: asset?.floor_price || asset?.dex_price || 0,
        listingPrice: asset?.listing_price,
        assetStatus: asset?.status,
        wayupUrl,
      };
    });

    // Get distribution status for DISTRIBUTION proposals that have started execution
    let distributionStatus = null;
    if (
      proposal.proposalType === ProposalType.DISTRIBUTION &&
      proposal.metadata?.distribution &&
      (proposal.status === ProposalStatus.PASSED ||
        proposal.status === ProposalStatus.EXECUTED)
    ) {
      try {
        const status =
          await this.distributionService.getDistributionStatus(proposalId);
        distributionStatus = {
          status: status.status,
          totalBatches: status.totalBatches,
          completedBatches: status.completedBatches,
          failedBatches: status.failedBatches,
          pendingRetry: status.pendingRetry,
          totalDistributed: status.totalDistributed,
          totalRecipients: proposal.metadata.distribution.totalRecipients || 0,
          batches: status.batches.map((b) => ({
            batchId: b.batchId,
            batchNumber: b.batchNumber,
            totalBatches: b.totalBatches,
            recipientCount: b.recipientCount,
            lovelaceAmount: b.lovelaceAmount,
            status: b.status,
            txHash: b.txHash,
            retryCount: b.retryCount,
            error: b.error,
          })),
        };
      } catch (error) {
        this.logger.warn(
          `Failed to get distribution status for proposal ${proposalId}: ${error.message}`,
        );
      }
    }

    // Extract execution error from metadata if present
    const executionError = proposal.metadata?.executionError
      ? {
          message: proposal.metadata.executionError.message,
          timestamp: proposal.metadata.executionError.timestamp,
          errorCode: proposal.metadata.executionError.errorCode,
          userFriendlyMessage:
            proposal.metadata.executionError.userFriendlyMessage,
        }
      : undefined;

    // Calculate vote percentages
    let votePercentages = null;
    try {
      const voteResult = this.voteCountingService.calculateResult(
        votes,
        0,
        0,
        BigInt(totals.totalVotingPower),
      );
      votePercentages = {
        yes: voteResult.yesVotePercent,
        no: voteResult.noVotePercent,
        abstain: proposal.abstain ? voteResult.abstainVotePercent : 0,
      };
    } catch (error) {
      this.logger.error(
        `Error calculating vote percentages for proposal ${proposal.id}: ${error.message}`,
        error.stack,
      );
    }

    // Map proposal entity to DTO with only needed fields
    const proposalDto = {
      id: proposal.id,
      title: proposal.title,
      description: proposal.description,
      status: proposal.status,
      proposalType: proposal.proposalType,
      ipfsHash: proposal.ipfsHash,
      externalLink: proposal.externalLink,
      startDate: proposal.startDate,
      endDate: proposal.endDate,
      executionDate: proposal.executionDate,
      terminationDate: proposal.terminationDate,
      abstain: proposal.abstain,
      snapshotId: proposal.snapshotId,
      vaultId: proposal.vaultId,
      creatorId: proposal.creatorId,
      createdAt: proposal.createdAt,
      metadata: proposal.metadata,
      executionError,
      votes: votePercentages,
      vault: proposal.vault
        ? {
            id: proposal.vault.id,
            name: proposal.vault.name,
            vault_token_ticker: proposal.vault.vault_token_ticker,
            vault_status: proposal.vault.vault_status,
            chainType: proposal.vault.chain_type,
            vaultArchetype: proposal.vault.vault_archetype,
            contractAddress: proposal.vault.contract_address,
            termination_type: proposal.vault.termination_type,
            terminationMetadata: proposal.vault.termination_metadata, // Includes status, txHashes, etc.
          }
        : undefined,
    };

    // V13 EVM distributions open after a delay and can be cancelled before that.
    let evmDistributionTiming: V13DistributionTiming | undefined;
    const evmDistributionId =
      proposal.metadata?.evmDistribution?.distributionId;
    if (
      proposal.proposalType === ProposalType.DISTRIBUTION &&
      evmDistributionId &&
      proposal.vault?.contract_address &&
      vaultIsV13(proposal.vault)
    ) {
      evmDistributionTiming = await readV13DistributionTiming(
        this.evmContractReader.publicClient,
        proposal.vault.contract_address,
        BigInt(evmDistributionId),
      ).catch((err) => {
        this.logger.warn(
          `V13 distribution timing for proposal ${proposalId}: ${(err as Error).message}`,
        );
        return undefined;
      });
    }

    const evmMeta = proposal.metadata?.evmDistribution;
    const evmDistribution =
      proposal.proposalType === ProposalType.DISTRIBUTION &&
      proposal.vault?.chain_type === ChainType.robinhood
        ? {
            asset:
              evmMeta?.asset ??
              proposal.metadata?.distributionAsset ??
              ZERO_ADDRESS,
            // Requested pot before the fee; `netPot` is what holders share once opened.
            requestedAmount: proposal.metadata?.distributionAmount ?? null,
            netPot: evmMeta?.netPot ?? null,
            openTxHash: evmMeta?.txHash ?? null,
            payouts: evmMeta?.payouts ?? [],
            paidOutAt: evmMeta?.autoClaimCompletedAt ?? null,
          }
        : undefined;

    const response = {
      proposal: proposalDto,
      evmDistributionTiming,
      evmDistribution,
      votes,
      totals,
      canVote,
      selectedVote,
      proposer,
      burnAssets: burnAssetsWithNames,
      distributionLovelaceAmount,
      distributionInfo,
      distributionStatus,
      fungibleTokens: fungibleTokensWithNames,
      nonFungibleTokens: nonFungibleTokensWithNames,
      marketplaceActions,
    };

    return plainToInstance(GetProposalDetailRes, response, {
      excludeExtraneousValues: true,
    });
  }

  async vote(
    proposalId: string,
    voteReq: VoteReq,
    userId: string,
  ): Promise<VoteRes> {
    const proposal = await this.proposalRepository.findOne({
      where: { id: proposalId },
      relations: ["vault"],
    });

    if (!proposal) {
      throw new NotFoundException("Proposal not found");
    }

    if (proposal.status !== ProposalStatus.ACTIVE) {
      throw new BadRequestException(
        "Voting is only allowed on active proposals",
      );
    }

    if (!proposal.endDate || new Date() > proposal.endDate) {
      throw new BadRequestException("Voting period has ended");
    }

    if (!proposal.abstain && voteReq.vote === VoteType.ABSTAIN) {
      throw new BadRequestException(
        "Abstain option is not allowed for this proposal",
      );
    }

    // H-4: the voter is the authenticated user and the address they log in with, never the
    // address from the request body (that let one user vote many times under different addresses).
    const voter = await this.userRepository.findOne({
      where: { id: userId },
      select: ["id", "address"],
    });
    if (!voter?.address) {
      throw new BadRequestException("User has no wallet address");
    }
    const normalizedVoterAddress = this.normalizeAddress(voter.address);

    // One vote per user and per address on a proposal
    const existingVote = await this.voteRepository
      .createQueryBuilder("vote")
      .where("vote.proposalId = :proposalId", { proposalId })
      .andWhere(
        new Brackets((qb) => {
          qb.where("vote.voterId = :userId", { userId }).orWhere(
            "LOWER(vote.voterAddress) = :voterAddress",
            {
              voterAddress: normalizedVoterAddress,
            },
          );
        }),
      )
      .getExists();

    if (existingVote) {
      throw new BadRequestException(
        "Address has already voted on this proposal",
      );
    }

    // Weigh the vote by the proposal's own snapshot on every chain, so VT moved after the
    // proposal was created (or a newer daily snapshot) cannot vote a second time.
    const voteWeight = await this.getVotingPower(
      proposal.vaultId,
      userId,
      "vote",
      proposal.snapshotId,
    );

    // Collect the voting fee before the vote is recorded. Nothing linked a vote
    // to a payment before this: the fee builder existed but vote() never checked
    // it, so voting was effectively free on both chains.
    await this.collectVotingFee(
      proposal,
      voteReq,
      userId,
      normalizedVoterAddress,
    );

    const vote = this.voteRepository.create({
      proposalId,
      snapshotId: proposal.snapshotId,
      voterId: userId,
      voterAddress: normalizedVoterAddress,
      voteWeight,
      vote: voteReq.vote,
    });

    await this.voteRepository.save(vote);

    // Index reward event for governance vote
    // Await for durability, but don't fail the main operation
    try {
      await this.rewardEventProducer.indexEvent({
        walletAddress: normalizedVoterAddress,
        vaultId: proposal.vaultId,
        eventType: RewardActivityType.GOVERNANCE_VOTE,
        units: 1,
        metadata: { proposal_id: proposalId, vote_type: voteReq.vote },
        idempotencyKey: `governance_vote:${vote.id}`,
      });
    } catch (rewardEventError) {
      // Log but don't throw - main operation already succeeded
      const errorMsg =
        rewardEventError instanceof Error
          ? rewardEventError.message
          : String(rewardEventError);
      const errorStack =
        rewardEventError instanceof Error ? rewardEventError.stack : undefined;
      this.logger.error(
        `Vote ${vote.id} recorded successfully, but reward event indexing failed: ${errorMsg}`,
        errorStack,
      );
    }

    return {
      success: true,
      message: "Vote recorded successfully",
      vote: {
        id: vote.id,
        proposalId,
        voterId: userId,
        voterAddress: normalizedVoterAddress,
        voteWeight,
        vote: voteReq.vote,
        timestamp: vote.timestamp,
      },
    };
  }

  /**
   * Charge the voting fee, if one is configured for the proposal's chain.
   *
   * Cardano hands us a signed transaction to submit; EVM hands us the hash of a
   * transfer the wallet already broadcast, which we verify. Either way the
   * payment is recorded as a `governance_vote_fee` transaction and any failure
   * throws, so the caller never records a vote that was not paid for.
   *
   * No-ops when the fee is zero, which is the default — voting stays free
   * until an admin sets a fee.
   */
  private async collectVotingFee(
    proposal: Proposal,
    voteReq: VoteReq,
    userId: string,
    voterAddress: string,
  ): Promise<void> {
    const isEvmVault = proposal.vault?.chain_type === ChainType.robinhood;
    const feeAmount = isEvmVault
      ? this.evmGovernanceFeeService.getVotingFeeWei().toString()
      : this.governanceFeeService.getVotingFee();

    const feeIsZero = isEvmVault
      ? BigInt(feeAmount as string) === 0n
      : (feeAmount as number) <= 0;
    if (feeIsZero) return;

    const paidAt = new Date().toISOString();
    const metadata = {
      kind: "governance_vote_fee",
      proposalId: proposal.id,
      voterAddress,
      paidAt,
      feeAmount,
    };

    let txHash: string;
    if (isEvmVault) {
      if (!voteReq.feeTxHash) {
        throw new BadRequestException(
          "feeTxHash is required — this proposal charges a voting fee",
        );
      }
      // Verify before writing anything. Unlike proposal creation there is no
      // row to clean up, so a failure here simply rejects the vote.
      const verified = await this.evmGovernanceFeeService.verifyFeePayment({
        txHash: voteReq.feeTxHash,
        expectedFrom: voterAddress,
        expectedValue: BigInt(feeAmount as string),
      });
      txHash = verified.txHash;
    } else {
      if (!voteReq.feeTransaction) {
        throw new BadRequestException(
          "feeTransaction is required — this proposal charges a voting fee",
        );
      }
      this.governanceFeeService.assertPaysAdmin(
        voteReq.feeTransaction,
        feeAmount as number,
      );
      const result = await this.blockchainService.submitTransaction({
        transaction: voteReq.feeTransaction,
        signatures: voteReq.feeSignatures || [],
      });
      if (!result.txHash) {
        throw new BadRequestException(
          "Failed to submit voting fee transaction: no transaction hash returned",
        );
      }
      txHash = result.txHash;
    }

    const feeTx = await this.transactionsService.createTransaction({
      vault_id: proposal.vaultId,
      type: TransactionType.payment,
      assets: [],
      amount: feeAmount,
      userId,
      metadata,
    });

    // The payment already succeeded on chain, so a DB hiccup here must not
    // block the vote — log it and let the row be reconciled later.
    try {
      await this.transactionsService.updateTransactionHash(feeTx.id, txHash, {
        ...metadata,
        paymentTxHash: txHash,
      });
    } catch (dbError) {
      this.logger.error(
        `Voting fee paid (txHash: ${txHash}) but DB update failed for proposal ${proposal.id}: ${dbError?.message || dbError}`,
        dbError?.stack,
      );
    }

    this.logger.log(
      `Collected voting fee ${txHash} for proposal ${proposal.id} from ${voterAddress}`,
    );
  }

  /**
   * Submit governance fee payment transaction and activate proposal
   * Takes signed transaction, submits to blockchain, and activates the proposal
   * Only the proposal creator can submit the fee payment
   */
  async submitProposalFeePayment(
    proposalId: string,
    payment: { transaction?: string; signatures?: string[]; txHash?: string },
    userId: string,
  ): Promise<{ success: boolean; message: string; txHash: string }> {
    // Fetch proposal to validate
    const proposal = await this.proposalRepository.findOne({
      where: { id: proposalId },
      relations: ["vault", "creator"],
    });

    if (!proposal) {
      throw new NotFoundException("Proposal not found");
    }

    // Verify that the authenticated user is the proposal creator
    if (proposal.creatorId !== userId) {
      throw new ForbiddenException(
        "Only the proposal creator can submit fee payment",
      );
    }

    if (proposal.status !== ProposalStatus.UNPAID) {
      throw new BadRequestException(
        `Proposal is not in UNPAID status. Current status: ${proposal.status}`,
      );
    }

    // Re-check the one-open-re-weight invariant before the fee is taken: the
    // proposal may have been created while nothing else was open, and another
    // re-weight may have gone live since. Checked ahead of payment verification
    // so the caller is refused before anything of theirs is consumed.
    if (proposal.proposalType === ProposalType.INDEX_REWEIGHT) {
      const openReweight = await this.findOpenReweight(proposal.vaultId);
      if (openReweight && openReweight.id !== proposalId) {
        throw new BadRequestException(
          `Another re-weight proposal ("${openReweight.title}") is already open for this vault. ` +
            "Delete this proposal or wait for that one to finish.",
        );
      }
    }

    // Get pending payment metadata
    const pendingPayment = proposal.metadata?._pendingPayment;
    if (!pendingPayment) {
      throw new InternalServerErrorException(
        "Proposal missing pending payment metadata",
      );
    }

    // Legacy UNPAID rows predate the `chain` marker and are all Cardano.
    const isEvmPayment =
      pendingPayment.chain === "evm" ||
      proposal.vault?.chain_type === ChainType.robinhood;

    // EVM: the user already broadcast the transfer, so verify it up front —
    // before any state is mutated and before a fee Transaction row exists.
    // A definitive rejection deletes the UNPAID proposal (mirroring the Cardano
    // submit-failure branch); a not-yet-visible transaction does NOT, because
    // the user may have paid and simply be ahead of our RPC.
    let verifiedEvmTxHash: string | undefined;
    if (isEvmPayment) {
      if (!payment.txHash) {
        throw new BadRequestException(
          "txHash is required to pay the governance fee for an EVM vault",
        );
      }
      try {
        const verified = await this.evmGovernanceFeeService.verifyFeePayment({
          txHash: payment.txHash,
          expectedFrom: proposal.creator.address,
          expectedValue: BigInt(pendingPayment.feeAmount),
          expectedTo: pendingPayment.feeRecipient,
        });
        verifiedEvmTxHash = verified.txHash;
      } catch (error) {
        if (error instanceof FeePaymentNotVisibleError) {
          // Keep the proposal UNPAID so the same hash can be retried, and record
          // the hash: the user may well have paid, and without this the payment
          // would be invisible to both a retry and to support.
          proposal.metadata._pendingPayment = {
            ...pendingPayment,
            submittedTxHash: payment.txHash,
            submittedAt: new Date().toISOString(),
          };
          try {
            await this.proposalRepository.save(proposal);
          } catch (saveError) {
            this.logger.error(
              `Failed to record pending fee hash for proposal ${proposalId}: ${saveError.message}`,
            );
          }
          this.logger.warn(
            `Governance fee for proposal ${proposalId} not yet visible: ${error.message}`,
          );
          throw new BadRequestException(
            `${error.message}. Please retry once the transaction is confirmed.`,
          );
        }
        this.logger.error(
          `Governance fee verification failed for proposal ${proposalId}: ${error.message}`,
        );
        try {
          await this.proposalRepository.remove(proposal);
          this.logger.warn(
            `Deleted UNPAID proposal ${proposalId} after failed fee verification`,
          );
        } catch (deleteError) {
          this.logger.error(
            `Failed to delete UNPAID proposal ${proposalId}: ${deleteError.message}`,
          );
        }
        throw error;
      }
    } else if (!payment.transaction) {
      throw new BadRequestException(
        "transaction is required to pay the governance fee for a Cardano vault",
      );
    }

    // Voting starts at the user's intended start date, or at payment if that date has passed:
    // a late payment must not eat into the voting duration the proposal was created with.
    const now = new Date();
    const intendedStart = new Date(pendingPayment.originalStartDate);
    const startDate = intendedStart > now ? intendedStart : now;
    const endDate = new Date(startDate.getTime() + pendingPayment.duration);

    // Future start → UPCOMING; otherwise voting is open from now → ACTIVE
    if (now >= startDate) {
      proposal.status = ProposalStatus.ACTIVE;
    } else {
      proposal.status = ProposalStatus.UPCOMING;
    }
    proposal.startDate = startDate;
    proposal.endDate = endDate;

    // Persist the user-paid governance fee transaction in DB
    // so we can refund it later without relying on proposal.metadata.
    const feeTx = await this.transactionsService.createTransaction({
      vault_id: proposal.vault.id,
      type: TransactionType.payment,
      assets: [],
      amount: pendingPayment.feeAmount,
      userId: proposal.creatorId,
      metadata: {
        kind: "governance_creation_fee",
        proposalId,
        paidAt: now.toISOString(),
        feeAmount: pendingPayment.feeAmount,
      },
    });

    // Submit transaction to blockchain (Cardano). EVM payments are already
    // on chain and were verified above, so there is nothing to submit.
    let txHash: string;
    try {
      if (isEvmPayment) {
        txHash = verifiedEvmTxHash;
        this.logger.log(
          `Verified governance fee transaction: ${txHash} for proposal ${proposalId}`,
        );
      } else {
        this.governanceFeeService.assertPaysAdmin(
          payment.transaction,
          Number(pendingPayment.feeAmount),
        );
        const result = await this.blockchainService.submitTransaction({
          transaction: payment.transaction,
          signatures: payment.signatures || [],
        });

        if (!result.txHash) {
          throw new Error(
            "No transaction hash returned from blockchain submission",
          );
        }

        txHash = result.txHash;
        this.logger.log(
          `Submitted governance fee transaction: ${txHash} for proposal ${proposalId}`,
        );
      }
    } catch (error) {
      const errorMsg = error?.message || error?.toString() || "Unknown error";
      this.logger.error(
        `Failed to submit governance fee transaction: ${errorMsg}`,
        error?.stack,
      );

      // Mark DB record as failed (transaction was rejected by chain)
      try {
        await this.transactionsService.updateTransactionStatusById(
          feeTx.id,
          TransactionStatus.failed,
        );
      } catch (statusError) {
        this.logger.error(
          `Failed to mark fee tx DB record as failed: ${statusError.message}`,
          statusError,
        );
      }

      // Delete the UNPAID proposal if blockchain submission fails
      try {
        await this.proposalRepository.remove(proposal);
        this.logger.warn(
          `Deleted UNPAID proposal ${proposalId} after failed transaction submission`,
        );
      } catch (deleteError) {
        this.logger.error(
          `Failed to delete UNPAID proposal ${proposalId}: ${deleteError.message}`,
        );
      }

      throw new BadRequestException(
        `Failed to submit transaction: ${errorMsg}`,
      );
    }

    // Update DB record with txHash (separate from submission, since payment has succeeded on-chain)
    // If this fails, the payment is still valid - we just need to retry the DB update
    try {
      await this.transactionsService.updateTransactionHash(feeTx.id, txHash, {
        kind: "governance_creation_fee",
        proposalId,
        paidAt: now.toISOString(),
        feeAmount: pendingPayment.feeAmount,
        paymentTxHash: txHash,
      });
    } catch (dbError) {
      this.logger.error(
        `Governance fee payment succeeded (txHash: ${txHash}), but DB update failed for proposal ${proposalId}: ${dbError?.message || dbError}`,
        dbError?.stack,
      );
    }

    // Clear pending payment metadata and store payment txHash for reward tracking
    delete proposal.metadata._pendingPayment;
    (proposal.metadata as any).paymentTxHash = txHash;

    await this.proposalRepository.save(proposal);

    // Index reward event for proposal creation ONLY if proposal is ACTIVE
    // UPCOMING proposals will be rewarded later in activateProposal (can still be deleted)
    if (proposal.status === ProposalStatus.ACTIVE) {
      // Await for durability, but don't fail the main operation
      try {
        await this.rewardEventProducer.indexEvent({
          walletAddress: proposal.creator.address,
          vaultId: proposal.vault.id,
          eventType: RewardActivityType.GOVERNANCE_PROPOSAL,
          txHash,
          units: 1,
          metadata: {
            proposal_id: proposalId,
            proposal_type: proposal.proposalType,
          },
          idempotencyKey: `governance_proposal:${proposal.id}`,
        });
      } catch (rewardEventError) {
        // Log but don't throw - main operation already succeeded
        const errorMsg =
          rewardEventError instanceof Error
            ? rewardEventError.message
            : String(rewardEventError);
        const errorStack =
          rewardEventError instanceof Error
            ? rewardEventError.stack
            : undefined;
        this.logger.error(
          `Proposal ${proposalId} activated successfully, but reward event indexing failed: ${errorMsg}`,
          errorStack,
        );
      }
    }

    // Emit all events after payment is confirmed (same as non-payment flow)
    // 1. proposal.created - triggers scheduling in governance-execution service
    this.eventEmitter.emit("proposal.created", {
      proposalId: proposal.id,
      startDate: proposal.startDate,
      endDate: proposal.endDate,
      status: proposal.status,
    });

    // 2. governance.proposal_created - sends notifications
    this.eventEmitter.emit("governance.proposal_created", {
      address: proposal.creator.address,
      vaultId: proposal.vault.id,
      proposalId: proposal.id,
      vaultName: proposal.vault.name,
      proposalName: proposal.title,
      creatorId: proposal.creatorId,
    });

    this.logger.log(
      `Proposal ${proposalId} activated after payment submission. TxHash: ${txHash}, Status: ${proposal.status}, Start: ${startDate.toISOString()}, End: ${endDate.toISOString()}`,
    );

    return {
      success: true,
      message: "Payment submitted and proposal activated successfully",
      txHash,
    };
  }

  /**
   * The one re-weight a vault may have in flight, if any.
   *
   * Index re-weights carry an EVM governance fee, so a proposal sits in UNPAID
   * until it is paid for. Those count as open too — otherwise a caller could
   * stack several unpaid re-weights and pay them all into ACTIVE, and the
   * vault would trade to two different baskets. An unpaid row stops blocking
   * once its payment window has passed, so an abandoned draft cannot freeze
   * re-weights for the vault forever.
   */
  private async findActiveExpansionSchedule(
    vaultId: string,
  ): Promise<VaultExpansionSchedule | null> {
    return this.proposalRepository.manager
      .getRepository(VaultExpansionSchedule)
      .findOne({
        where: {
          vaultId,
          status: In([
            ExpansionScheduleStatus.active,
            ExpansionScheduleStatus.paused,
          ]),
        },
      });
  }

  private async findOpenReweight(vaultId: string): Promise<Proposal | null> {
    const open = await this.proposalRepository.find({
      where: {
        vaultId,
        proposalType: ProposalType.INDEX_REWEIGHT,
        status: In([
          ProposalStatus.UNPAID,
          ProposalStatus.ACTIVE,
          ProposalStatus.UPCOMING,
          ProposalStatus.PASSED,
        ]),
      },
    });
    const unpaidCutoff = Date.now() - UNPAID_REWEIGHT_GRACE_MS;
    return (
      open.find(
        (p) =>
          p.status !== ProposalStatus.UNPAID ||
          new Date(p.createdAt).getTime() > unpaidCutoff,
      ) ?? null
    );
  }

  /**
   * Delete an UPCOMING or UNPAID proposal by its owner.
   * - UNPAID: Proposal created but payment never submitted (no refund needed)
   * - UPCOMING: Proposal paid and scheduled but not yet active (refund if paid)
   */
  async deleteProposal(
    proposalId: string,
    userId: string,
  ): Promise<{ success: boolean; message: string; refundTxHash?: string }> {
    const proposal = await this.proposalRepository.findOne({
      where: { id: proposalId },
      relations: ["creator"],
    });

    if (!proposal) {
      throw new NotFoundException("Proposal not found");
    }

    if (proposal.creatorId !== userId) {
      throw new ForbiddenException(
        "Only the proposal creator can delete this proposal",
      );
    }

    if (
      proposal.status !== ProposalStatus.UPCOMING &&
      proposal.status !== ProposalStatus.UNPAID
    ) {
      throw new BadRequestException(
        `Proposal can only be deleted while it is UPCOMING or UNPAID. Current status: ${proposal.status}`,
      );
    }

    // Check if proposal starts in less than 1 hour (only applies to UPCOMING proposals with a start date)
    if (proposal.status === ProposalStatus.UPCOMING && proposal.startDate) {
      const now = new Date();
      const timeUntilStart = proposal.startDate.getTime() - now.getTime();
      const oneHourInMs = 60 * 60 * 1000;

      if (timeUntilStart < oneHourInMs) {
        throw new BadRequestException(
          "Proposal cannot be deleted within 1 hour of its start time",
        );
      }
    }

    // Only attempt refund for UPCOMING proposals (UNPAID proposals never had payment submitted)
    let refundTxHash: string | undefined = undefined;
    if (proposal.status === ProposalStatus.UPCOMING) {
      const refundResult =
        await this.governanceRefundService.refundProposalCreationFeeIfNeeded(
          proposalId,
          {
            throwOnFailure: true,
          },
        );
      refundTxHash = refundResult.txHash;
    }

    try {
      await this.proposalRepository.manager.transaction(async (manager) => {
        const proposalToDelete = await manager.findOne(Proposal, {
          where: { id: proposalId },
        });

        if (!proposalToDelete) {
          return;
        }

        // Re-validate guarded conditions in the same DB transaction before deletion.
        if (proposalToDelete.creatorId !== userId) {
          throw new ForbiddenException(
            "Only the proposal creator can delete this proposal",
          );
        }

        if (
          proposalToDelete.status !== ProposalStatus.UPCOMING &&
          proposalToDelete.status !== ProposalStatus.UNPAID
        ) {
          throw new BadRequestException(
            `Proposal can only be deleted while it is UPCOMING or UNPAID. Current status: ${proposalToDelete.status}`,
          );
        }

        await manager.remove(Proposal, proposalToDelete);
      });
    } catch (error: any) {
      // If the error is an expected HttpException (e.g., BadRequest, Forbidden),
      // rethrow it as-is so the client receives the correct status code.
      if (error instanceof HttpException) {
        throw error;
      }

      // For unexpected errors (database failures, etc.), log and wrap in 500 error.
      this.logger.error(
        `Proposal ${proposalId} refund succeeded (tx: ${refundTxHash || "n/a"}), but delete failed due to internal error: ${error?.message || error}`,
        error?.stack,
      );
      throw new InternalServerErrorException(
        "Refund completed, but proposal deletion failed. Please contact support.",
      );
    }

    return {
      success: true,
      message: "Proposal deleted successfully",
      refundTxHash: refundTxHash,
    };
  }

  async getVotes(proposalId: string): Promise<{
    votes: {
      id: string;
      voterAddress: string;
      voteWeight: string;
      vote: VoteType;
      timestamp: Date;
    }[];
    totals: {
      yes: string;
      no: string;
      abstain: string;
      totalVotingPower: string;
      votedPercentage: number;
    };
  }> {
    const proposal = await this.proposalRepository.findOne({
      where: { id: proposalId },
    });

    if (!proposal) {
      throw new NotFoundException("Proposal not found");
    }

    const votes = await this.voteRepository.find({
      where: { proposalId },
      order: { timestamp: "DESC" },
      select: ["id", "voterAddress", "voteWeight", "vote", "timestamp"],
    });

    const snapshot = await this.snapshotRepository.findOne({
      where: { id: proposal.snapshotId },
    });

    if (!snapshot) {
      throw new NotFoundException("Snapshot not found");
    }

    const totalVotingPowerBigInt = snapshotVotingPower(snapshot);
    const totalVotingPower = totalVotingPowerBigInt.toString();

    // Use vote counting service to calculate all vote totals and percentages
    const voteResult = this.voteCountingService.calculateResult(
      votes,
      0,
      0,
      totalVotingPowerBigInt,
    );

    const totals = {
      yes: voteResult.yesVotes.toString(),
      no: voteResult.noVotes.toString(),
      abstain: voteResult.abstainVotes.toString(),
      totalVotingPower,
      votedPercentage: 0,
    };

    // Calculate the percentage of total voting power that has voted
    const votedVotingPower =
      voteResult.yesVotes + voteResult.noVotes + voteResult.abstainVotes;
    if (totalVotingPowerBigInt > 0) {
      totals.votedPercentage = Number(
        (votedVotingPower * BigInt(100)) / totalVotingPowerBigInt,
      );
    }

    return {
      votes: votes.map((vote) => ({
        id: vote.id,
        voterAddress: vote.voterAddress,
        voteWeight: vote.voteWeight,
        vote: vote.vote,
        timestamp: vote.timestamp,
      })),
      totals,
    };
  }

  async getVotingPower(
    vaultId: string,
    userId: string,
    action?: "vote" | "create_proposal",
    snapshotId?: string,
  ): Promise<string> {
    // Check if distribution is processed - don't use cache during distribution
    const vault = await this.vaultRepository.findOne({
      where: { id: vaultId },
      select: ["id", "distribution_processed"],
    });

    if (!vault) {
      throw new NotFoundException("Vault not found");
    }

    const cacheKey = `voting_power:${vaultId}:${userId}:${action || "general"}:${snapshotId ?? "latest"}`;

    // Only check cache if distribution is processed
    if (vault.distribution_processed) {
      const cached = this.votingPowerCache.get<{
        power: string;
        error?: { type: string; message: string };
      }>(cacheKey);

      if (cached !== undefined) {
        // this.logger.debug(`Cache hit for voting power: ${cacheKey}`);
        if (cached.error) {
          // Re-throw cached error
          if (cached.error.type === "BadRequestException") {
            throw new BadRequestException(cached.error.message);
          } else if (cached.error.type === "NotFoundException") {
            throw new NotFoundException(cached.error.message);
          }
        }
        return cached.power;
      }
    }

    try {
      const power = await this._getVotingPowerUncached(
        vaultId,
        userId,
        action,
        snapshotId,
      );

      // Cache successful result only if distribution is processed
      if (vault.distribution_processed) {
        this.votingPowerCache.set(
          cacheKey,
          { power },
          this.CACHE_TTL.VOTING_POWER,
        );
      }

      return power;
    } catch (error) {
      let cacheTTL = this.CACHE_TTL.VOTING_POWER;

      // Cache errors with longer TTL to redce repeated failed calls (only if distribution is processed)
      if (error instanceof BadRequestException) {
        if (error.message.includes("NO_VOTING_POWER")) {
          cacheTTL = this.CACHE_TTL.NO_VOTING_POWER;
        }

        if (vault.distribution_processed) {
          this.votingPowerCache.set(
            cacheKey,
            {
              power: "0",
              error: { type: "BadRequestException", message: error.message },
            },
            cacheTTL,
          );
        }
      } else if (error instanceof NotFoundException) {
        if (vault.distribution_processed) {
          this.votingPowerCache.set(
            cacheKey,
            {
              power: "0",
              error: { type: "NotFoundException", message: error.message },
            },
            cacheTTL,
          );
        }
      } else {
        this.logger.error(
          `Unexpected error in voting power check for ${userId} in vault ${vaultId}:`,
          error,
        );
      }

      throw error;
    }
  }

  async getAssetsToStake(vaultId: string): Promise<Asset[]> {
    try {
      return await this.assetRepository.find({
        where: {
          vault: { id: vaultId },
          type: In([AssetType.FT]),
          origin_type: AssetOriginType.CONTRIBUTED,
          status: AssetStatus.LOCKED,
        },
      });
    } catch (error) {
      this.logger.error(
        `Error getting assets to stake for vault ${vaultId}: ${error.message}`,
        error.stack,
      );
      throw new InternalServerErrorException("Error getting assets to stake");
    }
  }

  async getAssetsToTerminate(
    vaultId: string,
  ): Promise<GetTerminationAssetsDto> {
    try {
      // Get vault for LP validation
      const vault = await this.vaultRepository.findOne({
        where: { id: vaultId },
        relations: ["treasury_wallet"],
      });

      if (!vault) {
        throw new NotFoundException(`Vault ${vaultId} not found`);
      }

      // Get all assets in the vault eligible for termination
      const assets = await this.assetRepository.find({
        where: {
          vault: { id: vaultId },
          type: In([AssetType.NFT, AssetType.FT]),
          status: AssetStatus.LOCKED,
          origin_type: AssetOriginType.CONTRIBUTED,
          deleted: false,
        },
        relations: ["vault"],
        select: [
          "id",
          "policy_id",
          "asset_id",
          "type",
          "quantity",
          "dex_price",
          "floor_price",
          "metadata",
        ],
      });

      const assetDtos = plainToInstance(AssetBuySellDto, assets, {
        excludeExtraneousValues: true,
      });

      const isRh = vault.chain_type === ChainType.robinhood;
      const fmt = (raw: bigint, decimals: number): string => {
        const value = Number(formatUnits(raw, decimals));
        return value >= 1
          ? value.toLocaleString("en", { maximumFractionDigits: 4 })
          : new Intl.NumberFormat("en", { maximumSignificantDigits: 4 }).format(
              value,
            );
      };

      // One on-chain read (batched into Multicall3) serves the asset list and the empty-vault check.
      // No pricing here: termination distributes balances, so quoting ~50 basket assets is wasted time.
      const [free, lp, lpValidation] = await Promise.all([
        isRh && vault.contract_address
          ? this.evmFreeTerminationAssets(vault.contract_address).catch(
              (err) => {
                this.logger.warn(
                  `Termination preview: free-asset read failed for ${vault.id}: ${(err as Error).message}`,
                );
                return null;
              },
            )
          : Promise.resolve(null),
        isRh
          ? this.evmLiquidityService.getVaultLp(vault.id).catch(() => null)
          : Promise.resolve(null),
        this.validateLpForTermination(vault),
      ]);

      // Index vaults buy their basket on-chain, so those holdings never appear as contributed
      // rows above. Show what termination actually distributes: the free ERC-20 balances.
      // Ids are display-only (proposal creation does not read them).
      if (free && vault.vault_archetype === VaultArchetype.index_weighted) {
        const targets = new Map(
          (vault.index_config?.targets ?? []).map((t) => [
            t.assetAddress.toLowerCase(),
            t,
          ]),
        );
        const lpToken = lp?.lpToken?.toLowerCase();
        for (const { token, amount } of free.erc20) {
          const address = token.toLowerCase();
          if (amount === 0n || address === lpToken) continue;
          const target = targets.get(address);
          assetDtos.push({
            id: `onchain:${address}`,
            name: target?.symbol ?? address.slice(0, 8),
            policy_id: address,
            asset_id: address,
            quantity: amount.toString(),
            formattedQuantity: fmt(amount, target?.decimals ?? 18),
            imageUrl: target?.image ?? null,
            type: AssetType.FT,
          } as unknown as AssetBuySellDto);
        }
      }

      // Native ETH in custody is distributed too, but never appears as a contributed asset row.
      // Free ETH only: pots reserved for open distributions are not part of termination.
      if (free && free.native > 0n) {
        assetDtos.push({
          id: "onchain:native",
          name: "ETH",
          policy_id: "",
          asset_id: "",
          quantity: free.native.toString(),
          formattedQuantity: fmt(free.native, 18),
          imageUrl: null,
          type: AssetType.FT,
        } as unknown as AssetBuySellDto);
      }

      let evm: GetTerminationAssetsDto["evm"];
      if (isRh) {
        evm = {
          lp:
            lp && lp.status === EvmLpStatus.provided
              ? {
                  protocol: lp.protocol,
                  vaultSharePct: lp.vaultSharePct,
                  valueNative: lp.vaultValueNative,
                }
              : null,
          claimWindowDays:
            this.systemSettingsService.evmTerminationSweepDelayDays,
        };
      }

      const emptyVault =
        free !== null && free.native === 0n && free.erc20Count === 0;

      return {
        assets: assetDtos,
        lpInfo: {
          hasLp: lpValidation.hasLp,
          pools: lpValidation.pools,
          recoverableLpTokenUnit: lpValidation.recoverableLpTokenUnit,
          totalUnrecoverableAda: lpValidation.totalUnrecoverableAda,
        },
        validation: {
          canCreateProposal: lpValidation.canTerminate && !emptyVault,
          warnings: lpValidation.warning ? [lpValidation.warning] : [],
          blockingReason: emptyVault
            ? EMPTY_VAULT_TERMINATION_REASON
            : lpValidation.blockingReason,
        },
        ...(evm ? { evm } : {}),
      };
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw error;
      }
      this.logger.error(
        `Error getting termination info for vault ${vaultId}: ${error instanceof Error ? error.message : "Unknown"}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw new InternalServerErrorException("Error getting termination info");
    }
  }

  /**
   * Validate LP pools for termination (internal helper method)
   * Returns LP pool information and validation status
   */
  /** What an EVM vault could pay out at termination: free ETH and the ERC-20s with a free balance. */
  /**
   * V13: one expansion may mint at most `maxExpansionBps` of the supply (VT minted + still owed).
   * Refuse an acquire expansion whose maximum ETH at its fixed price would mint more, so it cannot
   * pass the vote and then stop short of its maximum. The contract also subtracts roots still in
   * their cancel window, which is not readable here; contribution signatures check the exact cap.
   */
  private async assertAcquireExpansionFitsVtCap(
    vaultAddress: `0x${string}`,
    vtDecimals: number,
    maxEthMicro: number,
    vtPerEth: number,
  ): Promise<void> {
    const client = this.evmContractReader.publicClient;
    const read = (functionName: string) =>
      client.readContract({
        address: vaultAddress,
        abi: VAULT_V13_ABI,
        functionName,
        args: [],
      });
    const [economics, vaultToken, outstanding] = await Promise.all([
      read("economics") as Promise<{ maxExpansionBps: number }>,
      read("vaultToken") as Promise<`0x${string}`>,
      read("totalOutstandingClaimVt") as Promise<bigint>,
    ]);
    const supply = (await client.readContract({
      address: vaultToken,
      abi: parseAbi(["function totalSupply() view returns (uint256)"]),
      functionName: "totalSupply",
    })) as bigint;
    const capVt =
      ((supply + outstanding) * BigInt(economics.maxExpansionBps)) / 10_000n;
    // The form stores the ETH maximum × 1e6, so × 1e12 gives wei.
    const maxWei = BigInt(Math.round(maxEthMicro)) * 10n ** 12n;
    const wantVt = acquireExpansionVtForWei(maxWei, vtPerEth, vtDecimals);
    if (wantVt > capVt) {
      const scale = 10n ** BigInt(vtDecimals);
      const maxFittingEth = Number(capVt / scale) / vtPerEth;
      throw new BadRequestException(
        `This expansion would mint ${(wantVt / scale).toLocaleString()} VT, but one expansion can mint at most ` +
          `${(capVt / scale).toLocaleString()} VT (${economics.maxExpansionBps / 100}% of the supply). ` +
          `Lower the maximum to about ${maxFittingEth.toPrecision(4)} ETH or raise the price.`,
      );
    }
  }

  private async evmFreeTerminationAssets(
    vaultAddress: string,
  ): Promise<{
    native: bigint;
    erc20Count: number;
    erc20: { token: `0x${string}`; amount: bigint }[];
  }> {
    const client = this.evmContractReader.publicClient;
    const address = vaultAddress as `0x${string}`;
    const [native, tokens] = await Promise.all([
      client.readContract({
        address,
        abi: VAULT_ABI,
        functionName: "availableNativeForOperations",
      }) as Promise<bigint>,
      client.readContract({
        address,
        abi: VAULT_ABI,
        functionName: "custodyTokens",
      }) as Promise<`0x${string}`[]>,
    ]);
    const free = await Promise.all(
      tokens.map(
        (token) =>
          client.readContract({
            address,
            abi: VAULT_ABI,
            functionName: "availableErc20ForOperations",
            args: [token],
          }) as Promise<bigint>,
      ),
    );
    return {
      native,
      erc20Count: free.filter((f) => f > 0n).length,
      erc20: tokens.map((token, i) => ({ token, amount: free[i] })),
    };
  }

  private async validateLpForTermination(vault: Vault): Promise<{
    hasLp: boolean;
    canTerminate: boolean;
    pools: Array<{
      dex: string;
      lpTokenUnit: string;
      adaAmount: number;
      vtAmount: number;
      isRecoverable: boolean;
    }>;
    recoverableLpTokenUnit: string | null;
    totalUnrecoverableAda: number;
    blockingReason: string | null;
    warning: string | null;
  }> {
    // Skip LP pool validation on testnet (no real DEXes)
    if (!this.isMainnet) {
      return {
        hasLp: false,
        canTerminate: true,
        pools: [],
        recoverableLpTokenUnit: null,
        totalUnrecoverableAda: 0,
        blockingReason: null,
        warning: "Testnet: LP validation skipped",
      };
    }

    // Check if vault has necessary data
    if (!vault.script_hash || !vault.asset_vault_name) {
      return {
        hasLp: false,
        canTerminate: true,
        pools: [],
        recoverableLpTokenUnit: null,
        totalUnrecoverableAda: 0,
        blockingReason: null,
        warning: null,
      };
    }

    try {
      const vtUnit = `${vault.script_hash}${vault.asset_vault_name}`;

      // Get all pools for this token from TapTools
      const allPools = await this.tapToolsClient.getTokenPools(vtUnit);

      if (!allPools || allPools.length === 0) {
        return {
          hasLp: false,
          canTerminate: true,
          pools: [],
          recoverableLpTokenUnit: null,
          totalUnrecoverableAda: 0,
          blockingReason: null,
          warning: null,
        };
      }

      // Get VyFi pools and check which LP tokens exist in admin wallet
      const vyfiPools = allPools.filter((pool) =>
        pool.exchange.toLowerCase().includes("vyfi"),
      );
      let recoverableLpTokenUnit: string | null = null;

      if (vyfiPools.length > 0) {
        try {
          // Get admin wallet assets to check which VyFi LP tokens we actually hold
          const adminAddressInfo = await this.blockfrost.addressesExtended(
            this.adminAddress,
          );
          const adminAssetUnits =
            adminAddressInfo.amount?.map((a) => a.unit) || [];

          // Find which VyFi LP token unit exists in admin wallet
          for (const vyfiPool of vyfiPools) {
            if (adminAssetUnits.includes(vyfiPool.lpTokenUnit)) {
              recoverableLpTokenUnit = vyfiPool.lpTokenUnit;
              break;
            }
          }
        } catch (error) {
          this.logger.warn(
            `Failed to check admin wallet for VyFi LP tokens: ${error instanceof Error ? error.message : "Unknown"}`,
          );
        }
      }

      // Build pool information with recoverability status.
      // Per TapTools pool semantics, an empty/null tokenB indicates an ADA-quoted pair.
      // Non-empty tokenB entries are non-ADA pairs and must not be counted as ADA liquidity.
      const poolsInfo = allPools.map((pool) => {
        const isVyFi = pool.exchange.toLowerCase().includes("vyfi");
        const isAdaQuotedPool = !pool.tokenB || pool.tokenB === "";
        const adaAmount = isAdaQuotedPool ? pool.tokenBLocked : 0;
        const vtAmount = pool.tokenALocked;
        const isRecoverable =
          isVyFi && pool.lpTokenUnit === recoverableLpTokenUnit;

        return {
          dex: pool.exchange,
          lpTokenUnit: pool.lpTokenUnit,
          adaAmount,
          vtAmount,
          isRecoverable,
        };
      });

      // Calculate total ADA in unrecoverable pools
      const unrecoverablePools = poolsInfo.filter((p) => !p.isRecoverable);
      const totalUnrecoverableAda = unrecoverablePools.reduce(
        (sum, pool) => sum + pool.adaAmount,
        0,
      );

      const MIN_ADA_TO_BLOCK_TERMINATION = 10;
      const canTerminate = totalUnrecoverableAda < MIN_ADA_TO_BLOCK_TERMINATION;

      let blockingReason: string | null = null;
      let warning: string | null = null;

      if (!canTerminate) {
        const poolList = unrecoverablePools.map((p) => p.dex).join(", ");
        blockingReason =
          `Vault has ${totalUnrecoverableAda.toFixed(2)} ADA in unrecoverable LP pools (${poolList}). ` +
          `Please remove liquidity before termination.`;
      } else if (totalUnrecoverableAda > 0) {
        warning =
          `Vault has ${totalUnrecoverableAda.toFixed(2)} ADA in unrecoverable pools ` +
          `(below ${MIN_ADA_TO_BLOCK_TERMINATION} ADA threshold). Termination can proceed but this value will be lost.`;
      }

      return {
        hasLp: true,
        canTerminate,
        pools: poolsInfo,
        recoverableLpTokenUnit,
        totalUnrecoverableAda,
        blockingReason,
        warning,
      };
    } catch (error) {
      this.logger.error(
        `Error validating LP for termination: ${error instanceof Error ? error.message : "Unknown"}`,
      );

      // On error, allow termination but warn
      return {
        hasLp: false,
        canTerminate: true,
        pools: [],
        recoverableLpTokenUnit: null,
        totalUnrecoverableAda: 0,
        blockingReason: null,
        warning: "Failed to check LP pools. Proceed with caution.",
      };
    }
  }

  async getAssetsToBurn(vaultId: string): Promise<AssetBuySellDto[]> {
    try {
      const assets = await this.assetRepository.find({
        where: {
          vault: { id: vaultId },
          type: In([AssetType.NFT, AssetType.FT]),
          status: AssetStatus.LOCKED,
          origin_type: AssetOriginType.CONTRIBUTED,
          deleted: false,
        },
        relations: ["vault"],
        select: [
          "id",
          "policy_id",
          "asset_id",
          "type",
          "quantity",
          "dex_price",
          "floor_price",
          "metadata",
        ],
      });

      return plainToInstance(AssetBuySellDto, assets, {
        excludeExtraneousValues: true,
      });
    } catch (error) {
      this.logger.error(
        `Error getting assets to burn for vault ${vaultId}: ${error.message}`,
        error.stack,
      );
      throw new InternalServerErrorException("Error getting assets to burn");
    }
  }

  async getAssetsToList(vaultId: string): Promise<GetAssetsToListRes> {
    try {
      // Get all assets in the vault
      const assets: Pick<
        Asset,
        | "id"
        | "policy_id"
        | "quantity"
        | "dex_price"
        | "floor_price"
        | "metadata"
        | "type"
        | "name"
        | "image"
      >[] = await this.assetRepository.find({
        where: [
          {
            vault: { id: vaultId },
            type: In([AssetType.NFT]),
            status: In([AssetStatus.LOCKED, AssetStatus.EXTRACTED]),
            origin_type: In([
              AssetOriginType.CONTRIBUTED,
              AssetOriginType.BOUGHT,
            ]),
          },
        ],
        select: [
          "id",
          "policy_id",
          "quantity",
          "dex_price",
          "floor_price",
          "metadata",
          "type",
          "name",
          "image",
          "listing_market",
          "listing_price",
          "listing_tx_hash",
        ],
      });

      const treasuryWalletBalance =
        await this.treasuryWalletService.getTreasuryWalletBalance(vaultId);

      return {
        assets: plainToInstance(AssetBuySellDto, assets, {
          excludeExtraneousValues: true,
        }),
        treasuryWalletBalance,
      };
    } catch (error) {
      this.logger.error(
        `Error getting assets for sell proposals for vault ${vaultId}: ${error.message}`,
      );
      throw new InternalServerErrorException(
        "Error getting assets for selling",
      );
    }
  }

  async getOffersToCancel(
    vaultId: string,
    page: number = 1,
    limit: number = 10,
    search?: string,
  ): Promise<PaginatedResponseDto<AssetBuySellDto>> {
    try {
      const safePage = page > 0 ? page : 1;
      const safeLimit = limit > 0 ? limit : 10;
      const skip = (safePage - 1) * safeLimit;

      const query = this.assetRepository
        .createQueryBuilder("asset")
        .where("asset.vault_id = :vaultId", { vaultId })
        .andWhere("asset.type = :type", { type: AssetType.NFT })
        .andWhere("asset.status = :status", { status: AssetStatus.OFFERED })
        .andWhere("asset.origin_type = :originType", {
          originType: AssetOriginType.OFFERED,
        })
        .andWhere("asset.deleted = :deleted", { deleted: false })
        .andWhere("asset.listing_tx_hash IS NOT NULL");

      const trimmedSearch = search?.trim();
      if (trimmedSearch) {
        query.andWhere(
          new Brackets((qb) => {
            qb.where("asset.name ILIKE :search", {
              search: `%${trimmedSearch}%`,
            })
              .orWhere("asset.policy_id ILIKE :search", {
                search: `%${trimmedSearch}%`,
              })
              .orWhere("asset.asset_id ILIKE :search", {
                search: `%${trimmedSearch}%`,
              });
          }),
        );
      }

      const [assets, total] = await query
        .select([
          "asset.id",
          "asset.name",
          "asset.policy_id",
          "asset.asset_id",
          "asset.quantity",
          "asset.dex_price",
          "asset.floor_price",
          "asset.image",
          "asset.metadata",
          "asset.type",
          "asset.listing_market",
          "asset.listing_price",
          "asset.listing_tx_hash",
          "asset.listed_at",
        ])
        .orderBy("asset.listed_at", "DESC")
        .skip(skip)
        .take(safeLimit)
        .getManyAndCount();

      const items = plainToInstance(AssetBuySellDto, assets, {
        excludeExtraneousValues: true,
      });

      return {
        items,
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit) || 0,
      };
    } catch (error) {
      this.logger.error(
        `Error getting offers to cancel for vault ${vaultId}: ${error.message}`,
      );
      throw new InternalServerErrorException("Error getting offers to cancel");
    }
  }

  async getAssetsToUnlist(vaultId: string): Promise<AssetBuySellDto[]> {
    try {
      // Get all listed assets in the vault
      const assets = await this.assetRepository.find({
        where: [
          {
            vault: { id: vaultId },
            type: In([AssetType.NFT, AssetType.FT]),
            status: AssetStatus.LISTED,
          },
        ],
        select: [
          "id",
          "name",
          "policy_id",
          "quantity",
          "dex_price",
          "floor_price",
          "image",
          "metadata",
          "type",
          "listing_market",
          "listing_price",
          "listing_tx_hash",
          "listed_at",
        ],
      });

      return plainToInstance(AssetBuySellDto, assets, {
        excludeExtraneousValues: true,
      });
    } catch (error) {
      this.logger.error(
        `Error getting assets to unlist for vault ${vaultId}: ${error.message}`,
      );
      throw new InternalServerErrorException(
        "Error getting assets for unlisting",
      );
    }
  }

  async getAssetsToUpdateListing(vaultId: string): Promise<AssetBuySellDto[]> {
    try {
      // Get all listed assets in the vault that can have their listing updated
      const assets = await this.assetRepository.find({
        where: [
          {
            vault: { id: vaultId },
            type: In([AssetType.NFT, AssetType.FT]),
            status: AssetStatus.LISTED,
          },
        ],
        select: [
          "id",
          "name",
          "policy_id",
          "quantity",
          "dex_price",
          "floor_price",
          "image",
          "metadata",
          "type",
          "listing_market",
          "listing_price",
          "listing_tx_hash",
          "listed_at",
        ],
      });

      return plainToInstance(AssetBuySellDto, assets, {
        excludeExtraneousValues: true,
      });
    } catch (error) {
      this.logger.error(
        `Error getting assets to update listing for vault ${vaultId}: ${error.message}`,
      );
      throw new InternalServerErrorException(
        "Error getting assets for updating listings",
      );
    }
  }

  /**
   * Get asset metadata by unit from Blockfrost
   * Validates unit format (56 hex chars for policy + optional asset name)
   * Returns display name only
   */
  async getAssetMetadataByUnit(unit: string): Promise<{ displayName: string }> {
    // Validate unit format: 56 hex chars for policy ID + optional hex asset name (even-length)
    const hexPattern = /^[a-fA-F0-9]{56}([a-fA-F0-9]{2})*$/;
    if (!unit || !hexPattern.test(unit)) {
      throw new BadRequestException(
        "Invalid asset unit format. Must be 56 hexadecimal characters (policy ID) plus an optional even-length hex asset name",
      );
    }

    // Check cache first (1 hour TTL)
    const cacheKey = `asset_metadata:${unit}`;
    const cached = this.assetMetadataCache.get<{ displayName: string }>(
      cacheKey,
    );

    if (cached) {
      this.logger.debug(`Cache hit for asset metadata: ${unit}`);
      return cached;
    }

    try {
      // Fetch from Blockfrost
      const assetInfo = await this.blockfrost.assetsById(unit);

      // Extract display name with fallback priority: onchain_metadata.name → asset_name → "Unknown Asset"
      let displayName = "Unknown Asset";
      if (assetInfo.onchain_metadata?.name) {
        displayName = assetInfo?.onchain_metadata?.name as any;
      } else if (assetInfo.asset_name) {
        // Convert hex asset name to UTF-8 if possible
        try {
          displayName = Buffer.from(assetInfo.asset_name, "hex").toString(
            "utf8",
          );
        } catch {
          displayName = assetInfo.asset_name;
        }
      }

      const result = { displayName };

      // Cache for 1 hour
      this.assetMetadataCache.set(cacheKey, result, 3600);

      return result;
    } catch (error) {
      this.logger.error(
        `Error fetching asset metadata for unit ${unit}: ${error.message}`,
      );

      // Handle Blockfrost-specific errors
      if (error.status_code === 404) {
        throw new NotFoundException(
          `Asset with unit ${unit} not found on-chain`,
        );
      }

      throw new InternalServerErrorException(
        `Failed to fetch asset metadata: ${error.message}`,
      );
    }
  }

  async canUserCreateProposal(
    vaultId: string,
    userId: string,
  ): Promise<boolean> {
    const vault = await this.vaultRepository.findOne({
      where: { id: vaultId },
      select: ["id", "vault_status", "distribution_processed"],
    });

    const cacheKey = `can_create_proposal:${vaultId}:${userId}`;

    // Only check cache if distribution is processed
    if (vault?.distribution_processed) {
      const cached = this.proposalCreationCache.get<boolean>(cacheKey);
      if (cached !== undefined) {
        return cached;
      }
    }

    try {
      // Allow proposal creation for both locked and expansion vaults
      if (
        !vault ||
        (vault.vault_status !== VaultStatus.locked &&
          vault.vault_status !== VaultStatus.expansion)
      ) {
        if (vault?.distribution_processed) {
          this.proposalCreationCache.set(
            cacheKey,
            false,
            this.CACHE_TTL.CAN_CREATE_PROPOSAL,
          );
        }
        return false;
      }
      await this.getVotingPower(vaultId, userId, "create_proposal");
      if (vault.distribution_processed) {
        this.proposalCreationCache.set(
          cacheKey,
          true,
          this.CACHE_TTL.CAN_CREATE_PROPOSAL,
        );
      }
      return true;
    } catch {
      if (vault?.distribution_processed) {
        this.proposalCreationCache.set(
          cacheKey,
          false,
          this.CACHE_TTL.CAN_CREATE_PROPOSAL,
        );
      }
      return false;
    }
  }

  private async ensureAssetWhitelistTokensAreVerified(
    whitelistItems: Array<{ policyId: string; assetName?: string }>,
  ): Promise<void> {
    if (!this.isMainnet) {
      return;
    }

    const unverifiedPolicyIds: string[] = [];

    // Batch fetch all token verifications in a single query to avoid N+1
    const policyIds = [...new Set(whitelistItems.map((item) => item.policyId))];
    const existingVerifications = policyIds.length
      ? await this.tokenVerificationRepository.find({
          where: { policy_id: In(policyIds) },
          order: { updated_at: "DESC" },
        })
      : [];

    // Build a map of policy_id -> most recent verification
    const latestVerificationByPolicyId = new Map<string, TokenVerification>();
    for (const verification of existingVerifications) {
      if (!latestVerificationByPolicyId.has(verification.policy_id)) {
        latestVerificationByPolicyId.set(verification.policy_id, verification);
      }
    }

    // Process sequentially to avoid wasting external API calls
    for (const item of whitelistItems) {
      const existing = latestVerificationByPolicyId.get(item.policyId);

      if (existing?.is_verified) {
        continue;
      }

      const tokenId = `${item.policyId}${item.assetName || ""}`;
      const dexHunterData =
        await this.dexHunterService.fetchTokenVerification(tokenId);
      if (dexHunterData?.isVerified) {
        continue;
      }

      try {
        const wayupResponse =
          await this.wayUpPricingService.getCollectionAssets({
            policyId: item.policyId,
          });
        const firstAsset = wayupResponse.results?.[0];
        const hasResults =
          Array.isArray(wayupResponse.results) &&
          wayupResponse.results.length > 0;

        if (hasResults && firstAsset?.collection?.verified) {
          continue;
        }
      } catch (error) {
        this.logger.warn(
          `Failed to verify whitelist token ${item.policyId}: ${error instanceof Error ? error.message : error}`,
        );
      }

      unverifiedPolicyIds.push(item.policyId);
    }

    if (unverifiedPolicyIds.length > 0) {
      const uniquePolicyIds = [...new Set(unverifiedPolicyIds)];
      throw new BadRequestException(
        `All whitelist tokens must be verified. Unverified policy IDs: ${uniquePolicyIds.join(", ")}.`,
      );
    }
  }

  /**
   * Calculate all valid quantity combinations from individual asset amounts
   * Uses subset sum to find all possible sums
   * @param amounts - Array of individual asset quantities
   * @returns Sorted array of all valid combination sums (excluding 0)
   */
  private calculateValidCombinations(amounts: number[]): number[] {
    if (!amounts || amounts.length === 0) {
      return [];
    }

    const combinations = new Set<number>([0]);
    for (const amount of amounts) {
      const newCombinations = new Set(combinations);
      for (const sum of combinations) {
        newCombinations.add(sum + amount);
      }
      for (const sum of newCombinations) {
        combinations.add(sum);
      }
    }

    // Return sorted array excluding 0
    return Array.from(combinations)
      .filter((c) => c > 0)
      .sort((a, b) => a - b);
  }

  /**
   * Get fungible tokens available for swapping via DexHunter
   * Returns FT assets with current prices and estimated ADA values
   * Includes both vault assets (LOCKED) and treasury assets (EXTRACTED)
   * Provides breakdown of quantities in vault vs treasury
   */
  async getSwappableAssets(vaultId: string): Promise<
    {
      id: string;
      policyId: string;
      assetId: string;
      unit: string;
      name: string;
      image: any;
      quantity: number;
      lockedQuantity: number;
      extractedQuantity: number;
      treasuryQuantity: number;
      currentPriceAda: number;
      estimatedAdaValue: number;
      lastPriceUpdate: string;
      /** Individual asset records with their IDs and quantities */
      assetRecords: Array<{ id: string; quantity: number; status: string }>;
      /** Individual asset quantities (for backwards compatibility) */
      availableAmounts: number[];
      /** Precomputed valid quantity combinations */
      validCombinations: number[];
    }[]
  > {
    // Get vault with treasury wallet info
    const vault = await this.vaultRepository.findOne({
      where: { id: vaultId },
      relations: ["treasury_wallet"],
    });

    if (!vault) {
      throw new Error(`Vault ${vaultId} not found`);
    }

    // Query all FT assets for this vault (LOCKED + EXTRACTED)
    const ftAssets = await this.assetRepository.find({
      where: {
        vault: { id: vaultId },
        type: AssetType.FT,
        status: In([AssetStatus.LOCKED, AssetStatus.EXTRACTED]),
      },
      select: [
        "id",
        "policy_id",
        "asset_id",
        "name",
        "metadata",
        "dex_price",
        "quantity",
        "status",
      ],
    });

    // Filter assets with available quantity
    const availableAssets = ftAssets.filter((asset) => asset.quantity > 0);

    if (availableAssets.length === 0) {
      return [];
    }

    // Get treasury balances from Blockfrost
    const treasuryBalances = new Map<string, number>();
    if (vault.treasury_wallet?.treasury_address) {
      try {
        const treasuryInfo = await this.blockfrost.addresses(
          vault.treasury_wallet.treasury_address,
        );
        for (const amount of treasuryInfo.amount) {
          if (amount.unit !== "lovelace") {
            treasuryBalances.set(amount.unit, parseInt(amount.quantity));
          }
        }
      } catch (error) {
        // Treasury wallet empty or not found - that's ok
        if (error.status_code !== 404) {
          this.logger.warn(
            `Failed to fetch treasury balance: ${error.message}`,
          );
        }
      }
    }

    // Group assets by token (policy_id + asset_id) and separate by status
    const combinedAssets = availableAssets.reduce(
      (acc, asset) => {
        const tokenKey = `${asset.policy_id}_${asset.asset_id}`;
        const tokenUnit = asset.policy_id + asset.asset_id;

        if (acc.has(tokenKey)) {
          // Add to existing token
          const existing = acc.get(tokenKey);
          existing.quantity += asset.quantity;

          if (asset.status === AssetStatus.LOCKED) {
            existing.lockedQuantity += asset.quantity;
          } else if (asset.status === AssetStatus.EXTRACTED) {
            existing.extractedQuantity += asset.quantity;
          }

          existing.assetRecords.push({
            id: asset.id,
            quantity: asset.quantity,
            status: asset.status,
          });
        } else {
          // First occurrence of this token
          const lockedQty =
            asset.status === AssetStatus.LOCKED ? asset.quantity : 0;
          const extractedQty =
            asset.status === AssetStatus.EXTRACTED ? asset.quantity : 0;
          const treasuryQty = treasuryBalances.get(tokenUnit) || 0;

          acc.set(tokenKey, {
            id: asset.id, // Keep first asset ID for backwards compatibility
            policy_id: asset.policy_id,
            asset_id: asset.asset_id,
            name: asset.name,
            metadata: asset.metadata,
            dex_price: asset.dex_price,
            quantity: asset.quantity,
            lockedQuantity: lockedQty,
            extractedQuantity: extractedQty,
            treasuryQuantity: treasuryQty,
            assetRecords: [
              {
                id: asset.id,
                quantity: asset.quantity,
                status: asset.status,
              },
            ],
          });
        }

        return acc;
      },
      new Map<
        string,
        {
          id: string;
          policy_id: string;
          asset_id: string;
          name: string;
          metadata: any;
          dex_price: number;
          quantity: number;
          lockedQuantity: number;
          extractedQuantity: number;
          treasuryQuantity: number;
          assetRecords: Array<{ id: string; quantity: number; status: string }>;
        }
      >(),
    );

    // Convert map to array and build token IDs for price fetching
    const combinedAssetsList = Array.from(combinedAssets.values());
    const tokenIds = combinedAssetsList.map(
      (asset) => asset.policy_id + asset.asset_id,
    );

    // Batch fetch prices from DexHunter
    const priceMap =
      await this.dexHunterPricingService.getTokenPrices(tokenIds);

    // Map assets with pricing data
    return combinedAssetsList.map((asset) => {
      const tokenId = asset.policy_id + asset.asset_id;
      const currentPriceAda = priceMap.get(tokenId) || asset.dex_price || null;
      const totalQuantity = asset.quantity;
      const estimatedAdaValue = currentPriceAda
        ? totalQuantity * currentPriceAda
        : null;

      // Sort records by quantity (smallest first) for greedy algorithm
      const sortedRecords = asset.assetRecords.sort(
        (a, b) => a.quantity - b.quantity,
      );

      // Both LOCKED (in vault) and EXTRACTED (already in treasury) can be swapped
      // LOCKED assets need extraction first, EXTRACTED assets can swap directly
      const swappableRecords = sortedRecords.filter(
        (r) =>
          r.status === AssetStatus.LOCKED || r.status === AssetStatus.EXTRACTED,
      );
      const swappableAmounts = swappableRecords.map((r) => r.quantity);

      return {
        id: asset.id, // First asset ID (for backwards compatibility)
        policyId: asset.policy_id,
        assetId: asset.asset_id,
        unit: tokenId, // Full token identifier for DexHunter
        name: asset.name,
        image: asset.metadata?.image || null,
        quantity: totalQuantity, // Total across all statuses (locked + extracted + treasury)
        lockedQuantity: asset.lockedQuantity, // In vault (needs extraction)
        extractedQuantity: asset.extractedQuantity, // Already in treasury (ready to swap)
        treasuryQuantity: asset.treasuryQuantity, // Currently in treasury wallet (from Blockfrost)
        currentPriceAda,
        estimatedAdaValue,
        lastPriceUpdate: new Date().toISOString(),
        assetRecords: sortedRecords, // All individual asset records with IDs and status
        availableAmounts: swappableAmounts, // LOCKED + EXTRACTED quantities (swappable)
        validCombinations: this.calculateValidCombinations(swappableAmounts), // From LOCKED + EXTRACTED
      };
    });
  }

  private async _getVotingPowerUncached(
    vaultId: string,
    userId: string,
    action?: "vote" | "create_proposal",
    snapshotId?: string,
  ): Promise<string> {
    try {
      let snapshot = await this.snapshotRepository.findOne(
        snapshotId
          ? { where: { id: snapshotId, vaultId } }
          : { where: { vaultId }, order: { createdAt: "DESC" } },
      );

      // EVM vault with no snapshot yet: create one on-demand so voting power
      // is available immediately after the airdrop without waiting for the cron.
      if (!snapshot) {
        const vaultForChainCheck = await this.vaultRepository.findOne({
          where: { id: vaultId },
          select: ["id", "chain_type", "vault_status"],
        });
        const retryAt = this.evmOnDemandSnapshotRetryAt.get(vaultId) ?? 0;
        if (
          vaultForChainCheck?.chain_type === ChainType.robinhood &&
          Date.now() >= retryAt
        ) {
          try {
            snapshot = await this.evmSnapshotService.createSnapshot(vaultId);
            this.evmOnDemandSnapshotRetryAt.delete(vaultId);
          } catch (error) {
            // Back off: every voting-power poll otherwise re-runs the holders API + replay.
            this.evmOnDemandSnapshotRetryAt.set(
              vaultId,
              Date.now() + 10 * 60 * 1000,
            );
            this.logger.warn(
              `[EVM Snapshot] On-demand snapshot failed for vault ${vaultId} (retry in 10m): ${(error as Error).message}`,
            );
            // Fall through to the NotFoundException below.
          }
        }
      }

      if (!snapshot) {
        throw new NotFoundException("No voting snapshot found for this vault");
      }

      const vault = await this.vaultRepository.findOne({
        where: { id: vaultId },
        select: ["creation_threshold", "vote_threshold"],
      });

      if (!vault) {
        throw new NotFoundException("Vault not found");
      }

      const user = await this.userRepository.findOne({
        where: { id: userId },
        select: ["id", "address"],
      });

      if (!user) {
        throw new NotFoundException("User not found");
      }

      // Verify user is not the pool address (LP VTs should not have voting power)
      if (user.address === this.poolAddress) {
        throw new BadRequestException(
          "NO_VOTING_POWER",
          "Liquidity pool addresses cannot vote. VT tokens in LP are excluded from governance.",
        );
      }

      const voteWeight = String(
        votingBalances(snapshot).get(user.address.toLowerCase()) ?? 0n,
      );

      if (voteWeight === "0") {
        throw new BadRequestException(
          "NO_VOTING_POWER",
          "You have no voting power in this vault. You must hold vault tokens to vote.",
        );
      }

      const voteWeightPercentFromAll =
        (BigInt(voteWeight) * BigInt(100)) / snapshotVotingPower(snapshot);

      if (
        voteWeightPercentFromAll < vault.creation_threshold &&
        action === "create_proposal"
      ) {
        throw new BadRequestException(
          "BELOW_THRESHOLD",
          `Your voting power (${voteWeightPercentFromAll}) is below the minimum threshold (${vault.creation_threshold}).`,
        );
      }

      if (
        voteWeightPercentFromAll < vault.vote_threshold &&
        action === "vote"
      ) {
        throw new BadRequestException(
          "BELOW_THRESHOLD",
          `Your voting power (${voteWeightPercentFromAll}) is below the minimum threshold (${vault.vote_threshold}).`,
        );
      }

      return voteWeight;
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof NotFoundException
      ) {
        throw error;
      }

      this.logger.error(
        `Error getting voting power for user ${userId} in vault ${vaultId}: ${error.message}`,
        error.stack,
      );
      throw new InternalServerErrorException(
        "Error getting voting power. Please try again later.",
      );
    }
  }

  /**
   * Check if a target quantity is a valid combination (sum) of available amounts
   * Uses subset sum algorithm with memoization for efficiency
   *
   * @param target - The target quantity to validate
   * @param amounts - Array of available individual quantities
   * @returns true if target can be achieved by summing a subset of amounts
   */
  private isValidQuantityCombination(
    target: number,
    amounts: number[],
  ): boolean {
    // Handle floating point precision by working with integers (multiply by 100 for 2 decimal places)
    const precision = 100;
    const targetInt = Math.round(target * precision);
    const amountsInt = amounts.map((a) => Math.round(a * precision));

    // Use dynamic programming subset sum
    const possible = new Set<number>([0]);

    for (const amount of amountsInt) {
      const newPossible = new Set<number>(possible);
      for (const sum of possible) {
        const newSum = sum + amount;
        if (newSum <= targetInt) {
          newPossible.add(newSum);
        }
      }
      // Early exit if we found the target
      if (newPossible.has(targetInt)) {
        return true;
      }
      // Update possible sums
      for (const sum of newPossible) {
        possible.add(sum);
      }
    }

    return possible.has(targetInt);
  }

  /**
   * Converts a human-readable float amount (as returned by TapTools) to raw on-chain bigint units.
   * Avoids floating-point drift by parsing the fixed-decimal string representation directly.
   *
   * Example: floatToRawBigInt(522963.34, 6) в†’ 522963340000n
   */
  private floatToRawBigInt(value: number, decimals: number): bigint {
    const fixed = value.toFixed(decimals); // e.g. "522963.340000"
    const [intPart, fracPart = ""] = fixed.split(".");
    return BigInt(intPart + fracPart.padEnd(decimals, "0").slice(0, decimals));
  }
}

export default GovernanceService;
