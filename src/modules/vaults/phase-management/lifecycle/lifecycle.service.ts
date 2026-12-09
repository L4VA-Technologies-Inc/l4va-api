import { Injectable, Logger } from "@nestjs/common";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { Cron, CronExpression } from "@nestjs/schedule";
import { InjectRepository } from "@nestjs/typeorm";
import { DataSource, In, Not, Repository } from "typeorm";

import { ClaimsService } from "../../claims/claims.service";
import { TransactionsService } from "../../processing-tx/offchain-tx/transactions.service";
import { ExpansionService } from "../governance/expansion.service";

import { Asset } from "@/database/asset.entity";
import { AssetsWhitelistEntity } from "@/database/assetsWhitelist.entity";
import { Claim } from "@/database/claim.entity";
import { EvmAllocation } from "@/database/evm-allocation.entity";
import {
  EvmSnapshotStatus,
  EvmValuationSnapshot,
} from "@/database/evm-valuation-snapshot.entity";
import { Proposal } from "@/database/proposal.entity";
import { TokenRegistry } from "@/database/tokenRegistry.entity";
import { Transaction } from "@/database/transaction.entity";
import { User } from "@/database/user.entity";
import { Vault } from "@/database/vault.entity";
import { AlertsService } from "@/modules/alerts/alerts.service";
import { DistributionCalculationService } from "@/modules/distribution/distribution-calculation.service";
import { SystemSettingsService } from "@/modules/globals/system-settings/system-settings.service";
import { TaptoolsService } from "@/modules/taptools/taptools.service";
import { EvmV13LpSaleService } from "@/modules/vaults/index-vault/evm-v13-lp-sale.service";
import { IndexVaultService } from "@/modules/vaults/index-vault/index-vault.service";
import {
  acquireExpansionIsFull,
  latestOutstandingAcquireDeadline,
} from "@/modules/vaults/processing-tx/onchain/evm-acquire-signatures";
import { isExpansionWindowTooShortReason } from "@/modules/vaults/processing-tx/onchain/evm-admin-signer.service";
import { EvmAirdropOrchestrator } from "@/modules/vaults/processing-tx/onchain/evm-airdrop-orchestrator.service";
import {
  EmptyAllocationError,
  EvmAllocationService,
} from "@/modules/vaults/processing-tx/onchain/evm-allocation.service";
import { EvmContractReader } from "@/modules/vaults/processing-tx/onchain/evm-contract-reader.service";
import { EvmContributionCapsService } from "@/modules/vaults/processing-tx/onchain/evm-contribution-caps.service";
import { EvmCycleCloseService } from "@/modules/vaults/processing-tx/onchain/evm-cycle-close.service";
import { EvmFeeWithdrawService } from "@/modules/vaults/processing-tx/onchain/evm-fee-withdraw.service";
import { EvmLiquidityService } from "@/modules/vaults/processing-tx/onchain/evm-liquidity.service";
import {
  ContributionValueMap,
  EvmLockTimePricingService,
  MissingPriceError,
} from "@/modules/vaults/processing-tx/onchain/evm-lock-time-pricing.service";
import { EvmLpExitService } from "@/modules/vaults/processing-tx/onchain/evm-lp-exit.service";
import { EvmRefundOrchestrator } from "@/modules/vaults/processing-tx/onchain/evm-refund-orchestrator.service";
import { EvmTerminationService } from "@/modules/vaults/processing-tx/onchain/evm-termination.service";
import {
  acquireExpansionCapacity,
  isV13Version,
  toV13CycleView,
  type V13CycleView,
  v13ExpansionEarliestClose,
  VAULT_V13_ABI,
} from "@/modules/vaults/processing-tx/onchain/evm-v13";
import { MetadataRegistryApiService } from "@/modules/vaults/processing-tx/onchain/metadata-register.service";
import { ProtocolFeeType } from "@/modules/vaults/processing-tx/onchain/protocol-fee-config.abi";
import { VaultManagingService } from "@/modules/vaults/processing-tx/onchain/vault-managing.service";
import {
  EvmCycleStatus,
  VAULT_ABI,
} from "@/modules/vaults/processing-tx/onchain/vault.abi";
import { TreasuryWalletService } from "@/modules/vaults/treasure/treasure-wallet.service";
import { AssetOriginType } from "@/types/asset.types";
import { ClaimStatus, ClaimType } from "@/types/claim.types";
import { VaultArchetype } from "@/types/index-vault.types";
import { ProposalStatus, ProposalType } from "@/types/proposal.types";
import { TokenRegistryStatus } from "@/types/tokenRegistry.types";
import { TransactionStatus, TransactionType } from "@/types/transaction.types";
import {
  ChainType,
  ContributionWindowType,
  InvestmentWindowType,
  SmartContractVaultStatus,
  VaultFailureReason,
  VaultStatus,
} from "@/types/vault.types";

/** Margin after the last outstanding contribution signature expires (block inclusion, clock skew). */
const EVM_EARLY_CLOSE_MARGIN_MS = 2 * 60 * 1000;

/** Postgres advisory-lock key for the lifecycle cron (one tick cluster-wide at a time). */
const LIFECYCLE_CLUSTER_LOCK_KEY = "lifecycle-transitions-tick";

@Injectable()
export class LifecycleService {
  private readonly logger = new Logger(LifecycleService.name);
  private readonly processingVaults = new Set<string>(); // Track vaults currently being processed
  private readonly MAX_FAILED_ATTEMPTS = 3; // Maximum allowed failed attempts before skipping
  private isRunning = false;

  constructor(
    @InjectRepository(Asset)
    private readonly assetsRepository: Repository<Asset>,
    @InjectRepository(Transaction)
    private readonly transactionsRepository: Repository<Transaction>,
    @InjectRepository(Claim)
    private readonly claimRepository: Repository<Claim>,
    @InjectRepository(Vault)
    private readonly vaultRepository: Repository<Vault>,
    @InjectRepository(TokenRegistry)
    private readonly tokenRegistryRepository: Repository<TokenRegistry>,
    @InjectRepository(Proposal)
    private readonly proposalRepository: Repository<Proposal>,
    @InjectRepository(AssetsWhitelistEntity)
    private readonly assetsWhitelistRepository: Repository<AssetsWhitelistEntity>,
    private readonly vaultManagingService: VaultManagingService,
    private readonly distributionCalculationService: DistributionCalculationService,
    private readonly taptoolsService: TaptoolsService,
    private readonly metadataRegistryApiService: MetadataRegistryApiService,
    private readonly treasuryWalletService: TreasuryWalletService,
    private readonly claimsService: ClaimsService,
    private readonly transactionsService: TransactionsService,
    private readonly eventEmitter: EventEmitter2,
    private readonly systemSettingsService: SystemSettingsService,
    private readonly expansionService: ExpansionService,
    private readonly alertsService: AlertsService,
    private readonly dataSource: DataSource,
    private readonly evmCycleCloseService: EvmCycleCloseService,
    private readonly evmLiquidityService: EvmLiquidityService,
    private readonly evmContractReader: EvmContractReader,
    private readonly evmContributionCaps: EvmContributionCapsService,
    private readonly evmAirdropOrchestrator: EvmAirdropOrchestrator,
    private readonly evmRefundOrchestrator: EvmRefundOrchestrator,
    private readonly evmAllocationService: EvmAllocationService,
    private readonly evmLockTimePricingService: EvmLockTimePricingService,
    private readonly evmFeeWithdrawService: EvmFeeWithdrawService,
    private readonly evmTerminationService: EvmTerminationService,
    private readonly indexVaultService: IndexVaultService,
    private readonly evmLpExitService: EvmLpExitService,
    private readonly evmV13LpSaleService: EvmV13LpSaleService,
  ) {}

  /**
   * NAV pricing for a Robinhood index-vault acquire expansion: buyers get VT at the vault's
   * pre-money NAV per VT, so holders are not diluted. Net of the protocol contribution fee (the
   * contract keeps it), and never above the cycle's VT room — a root over it makes closeCycle
   * revert. If the room clamps the round, the extra ETH stays in the vault (holders gain).
   * Throws on any failed read; the snapshot cron retries on the next tick.
   */
  private async navAcquireExpansionOverride(
    vaultId: string,
    cycleId: bigint,
    contributionValues: ContributionValueMap,
  ): Promise<Map<string, bigint>> {
    const vault = await this.vaultRepository.findOneOrFail({
      where: { id: vaultId },
    });
    if (vault.vault_archetype !== VaultArchetype.index_weighted) {
      throw new Error(
        `NAV pricing is only available for index vaults (vault ${vault.id})`,
      );
    }
    const vaultAddress = vault.contract_address as `0x${string}`;
    const [{ navNative, vtOutstanding }, feeBps, rawCycle] = await Promise.all([
      this.indexVaultService.readNavForPricing(vault),
      this.evmContractReader.protocolFeeBps(
        vaultAddress,
        ProtocolFeeType.Contribution,
      ),
      this.evmContractReader.publicClient.readContract({
        address: vaultAddress,
        abi: VAULT_V13_ABI,
        functionName: "cycleV13",
        args: [cycleId],
      }),
    ]);
    const cycleView: V13CycleView = toV13CycleView(
      rawCycle as readonly unknown[],
    );
    if (navNative <= 0n || vtOutstanding <= 0n) {
      throw new Error(
        `NAV pricing: vault ${vault.id} has nav=${navNative} vtOutstanding=${vtOutstanding}`,
      );
    }

    const totalWei = [...contributionValues.values()].reduce<bigint>(
      (sum, v) => sum + BigInt(v.valueNative),
      0n,
    );
    const netWei = (totalWei * BigInt(10_000 - feeBps)) / 10_000n;
    let totalVt: bigint = (netWei * vtOutstanding) / navNative;
    const room: bigint =
      cycleView.vtCap > cycleView.fixedVtTotal
        ? cycleView.vtCap - cycleView.fixedVtTotal
        : 0n;
    if (totalVt > room) {
      this.logger.warn(
        `NAV pricing: vault=${vault.id} cycle=${cycleId} VT ${totalVt} above cycle room ${room}; clamped`,
      );
      totalVt = room;
    }
    // Zero VT for real contributions would reach EmptyAllocationError, which cancels the whole
    // vault. Fail loudly instead and leave the cycle for an operator.
    if (totalVt === 0n && netWei > 0n) {
      throw new Error(
        `NAV pricing: vault ${vault.id} cycle ${cycleId} has no VT room for ${netWei} wei`,
      );
    }

    // Native rows are split pro rata by ETH downstream; per-row values keep the same shares.
    const override = new Map<string, bigint>();
    if (totalWei === 0n) return override;
    for (const [contribId, v] of contributionValues) {
      override.set(contribId, (BigInt(v.valueNative) * totalVt) / totalWei);
    }
    this.logger.log(
      `EVM acquire-expansion NAV override: vault=${vault.id} cycle=${cycleId} nav=${navNative} ` +
        `vtOutstanding=${vtOutstanding} raisedWei=${totalWei} feeBps=${feeBps} totalVt=${totalVt}`,
    );
    return override;
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async handleVaultLifecycleTransitions(): Promise<void> {
    if (this.isRunning) {
      this.logger.warn(
        "Distribution process already running, skipping this execution",
      );
      return;
    }

    // `isRunning` only covers this process. During a blue/green deploy the old and new containers
    // both run this cron for a few minutes, so take a cluster-wide lock as well and skip if the
    // other instance holds it.
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    let clusterLocked = false;
    try {
      const [{ locked }] = await runner.query(
        "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked",
        [LIFECYCLE_CLUSTER_LOCK_KEY],
      );
      clusterLocked = Boolean(locked);
      if (!clusterLocked) {
        this.logger.warn(
          "Lifecycle tick is running on another instance, skipping this execution",
        );
        return;
      }
      this.isRunning = true;
      await this.runLifecycleSteps();
    } finally {
      this.isRunning = false;
      if (clusterLocked) {
        await runner
          .query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [
            LIFECYCLE_CLUSTER_LOCK_KEY,
          ])
          .catch(() => undefined);
      }
      await runner.release();
    }
  }

  private async runLifecycleSteps(): Promise<void> {
    await this.handlePublishedToContribution(); // Handle created vault -> contribution transitin
    await this.handleContributionToAcquire(); // Handle contribution -> acquire transitions (also handles direct contribution -> governance for 0% acquire vaults)
    await this.handlePublishedToAcquire(); // Handle acquire-only vault: published -> acquire transition
    await this.handleAcquireToGovernance(); // Handle acquire -> governance transitions
    await this.handleAcquireOnlyToLockedOrFailed(); // Handle acquire-only vault: acquire -> locked or failed
    await this.handleExpansionToLocked(); // Handle expansion -> locked transitions
    await this.handleAcquireExpansionToLocked(); // Handle acquire expansion -> locked transitions
    await this.handleEvmContributionToAcquireLabel(); // EVM: flip DB vault_status contribution → acquire when contribution window elapses
    await this.handleEvmScheduledAcquireOpen(); // EVM: acquire-only vaults with a scheduled start: published → acquire at that time
    await this.handleEvmContributionToSnapshotReady(); // EVM: build ready snapshot for vaults whose windows have closed with threshold met
    await this.handleEvmAcquireToLocked(); // EVM: broadcast closeCycle for vaults with a ready snapshot
    await this.handleEvmLiquidity(); // EVM: seed the VT/WETH pool for raises that closed with an LP carveout
    await this.handleEvmAirdropClaims(); // EVM: batch-claim allocations for confirmed snapshots
    await this.handleEvmFailedVaultDetection(); // EVM: cancelCurrentCycle when threshold not met OR nobody contributed
    await this.handleEvmRefundBatches(); // EVM: refundContributions for cancelled cycles
    await this.handleEvmFinalizeCancelledVaults(); // EVM: mark vault_status=failed once cancel + refunds settle
    await this.handleEvmFeeWithdraw(); // EVM: sweep accrued protocol fees to treasury
    await this.handleEvmFinalizeTerminating(); // EVM: call finalizeTermination when all VT has been redeemed
    await this.handleEvmIndexInitialBuys(); // EVM: buy the target basket for index vaults whose cycle just locked
    await this.handleEvmIndexScheduledRebalances(); // EVM: auto-rebalance index vaults whose cadence has elapsed
  }

  private async executePhaseTransition(data: {
    vaultId: string;
    newStatus: VaultStatus;
    phaseStartField?:
      | "contribution_phase_start"
      | "acquire_phase_start"
      | "governance_phase_start";
    newScStatus?: SmartContractVaultStatus;
    txHash?: string;
    acquire_multiplier?: [string, string | null, number][];
    ada_distribution?: [string, string | null, number][];
    ada_pair_multiplier?: number;
    vtPrice?: number;
    fdv?: number;
    fdvTvl?: number;
    failureReason?: VaultFailureReason;
    failureDetails?: any;
  }): Promise<void> {
    try {
      const vault = await this.vaultRepository.findOne({
        where: { id: data.vaultId },
        relations: ["owner"],
      });

      if (!vault) {
        this.logger.error(
          `Vault ${data.vaultId} not found for phase transition`,
        );
        return;
      }

      vault.vault_status = data.newStatus;

      if (data.phaseStartField) {
        vault[data.phaseStartField] = new Date();
      }

      if (data.newStatus === VaultStatus.failed) {
        vault.failure_reason = data.failureReason;
        vault.failure_details = data.failureDetails;
        vault.deactivated_at = new Date();

        const pr = await this.tokenRegistryRepository.findOne({
          where: {
            vault_id: data.vaultId,
            status: TokenRegistryStatus.PENDING,
          },
          select: ["id", "pr_number"],
        });

        if (pr) {
          try {
            await this.metadataRegistryApiService.closePullRequest(
              pr.pr_number,
              `Closing PR automatically because vault ${vault.name} has failed.`,
            );
            this.logger.log(
              `Successfully closed PR #${pr.pr_number} for failed vault ${data.vaultId}`,
            );
          } catch (error) {
            this.logger.error(
              `Failed to close PR #${pr.pr_number} for vault ${data.vaultId}:`,
              error,
            );
          }
        }
      }

      if (data.newStatus === VaultStatus.contribution) {
        this.eventEmitter.emit("vault.launched", {
          vaultId: vault.id,
          address: vault.owner.address,
          vaultName: vault.name,
          contributionStartDate: new Date(
            vault.contribution_phase_start,
          ).toLocaleDateString(),
          contributionStartTime: new Date(
            vault.contribution_phase_start,
          ).toLocaleTimeString(),
        });

        this.eventEmitter.emit("vault.launched.email", {
          vault,
        });

        this.eventEmitter.emit("vault.phase.email", {
          vault,
          phaseStatus: "launched",
        });
      } else if (data.newStatus === VaultStatus.acquire) {
        this.eventEmitter.emit("vault.phase.email", {
          vault,
          phaseStatus: "launched",
        });
      } else if (data.newStatus === VaultStatus.locked) {
        this.eventEmitter.emit("vault.phase.email", {
          vault,
          phaseStatus: "launched",
        });

        try {
          await this.treasuryWalletService.createTreasuryWallet({
            vaultId: vault.id,
          });
        } catch (error) {
          this.logger.error(
            `Failed to create treasury wallet for vault ${vault.id}:`,
            error,
          );
        }
      }

      if (data.newScStatus === SmartContractVaultStatus.SUCCESSFUL) {
        vault.vault_sc_status = data.newScStatus;
        vault.last_update_tx_hash = data.txHash;
        vault.locked_at = new Date();
        vault.ada_pair_multiplier = data.ada_pair_multiplier;
        vault.vt_price = data.vtPrice;
        vault.acquire_multiplier = data.acquire_multiplier;
        vault.ada_distribution = data.ada_distribution;
        vault.fdv = data.fdv;
        // fdv_tvl column is numeric(12,6)
        vault.fdv_tvl =
          data.fdvTvl != null
            ? Math.min(Math.round(data.fdvTvl * 100) / 100, 999999.99)
            : data.fdvTvl;

        // Set initial value for gains calculation (baseline for future price changes)
        // This is the total value of all contributed assets at the moment of locking
        if (vault.total_assets_cost_ada && vault.total_assets_cost_ada > 0) {
          vault.initial_total_value_ada = vault.total_assets_cost_ada;
        }
      } else if (data.newScStatus) {
        vault.vault_sc_status = data.newScStatus;
      }

      if (data.newScStatus === SmartContractVaultStatus.CANCELLED) {
        vault.vault_sc_status = data.newScStatus;
        vault.last_update_tx_hash = data.txHash;
      }

      await this.vaultRepository.save(vault);

      this.logger.log(
        `Executed immediate phase transition for vault ${vault.id} to ${data.newStatus}` +
          (data.phaseStartField ? ` and set ${data.phaseStartField}` : ""),
      );
    } catch (error) {
      this.logger.error(
        `Failed to execute phase transition for vault ${data.vaultId}:`,
        error,
      );
      throw error;
    }
  }

  /**
   * Calculate multipliers and update claim amounts.
   * This is called AFTER decimals are finalized and all claims are created.
   *
   * Flow:
   * 1. Calculate acquire multipliers and recalculated claim amounts
   * 2. Update contributor claims with recalculated VT and lovelace amounts
   * 3. Return multipliers for on-chain metadata update
   *
   * @returns All data needed for updateVaultMetadataTx call
   */
  private async processMultipliersAndUpdateClaims(params: {
    vault: Vault;
    contributorClaims: Claim[];
    acquirerClaims: Claim[];
  }): Promise<{
    acquireMultiplier: [string, string | null, number][];
    adaDistribution: [string, string | null, number][];
  }> {
    const { vault, contributorClaims, acquirerClaims } = params;

    // Step 1: Calculate multipliers (pure calculation, no mutations)
    const {
      acquireMultiplier,
      adaDistribution,
      recalculatedClaimAmounts,
      recalculatedLovelaceAmounts,
    } = this.distributionCalculationService.calculateAcquireMultipliers({
      contributorsClaims: contributorClaims,
      acquirerClaims: acquirerClaims,
    });

    // Step 2: Update contributor claims with recalculated amounts to match smart contract calculation (qty × multiplier)
    if (
      recalculatedClaimAmounts.size > 0 ||
      recalculatedLovelaceAmounts.size > 0
    ) {
      const claimsToUpdate: Claim[] = [];
      for (const claim of contributorClaims) {
        const recalculatedVt = recalculatedClaimAmounts.get(claim.id);
        const recalculatedLovelace = recalculatedLovelaceAmounts.get(claim.id);
        const vtNeedsUpdate =
          recalculatedVt !== undefined &&
          String(recalculatedVt) !== claim.amount;
        const lovelaceNeedsUpdate =
          recalculatedLovelace !== undefined &&
          String(recalculatedLovelace) !== claim.lovelace_amount;

        if (vtNeedsUpdate || lovelaceNeedsUpdate) {
          if (vtNeedsUpdate) {
            claim.amount = String(recalculatedVt);
          }
          if (lovelaceNeedsUpdate) {
            claim.lovelace_amount = String(recalculatedLovelace);
          }
          claimsToUpdate.push(claim);
        }
      }
      if (claimsToUpdate.length > 0) {
        await this.claimRepository.save(claimsToUpdate);
        this.logger.log(
          `Updated ${claimsToUpdate.length} contributor claim amounts to match multiplier calculation`,
        );
      }
    }

    // Step 3: Log multiplier stats for verification
    const maxMultiplier = Math.max(...acquireMultiplier.map((m) => m[2]), 0);
    const minMultiplier = Math.min(
      ...acquireMultiplier.map((m) => m[2]).filter((m) => m > 0),
      Infinity,
    );
    const maxAdaDistribution = Math.max(...adaDistribution.map((d) => d[2]), 0);
    const minAdaDistribution = Math.min(
      ...adaDistribution.map((d) => d[2]).filter((d) => d > 0),
      Infinity,
    );

    this.logger.log(
      `Vault ${vault.id} final multiplier stats (decimals=${vault.ft_token_decimals}): ` +
        `maxMultiplier=${maxMultiplier}, minMultiplier=${minMultiplier === Infinity ? "N/A" : minMultiplier}, ` +
        `maxAdaDist=${maxAdaDistribution}, minAdaDist=${minAdaDistribution === Infinity ? "N/A" : minAdaDistribution}`,
    );

    return {
      acquireMultiplier,
      adaDistribution,
    };
  }

  /**
   * Validate total claim amounts against vault supply to detect multiplier underflow.
   * Sets vault to manual distribution mode if claim amounts are suspiciously low (<10% of supply).
   *
   * This prevents automatic distribution when integer multiplier truncation causes massive token loss.
   * Should be called after claims are created but BEFORE on-chain metadata update.
   *
   * @param vault - The vault being validated
   * @param claims - Array of contributor claims (acquirer claims not counted toward supply)
   * @param acquireMultiplier - The calculated multiplier array for Slack alert
   * @returns true if validation passed, false if vault was set to manual mode
   */
  private async validateClaimsBeforeDistribution(
    vault: Vault,
    claims: Partial<Claim>[],
    acquireMultiplier: [string, string | null, number][],
  ): Promise<boolean> {
    const totalClaimAmount = claims.reduce(
      (sum, claim) => sum + Number(claim.amount || 0),
      0,
    );
    const totalSupplyWithDecimals =
      vault.ft_token_supply * Math.pow(10, vault.ft_token_decimals);
    const minExpectedAmount = totalSupplyWithDecimals * 0.1; // 10% threshold
    const claimPercentage =
      totalSupplyWithDecimals > 0
        ? (totalClaimAmount / totalSupplyWithDecimals) * 100
        : 0;

    if (totalClaimAmount < minExpectedAmount) {
      this.logger.error(
        `🚨 CRITICAL: Vault ${vault.id} claim amounts are suspiciously low! ` +
          `Total claims: ${totalClaimAmount} (${claimPercentage.toFixed(2)}%), ` +
          `Expected: ${totalSupplyWithDecimals} (100%). ` +
          `This indicates multiplier underflow. Setting manual_distribution_mode = true.`,
      );

      // Set manual distribution mode to prevent automatic processing
      await this.vaultRepository.update(
        { id: vault.id },
        {
          manual_distribution_mode: true,
          distribution_in_progress: false,
        },
      );

      // Send Slack alert
      await this.alertsService.sendAlert("multiplier_underflow_detected", {
        vaultId: vault.id,
        vaultName: vault.name || vault.asset_vault_name,
        totalClaimAmount,
        totalSupplyWithDecimals,
        claimPercentage: claimPercentage.toFixed(2),
        decimals: vault.ft_token_decimals,
        contributorCount: claims.length,
        acquireMultiplier: JSON.stringify(acquireMultiplier),
        action: "Vault set to manual_distribution_mode for admin review",
      });

      this.logger.log(
        `Vault ${vault.id} distribution halted. Administrator must manually review multipliers and distribution.`,
      );

      return false; // Validation failed
    }

    this.logger.log(
      `Vault ${vault.id} claim validation passed: ${totalClaimAmount} base units ` +
        `(${claimPercentage.toFixed(2)}% of supply). Proceeding with distribution.`,
    );

    return true; // Validation passed
  }

  /**
   * Switch all custom price entries in asset whitelist to market pricing
   * Called when Contribution phase ends to ensure market-based valuations going forward
   *
   * @param vaultId - The ID of the vault
   */
  private async switchCustomPricesToMarket(vaultId: string): Promise<void> {
    try {
      const result = await this.assetsWhitelistRepository.update(
        {
          vault: { id: vaultId },
          valuation_method: "custom",
        },
        {
          valuation_method: "market",
          custom_price_ada: null, // Clear custom price since we're switching to market
          custom_price_native_wei: null,
        },
      );

      if (result.affected && result.affected > 0) {
        this.logger.log(
          `Vault ${vaultId}: Switched ${result.affected} asset whitelist entries from custom to market pricing`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Failed to switch custom prices to market for vault ${vaultId}:`,
        error,
      );
      // Don't throw - continue with price update even if this fails
    }
  }

  private async handlePublishedToContribution(): Promise<void> {
    // Handle immediate start vaults
    const immediateStartVaults = await this.vaultRepository
      .createQueryBuilder("vault")
      .leftJoin("transactions", "tx", "tx.vault_id = vault.id")
      .where("vault.vault_status = :status", { status: VaultStatus.published })
      .andWhere("vault.contract_address IS NOT NULL")
      .andWhere("vault.is_acquire_only IS NOT TRUE")
      .andWhere("vault.contribution_open_window_type = :type", {
        type: ContributionWindowType.uponVaultLaunch,
      })
      .andWhere("tx.type = :txType", { txType: TransactionType.createVault })
      .andWhere("tx.status = :txStatus", {
        txStatus: TransactionStatus.confirmed,
      })
      .getMany();

    for (const vault of immediateStartVaults) {
      await this.executePhaseTransition({
        vaultId: vault.id,
        newStatus: VaultStatus.contribution,
        phaseStartField: "contribution_phase_start",
        newScStatus: SmartContractVaultStatus.OPEN,
      });
    }

    // Handle custom start time vaults
    const customStartVaults = await this.vaultRepository
      .createQueryBuilder("vault")
      .leftJoin("transactions", "tx", "tx.vault_id = vault.id")
      .where("vault.vault_status = :status", { status: VaultStatus.published })
      .andWhere("vault.contribution_open_window_type = :type", {
        type: ContributionWindowType.custom,
      })
      .andWhere("vault.contribution_open_window_time IS NOT NULL")
      .andWhere("vault.contract_address IS NOT NULL")
      .andWhere("vault.is_acquire_only IS NOT TRUE")
      .andWhere("tx.type = :txType", { txType: TransactionType.createVault })
      .andWhere("tx.status = :txStatus", {
        txStatus: TransactionStatus.confirmed,
      })
      .getMany();

    for (const vault of customStartVaults) {
      const transitionTime = new Date(vault.contribution_open_window_time);
      const now = new Date();

      // Only execute if the custom start time has arrived
      if (now >= transitionTime) {
        await this.executePhaseTransition({
          vaultId: vault.id,
          newStatus: VaultStatus.contribution,
          phaseStartField: "contribution_phase_start",
          newScStatus: SmartContractVaultStatus.OPEN,
        });
      }
      // Otherwise, skip - the cron will pick it up when time arrives
    }
  }

  /**
   * Handles transition from Contribution phase to Acquire phase.
   * Validates contributed assets against vault's asset whitelist and threshold requirements.
   * If validation fails, vault is marked as Failed and transition to Acquire is blocked.
   * If vault has 0% tokens for acquirers, it skips Acquire phase and transitions directly to Governance after contribution window ends, while still performing validation and potential failure if requirements are not met.
   *
   * Validation scenarios:
   *
   * - Scenario 1: Vault has assets, policy has 1 asset, min=1, max=5 → ✅ PASS (soft requirement, within max)
   * - Scenario 2: Vault has assets, some specific policy has 0 assets, min=1, max=5 → ✅ PASS (soft requirement ignores min)
   * - Scenario 3: Vault has assets, policy has 1 asset, min=2, max=5 → ❌ FAIL (below required minimum)
   * - Scenario 4: Vault has no assets, any policy → ❌ FAIL (no contributions)
   */
  private async handleContributionToAcquire(): Promise<void> {
    const now = new Date();

    // Skip vaults with manual_distribution = true from automatic phase transitions
    // Manual distribution vaults require admin intervention and should not auto-transition
    const contributionVaults = await this.vaultRepository
      .createQueryBuilder("vault")
      .where("vault.vault_status = :status", {
        status: VaultStatus.contribution,
      })
      .andWhere("vault.contribution_phase_start IS NOT NULL")
      .andWhere("vault.contribution_duration IS NOT NULL")
      .andWhere(
        `vault.contribution_phase_start + (vault.contribution_duration * interval '1 millisecond') <= :now`,
        {
          now,
        },
      )
      // EVM (Robinhood) vaults use handleEvmAcquireToLocked / airdrop cron for
      // their end-of-contribution flow. Never run the Cardano pricing +
      // multiplier math against them.
      .andWhere(`(vault.chain_type IS NULL OR vault.chain_type <> :evmChain)`, {
        evmChain: ChainType.robinhood,
      })
      .andWhere("vault.id NOT IN (:...processingIds)", {
        processingIds:
          this.processingVaults.size > 0
            ? Array.from(this.processingVaults)
            : ["00000000-0000-0000-0000-000000000000"], // Dummy UUID to avoid empty array
      })
      .andWhere(
        "(vault.manual_distribution_mode IS NULL OR vault.manual_distribution_mode = :manualDist)",
        {
          manualDist: false,
        },
      )
      .leftJoinAndSelect("vault.owner", "owner")
      .leftJoinAndSelect("vault.assets_whitelist", "assets_whitelist")
      .leftJoinAndSelect(
        "vault.assets",
        "assets",
        "assets.deleted = :deleted",
        { deleted: false },
      )
      .getMany();

    for (const vault of contributionVaults) {
      // Skip if vault is already being processed (double-check in case of race condition)
      if (this.processingVaults.has(vault.id)) {
        continue;
      }

      // Check for failed update-vault transactions
      const failedTransactionsCount = await this.transactionsRepository.count({
        where: {
          vault_id: vault.id,
          type: TransactionType.updateVault,
          status: TransactionStatus.failed,
        },
      });

      if (failedTransactionsCount >= this.MAX_FAILED_ATTEMPTS) {
        this.logger.warn(
          `Skipping vault ${vault.id} - exceeded max failed attempts (${failedTransactionsCount}/${this.MAX_FAILED_ATTEMPTS}) for update-vault transactions`,
        );
        continue;
      }

      await this.transactionsService.syncVaultTransactions(vault.id);

      // Check if vault has any contributed assets (excluding fee-type assets)
      const contributedAssets = vault.assets.filter(
        (asset) => asset.origin_type === AssetOriginType.CONTRIBUTED,
      );

      if (contributedAssets.length === 0) {
        this.logger.warn(
          `Vault ${vault.id} has no contributed assets. Failing vault.`,
        );

        const response = await this.vaultManagingService.updateVaultMetadataTx({
          vault,
          vaultStatus: SmartContractVaultStatus.CANCELLED,
        });
        await this.claimsService.createCancellationClaims(
          vault,
          "no_contributions",
        );
        await this.executePhaseTransition({
          vaultId: vault.id,
          newStatus: VaultStatus.failed,
          newScStatus: SmartContractVaultStatus.CANCELLED,
          txHash: response.txHash,
          failureReason: VaultFailureReason.NO_CONTRIBUTIONS,
          failureDetails: {
            message: "No assets were contributed to the vault",
            totalAssets: vault.assets.length,
            contributedAssets: 0,
          },
        });

        continue;
      }

      const policyIdCounts = contributedAssets.reduce(
        (counts, asset) => {
          if (!counts[asset.policy_id]) {
            counts[asset.policy_id] = 0;
          }
          // Use centralized normalization logic from Asset entity
          counts[asset.policy_id] += asset.normalizedQuantity;
          return counts;
        },
        {} as Record<string, number>,
      );

      let assetsWithinThreshold = true;
      const thresholdViolations: Array<{
        policyId: string;
        count: number;
        min: number;
        max: number;
      }> = [];

      // Check if vault has at least one contributed asset (already validated above)
      const hasAnyAssets = contributedAssets.length > 0;

      if (vault.assets_whitelist && vault.assets_whitelist.length > 0) {
        for (const whitelistItem of vault.assets_whitelist) {
          const policyId = whitelistItem.policy_id;
          const count = Number(policyIdCounts[policyId]) || 0;
          const minRequired = Number(whitelistItem.asset_count_cap_min);
          const maxAllowed = Number(whitelistItem.asset_count_cap_max);

          // Apply soft requirement logic:
          // If vault has assets AND min requirement is 1,
          // then skip MINIMUM validation (soft requirement)
          // BUT still enforce MAXIMUM validation
          const isSoftRequirement = hasAnyAssets && minRequired === 1;

          // Check minimum threshold (skip if soft requirement)
          const violatesMinimum = !isSoftRequirement && count < minRequired;

          // Always check maximum threshold (even for soft requirements)
          const violatesMaximum = count > maxAllowed;

          if (violatesMinimum || violatesMaximum) {
            assetsWithinThreshold = false;
            thresholdViolations.push({
              policyId,
              count,
              min: minRequired,
              max: maxAllowed,
            });
          }
        }

        if (!assetsWithinThreshold) {
          this.logger.warn(
            `Vault ${vault.id} assets do not meet threshold requirements: ${JSON.stringify(thresholdViolations)}`,
          );

          // Check for failed transactions before attempting cancellation update
          if (failedTransactionsCount >= this.MAX_FAILED_ATTEMPTS) {
            this.logger.warn(
              `Skipping vault ${vault.id} cancellation update - exceeded max failed attempts (${failedTransactionsCount}/${this.MAX_FAILED_ATTEMPTS}) for update-vault transactions`,
            );
            continue;
          }

          const response =
            await this.vaultManagingService.updateVaultMetadataTx({
              vault,
              vaultStatus: SmartContractVaultStatus.CANCELLED,
            });
          await this.claimsService.createCancellationClaims(
            vault,
            "threshold_violation",
          );
          await this.executePhaseTransition({
            vaultId: vault.id,
            newStatus: VaultStatus.failed,
            newScStatus: SmartContractVaultStatus.CANCELLED,
            txHash: response.txHash,
            failureReason: VaultFailureReason.ASSET_THRESHOLD_VIOLATION,
            failureDetails: {
              message: "Assets do not meet threshold requirements",
              thresholdViolations,
            },
          });

          continue;
        }
      }

      // Check if vault should skip acquire phase (Acquirers % = 0%)
      if (Number(vault.tokens_for_acquires) === 0) {
        this.logger.log(
          `Vault ${vault.id} has 0% tokens for acquirers. ` +
            `Skipping acquire phase and transitioning directly to governance.`,
        );

        // Calculate distributions without acquire phase
        // FDV = TVL of contributed assets
        // All VT goes to contributors (minus LP if ADA was contributed)

        // Skip to governance immediately after contribution window ends
        try {
          this.processingVaults.add(vault.id);
          await this.executeContributionDirectToGovernance(vault);
        } finally {
          this.processingVaults.delete(vault.id);
        }
        return;
      } else {
        try {
          this.processingVaults.add(vault.id);
          await this.executeContributionToAcquireTransition(vault);
        } finally {
          this.processingVaults.delete(vault.id);
        }
      }
    }
  }

  /** H-2/H-3: drop contributions whose UTxO was spent outside the backend before counting them. */
  private async reconcileOnChain(vault: Vault): Promise<void> {
    if (vault.chain_type === ChainType.robinhood) return;
    try {
      const { released } =
        await this.transactionsService.reconcileCardanoContributionUtxos(
          vault.id,
        );
      if (released.length) {
        await this.alertsService.sendAlert(
          "contribution_utxo_spent_externally",
          {
            vaultId: vault.id,
            vaultName: vault.name || vault.asset_vault_name,
            count: released.length,
            details: JSON.stringify(released),
            action:
              "Transactions marked refunded and assets released; they no longer count toward this vault",
          },
        );
      }
    } catch (error) {
      this.logger.error(
        `[reconcile] vault ${vault.id} failed: ${(error as Error).message}`,
      );
    }
  }

  /** Periodic monitoring of open Cardano vaults (H-2 has no on-chain fix for existing vaults). */
  @Cron(CronExpression.EVERY_30_MINUTES)
  async monitorCardanoContributionUtxos(): Promise<void> {
    const vaults = await this.vaultRepository.find({
      where: {
        chain_type: Not(ChainType.robinhood),
        vault_status: In([
          VaultStatus.contribution,
          VaultStatus.acquire,
          VaultStatus.expansion,
          VaultStatus.acquire_expansion,
        ]),
      },
      select: ["id", "name", "asset_vault_name", "chain_type"],
    });
    for (const vault of vaults) {
      await this.reconcileOnChain(vault);
    }
  }

  private async executeContributionToAcquireTransition(
    vault: Vault,
  ): Promise<void> {
    try {
      await this.reconcileOnChain(vault);

      // Step 1: Switch all custom prices to market prices in the asset whitelist
      await this.switchCustomPricesToMarket(vault.id);

      // Step 2: Update asset prices from market (DexHunter for FTs, WayUp for NFTs)
      try {
        await this.taptoolsService.updateAssetPrices([vault.id]);
      } catch (error) {
        this.logger.error(
          `Failed to update asset prices for vault ${vault.id}:`,
          error,
        );
      }

      // Step 3: Recalculate and persist vault TVL with updated market prices
      await this.taptoolsService.updateMultipleVaultTotals([vault.id]);

      // Reload vault to get fresh TVL values
      const freshVault: Pick<
        Vault,
        | "id"
        | "total_assets_cost_ada"
        | "total_assets_cost_usd"
        | "tokens_for_acquires"
        | "acquire_reserve"
      > = await this.vaultRepository.findOne({
        where: { id: vault.id },
        select: [
          "id",
          "total_assets_cost_ada",
          "total_assets_cost_usd",
          "tokens_for_acquires",
          "acquire_reserve",
        ],
      });

      vault.total_assets_cost_ada = freshVault.total_assets_cost_ada;
      vault.total_assets_cost_usd = freshVault.total_assets_cost_usd;

      // Calculate threshold Price
      vault.require_reserved_cost_ada =
        vault.total_assets_cost_ada *
        (vault.tokens_for_acquires * 0.01) *
        (vault.acquire_reserve * 0.01);
      vault.require_reserved_cost_usd =
        vault.total_assets_cost_usd *
        (vault.tokens_for_acquires * 0.01) *
        (vault.acquire_reserve * 0.01);

      const emitContributionCompleteEvent = async (): Promise<void> => {
        try {
          const assets = await this.assetsRepository.find({
            where: { vault: { id: vault.id }, deleted: false },
            relations: ["added_by"],
          });

          const contributorIds = [
            ...new Set(
              assets.map((asset) => asset.added_by?.id).filter(Boolean),
            ),
          ];
          this.eventEmitter.emit("vault.contribution_complete", {
            vaultId: vault.id,
            vaultName: vault.name,
            totalValueLocked: vault.total_assets_cost_ada || 0,
            contributorIds,
          });
        } catch (error) {
          this.logger.error(
            `Error emitting contribution complete event for vault ${vault.id}:`,
            error,
          );
        }
      };

      // For immediate acquire start
      if (
        vault.acquire_open_window_type ===
        InvestmentWindowType.uponAssetWindowClosing
      ) {
        await this.executePhaseTransition({
          vaultId: vault.id,
          newStatus: VaultStatus.acquire,
          phaseStartField: "acquire_phase_start",
        });
        await emitContributionCompleteEvent();
      }
      // For custom acquire start time
      else if (
        vault.acquire_open_window_type === InvestmentWindowType.custom &&
        vault.acquire_open_window_time
      ) {
        const now = new Date();
        const customTime = new Date(vault.acquire_open_window_time);

        if (now >= customTime) {
          await this.executePhaseTransition({
            vaultId: vault.id,
            newStatus: VaultStatus.acquire,
            phaseStartField: "acquire_phase_start",
          });
          await emitContributionCompleteEvent();
        }
        // Otherwise, skip - the cron will pick it up when time arrives
      }
    } catch (error) {
      this.logger.error(
        `Error executing contribution to acquire transition for vault ${vault.id}`,
        error,
      );
    }
  }

  /**
   * Check for vaults in Acquire phase that have reached their deadline
   * Triggers transition to Governance phase (or failure if threshold not met)
   * Skips vaults with too many failed update-vault transaction attempts
   *
   * Flow:
   * 1. Fetch vaults in Acquire phase that have passed their acquire window deadline
   * 2. For each vault, check if it meets the acquire threshold (total ADA acquired >= required threshold)
   * 3. If threshold met, calculate distributions, update on-chain metadata, and transition to Governance phase
   * 4. If threshold not met, update on-chain metadata to Cancelled, create cancellation claims, and transition to Failed status
   * 5. Emit events for notifications on both success and failure outcomes
   *
   * Note: This function is designed to be idempotent and can safely be retried in case of failures, as it checks the current status of the vault before attempting any transitions.
   */
  private async handleAcquireToGovernance(): Promise<void> {
    const now = new Date();

    // Skip vaults with manual_distribution = true from automatic phase transitions
    // Manual distribution vaults require admin intervention and should not auto-transition
    const acquireVaults = await this.vaultRepository
      .createQueryBuilder("vault")
      .where("vault.vault_status = :status", { status: VaultStatus.acquire })
      .andWhere("vault.acquire_phase_start IS NOT NULL")
      .andWhere("vault.acquire_window_duration IS NOT NULL")
      .andWhere(
        `vault.acquire_phase_start + (vault.acquire_window_duration * interval '1 millisecond') <= :now`,
        {
          now,
        },
      )
      .andWhere("vault.is_acquire_only IS NOT TRUE")
      // EVM (Robinhood) vaults are handled by handleEvmAcquireToLocked instead.
      .andWhere(`(vault.chain_type IS NULL OR vault.chain_type <> :evmChain)`, {
        evmChain: "robinhood",
      })
      .andWhere("vault.id NOT IN (:...processingIds)", {
        processingIds:
          this.processingVaults.size > 0
            ? Array.from(this.processingVaults)
            : ["00000000-0000-0000-0000-000000000000"], // Dummy UUID to avoid empty array
      })
      .andWhere(
        "(vault.manual_distribution_mode IS NULL OR vault.manual_distribution_mode = :manualDist)",
        {
          manualDist: false,
        },
      )
      .leftJoinAndSelect("vault.owner", "owner")
      .leftJoinAndSelect("vault.assets", "assets")
      .getMany();

    if (acquireVaults.length === 0) {
      return;
    }

    // I want to get all failed transaction for vault with type update-vault. If there is more than MAX_FAILED_ATTEMPTS. I will skip the vault processing

    for (const vault of acquireVaults) {
      const failedTransactionsCount = await this.transactionsRepository.count({
        where: {
          vault_id: vault.id,
          type: TransactionType.updateVault,
          status: TransactionStatus.failed,
        },
      });

      if (failedTransactionsCount >= this.MAX_FAILED_ATTEMPTS) {
        this.logger.warn(
          `Skipping vault ${vault.id} - exceeded max failed attempts (${failedTransactionsCount}/${this.MAX_FAILED_ATTEMPTS}) for update-vault transactions`,
        );
        continue;
      }
      try {
        this.processingVaults.add(vault.id);
        await this.executeAcquireToGovernanceTransition(vault);
      } finally {
        this.processingVaults.delete(vault.id);
      }
    }
  }

  /**
   * Handle transition from Acquire phase to Governance phase
   * Triggered when acquire phase ends - calculates token distribution and creates claims
   *
   * Flow:
   * 1. Sync and fetch all acquire & contribute transactions
   * 2. Calculate total ADA acquired and total value of contributed assets
   * 3. Check if acquire threshold is met (totalAcquiredAda >= requiredThresholdAda)
   *
   * If threshold met (Success):
   * - Calculate LP tokens (VT + ADA) based on LP percentage
   * - Create LP claim if liquidity meets minimum threshold
   * - Calculate and create acquirer claims (VT tokens based on ADA sent)
   * - Calculate and create contributor claims (VT tokens + ADA based on asset value)
   * - Calculate multipliers and ADA distribution ratios
   * - Update vault metadata on-chain with status SUCCESSFUL
   * - Transition vault to 'locked' status (governance phase)
   * - Emit success events for notifications
   *
   * If threshold not met (Failure):
   * - Update vault metadata on-chain with status CANCELLED
   * - Create cancellation claims for refunds
   * - Transition vault to 'failed' status
   * - Emit failure events for notifications
   *
   * Pricing:
   * - FT assets: Uses DexHunter
   * - NFT assets:  WayUp Marketplace
   * - Fallback to hardcoded prices if API fails
   */
  private async executeAcquireToGovernanceTransition(
    vault: Vault,
  ): Promise<void> {
    try {
      await this.reconcileOnChain(vault);

      // Sync transactions one more time
      await this.transactionsService.syncVaultTransactions(vault.id);

      try {
        await this.taptoolsService.updateAssetPrices([vault.id]);
      } catch (error) {
        this.logger.error(
          `Failed to update asset prices for vault ${vault.id}:`,
          error,
        );
      }

      // 1. First get all relevant transactions for this vault
      const acquisitionTransactions = await this.transactionsRepository.find({
        where: {
          vault_id: vault.id,
          type: TransactionType.acquire,
          status: TransactionStatus.confirmed,
        },
        relations: ["user"],
        order: { created_at: "ASC" },
      });

      // Calculate total ADA from acquisitions
      let totalAcquiredAda = 0;
      const userAcquiredAdaMap: Record<string, number> = {};

      // Group acquisition transactions by user for total calculations
      for (const tx of acquisitionTransactions) {
        if (!tx.user_id) continue;

        totalAcquiredAda += tx.amount || 0;

        // Track total per user for later calculations
        if (!userAcquiredAdaMap[tx.user_id]) {
          userAcquiredAdaMap[tx.user_id] = 0;
        }
        userAcquiredAdaMap[tx.user_id] += tx.amount || 0;
      }

      const contributionTransactions = await this.transactionsRepository.find({
        where: {
          vault_id: vault.id,
          type: TransactionType.contribute,
          status: TransactionStatus.confirmed,
        },
        relations: ["user"],
        order: { created_at: "ASC" },
      });

      // Calculate total value of contributed assets
      let totalContributedValueAda = 0;
      const contributionValueByTransaction: Record<string, number> = {};
      const userContributedValueMap: Record<string, number> = {};
      const uniqueAssets = new Map<
        string,
        {
          policyId: string;
          assetName: string;
          totalValueAda: number;
          totalQuantity: number;
          userId: string;
          txId: string;
          assetId: string;
        }
      >();

      // Process contributed assets to calculate their value
      for (const tx of contributionTransactions) {
        if (!tx.user_id) continue;

        // Get assets associated with this transaction
        const txAssets = await this.assetsRepository.find({
          where: {
            transaction: { id: tx.id },
            origin_type: AssetOriginType.CONTRIBUTED,
            deleted: false,
          },
        });

        let transactionValueAda = 0;

        // Calculate value of assets in this transaction
        for (const asset of txAssets) {
          const assetKey = `${asset.policy_id}:${asset.asset_id}`;

          try {
            const quantity = asset.quantity || 1;
            const assetValueAda = asset.valueAda;
            transactionValueAda += assetValueAda;

            if (uniqueAssets.has(assetKey)) {
              const existing = uniqueAssets.get(assetKey)!;
              existing.totalValueAda += assetValueAda;
              existing.totalQuantity += quantity;
            } else {
              uniqueAssets.set(assetKey, {
                policyId: asset.policy_id,
                assetName: asset.asset_id,
                totalValueAda: assetValueAda,
                totalQuantity: quantity,
                userId: tx.user.id,
                txId: tx.id,
                assetId: asset.id,
              });
            }
          } catch (error) {
            this.logger.error(
              `Error getting price for asset ${asset.policy_id}.${asset.asset_id}:`,
              error.message,
            );
          }
        }

        // Store value of this transaction
        contributionValueByTransaction[tx.id] = transactionValueAda;
        totalContributedValueAda += transactionValueAda;

        // Track total per user for proportional distribution
        if (!userContributedValueMap[tx.user.id]) {
          userContributedValueMap[tx.user.id] = 0;
        }
        userContributedValueMap[tx.user.id] += transactionValueAda;
      }

      const requiredThresholdAda =
        totalContributedValueAda *
        vault.tokens_for_acquires *
        0.01 *
        vault.acquire_reserve *
        0.01;
      const meetsThreshold = totalAcquiredAda >= requiredThresholdAda;

      await this.vaultRepository.update(
        { id: vault.id },
        { total_acquired_value_ada: totalAcquiredAda },
      );

      this.logger.log(
        `Total acquired ADA across all users in vault ${vault.id}: ${totalAcquiredAda}, ` +
          `Total contributed value ADA: ${totalContributedValueAda}` +
          `Required: ${requiredThresholdAda} ADA`,
      );

      if (meetsThreshold) {
        // Use raw units for claim calculations (on-chain minting needs decimal-adjusted amounts)
        const vtSupply =
          vault.ft_token_supply * 10 ** vault.ft_token_decimals || 0;
        const ASSETS_OFFERED_PERCENT = vault.tokens_for_acquires * 0.01;
        const LP_PERCENT = vault.liquidity_pool_contribution * 0.01;
        // 3. Calculate LP Tokens
        const {
          lpAdaAmount,
          lpVtAmount,
          vtPrice,
          fdv,
          adjustedVtLpAmount,
          adaPairMultiplier,
          lpMultiplierRatio,
        } = this.distributionCalculationService.calculateLpTokens({
          vtSupply,
          totalAcquiredAda,
          totalContributedValueAda,
          assetsOfferedPercent: ASSETS_OFFERED_PERCENT,
          lpPercent: LP_PERCENT,
        });

        // Check if LP is configured and validate minimum threshold
        const lpAdaInLovelace = Math.floor(lpAdaAmount * 1_000_000);
        const minLpLiquidity =
          this.systemSettingsService.lpRecommendedMinLiquidity;
        const hasLpConfigured = vault.liquidity_pool_contribution > 0;

        if (hasLpConfigured && lpAdaInLovelace < minLpLiquidity) {
          // Vault has LP configured but doesn't meet minimum threshold - FAIL the vault
          this.logger.error(
            `Vault ${vault.id} FAILED: LP configured but insufficient liquidity. ` +
              `LP ADA: ${lpAdaAmount} ADA (${lpAdaInLovelace} lovelace) is below ` +
              `required minimum ${minLpLiquidity / 1_000_000} ADA (${minLpLiquidity} lovelace). ` +
              `Vault will transition to FAILED status and users will be refunded.`,
          );

          // Transition vault to failed status
          const cancellationResponse =
            await this.vaultManagingService.updateVaultMetadataTx({
              vault,
              acquireMultiplier: [],
              adaDistribution: [],
              adaPairMultiplier: 0,
              vaultStatus: SmartContractVaultStatus.CANCELLED,
            });

          if (!cancellationResponse.txHash) {
            this.logger.error(
              `Failed to get txHash for vault ${vault.id} cancellation transaction`,
            );
            return;
          }

          await this.claimsService.createCancellationClaims(
            vault,
            "insufficient_lp_liquidity",
          );

          await this.executePhaseTransition({
            vaultId: vault.id,
            newStatus: VaultStatus.failed,
            newScStatus: SmartContractVaultStatus.CANCELLED,
            txHash: cancellationResponse.txHash,
            failureReason: VaultFailureReason.INSUFFICIENT_LP_LIQUIDITY,
            failureDetails: {
              lpAdaAmount,
              lpAdaInLovelace,
              minLpLiquidity,
              minLpLiquidityAda: minLpLiquidity / 1_000_000,
              message: `LP liquidity ${lpAdaAmount} ADA is below required minimum ${minLpLiquidity / 1_000_000} ADA`,
            },
          });

          this.eventEmitter.emit("vault.failed", {
            vaultId: vault.id,
            vaultName: vault.name,
            reason: VaultFailureReason.INSUFFICIENT_LP_LIQUIDITY,
            lpAdaAmount,
            minLpLiquidityAda: minLpLiquidity / 1_000_000,
          });

          return;
        }

        // STEP 3.5: Check decimal precision BEFORE creating any claims
        // This avoids needing to recalculate everything later
        const minAcquirerMultiplier =
          vtSupply > 0 && totalAcquiredAda > 0
            ? Math.floor(
                ((vtSupply - lpVtAmount) * ASSETS_OFFERED_PERCENT) /
                  totalAcquiredAda,
              )
            : Infinity;

        this.logger.log(
          `Vault ${vault.id} pre-claim decimal check: ` +
            `minAcquirerMultiplier=${minAcquirerMultiplier === Infinity ? "N/A" : minAcquirerMultiplier}, ` +
            `lpMultiplierRatio=${lpMultiplierRatio?.toFixed(4) || "N/A"}, ` +
            `currentDecimals=${vault.ft_token_decimals}`,
        );

        const optimalDecimals =
          this.distributionCalculationService.calculateOptimalDecimals(
            vault.ft_token_supply || 1_000_000,
            minAcquirerMultiplier === Infinity
              ? undefined
              : minAcquirerMultiplier,
            lpMultiplierRatio,
          );

        // Upgrade decimals if needed (before creating any claims)
        let finalVtSupply = vtSupply;
        let finalLpVtAmount = lpVtAmount;
        let finalAdjustedVtLpAmount = adjustedVtLpAmount;
        let finalAdaPairMultiplier = adaPairMultiplier;

        if (optimalDecimals > vault.ft_token_decimals) {
          const oldDecimals = vault.ft_token_decimals;
          const decimalMultiplier = Math.pow(10, optimalDecimals - oldDecimals);

          this.logger.log(
            `Upgrading vault ${vault.id} decimals from ${oldDecimals} to ${optimalDecimals} ` +
              `BEFORE creating claims (multiplier: ${decimalMultiplier}x)`,
          );

          vault.ft_token_decimals = optimalDecimals;
          await this.vaultRepository.update(vault.id, {
            ft_token_decimals: optimalDecimals,
          });

          // Recalculate all values with new decimals
          finalVtSupply = vault.ft_token_supply * Math.pow(10, optimalDecimals);

          const recalculatedLp =
            this.distributionCalculationService.calculateLpTokens({
              vtSupply: finalVtSupply,
              totalAcquiredAda,
              totalContributedValueAda,
              assetsOfferedPercent: ASSETS_OFFERED_PERCENT,
              lpPercent: LP_PERCENT,
            });

          finalLpVtAmount = recalculatedLp.lpVtAmount;
          finalAdjustedVtLpAmount = recalculatedLp.adjustedVtLpAmount;
          finalAdaPairMultiplier = recalculatedLp.adaPairMultiplier;

          this.logger.log(
            `Recalculated with ${optimalDecimals} decimals: ` +
              `vtSupply=${finalVtSupply}, lpVtAmount=${finalLpVtAmount}, ` +
              `adjustedVtLpAmount=${finalAdjustedVtLpAmount}, adaPairMultiplier=${finalAdaPairMultiplier}`,
          );
        } else if (optimalDecimals < vault.ft_token_decimals) {
          this.logger.log(
            `Keeping vault ${vault.id} decimals at ${vault.ft_token_decimals} (optimal: ${optimalDecimals}, but never downgrade)`,
          );
        }

        // Now create claims with final (correct) decimal values
        try {
          if (finalAdjustedVtLpAmount > 0 && lpAdaAmount > 0) {
            const existingLpClaim = await this.claimRepository.findOne({
              where: { vault: { id: vault.id }, type: ClaimType.LP },
            });

            if (existingLpClaim) {
              // Update existing claim with recalculated amounts (handles decimal upgrades)
              await this.claimRepository.update(existingLpClaim.id, {
                amount: String(finalAdjustedVtLpAmount),
                lovelace_amount: String(lpAdaInLovelace),
              });
              this.logger.log(
                `Updated existing LP claim: ${finalAdjustedVtLpAmount} VT tokens, ${lpAdaAmount} ADA ` +
                  `(decimals=${vault.ft_token_decimals})`,
              );
            } else {
              await this.claimRepository.save({
                vault: { id: vault.id },
                type: ClaimType.LP,
                amount: String(finalAdjustedVtLpAmount),
                status: ClaimStatus.AVAILABLE,
                lovelace_amount: String(lpAdaInLovelace),
              });

              this.logger.log(
                `Created LP claim: ${finalAdjustedVtLpAmount} VT tokens, ${lpAdaAmount} ADA`,
              );
            }
          } else {
            this.logger.log(
              `No LP claim created (LP % = ${vault.liquidity_pool_contribution}%, ` +
                `LP VT: ${finalAdjustedVtLpAmount}, LP ADA: ${lpAdaAmount})`,
            );
          }
        } catch (error) {
          this.logger.error(
            `Failed to create LP claim for vault ${vault.id}:`,
            error,
          );
        }

        // 4. Create claims for each acquisition transaction (using finalVtSupply and finalLpVtAmount)
        const acquirerClaims: Partial<Claim>[] = [];
        for (const tx of acquisitionTransactions) {
          if (!tx.user || !tx.user.id) continue;

          const userId = tx.user.id;
          const adaSent = tx.amount || 0;

          // Skip transactions with zero amount
          if (adaSent <= 0) continue;

          try {
            // Check if a claim for this transaction already exists
            const claimExists = await this.claimRepository.exists({
              where: {
                transaction: { id: tx.id },
                type: ClaimType.ACQUIRER,
              },
            });

            if (claimExists) {
              continue;
            }

            const { vtReceived, multiplier } =
              this.distributionCalculationService.calculateAcquirerTokens({
                adaSent,
                totalAcquiredValueAda: totalAcquiredAda,
                lpAdaAmount,
                lpVtAmount: finalLpVtAmount,
                vtPrice,
                vtSupply: finalVtSupply,
                ASSETS_OFFERED_PERCENT,
              });

            const claim = this.claimRepository.create({
              user: { id: userId },
              vault: { id: vault.id },
              type: ClaimType.ACQUIRER,
              amount: String(vtReceived),
              status: ClaimStatus.PENDING,
              transaction: { id: tx.id },
              multiplier: multiplier,
              is_treasury_claim: vault.is_acquire_only === true,
            });
            acquirerClaims.push(claim);
          } catch (error) {
            this.logger.error(
              `Failed to create acquirer claim for user ${userId} transaction ${tx.id}:`,
              error,
            );
          }
        }

        if (acquirerClaims.length > 0) {
          try {
            const minMultiplier = Math.min(
              ...acquirerClaims.map((c) => c.multiplier),
            );

            for (const claim of acquirerClaims) {
              const transaction = acquisitionTransactions.find(
                (tx) => tx.id === claim.transaction.id,
              );
              claim.amount = String(minMultiplier * transaction.amount);
              claim.multiplier = minMultiplier;
            }

            await this.claimRepository.save(acquirerClaims);
          } catch (error) {
            this.logger.error(
              `Failed to save batch of acquirer claims:`,
              error,
            );
          }
        }

        // 5. Create claims for each contribution transaction
        const contributorClaims: Partial<Claim>[] = [];
        for (const tx of contributionTransactions) {
          if (!tx.user || !tx.user.id) continue;

          const userId = tx.user.id;
          const txValueAda = contributionValueByTransaction[tx.id] || 0;

          // Skip transactions with zero value
          if (txValueAda <= 0) continue;

          try {
            // Check if a claim for this transaction already exists
            const claimExists = await this.claimRepository.exists({
              where: {
                transaction: { id: tx.id },
                type: ClaimType.CONTRIBUTOR,
              },
            });

            if (claimExists) {
              continue;
            }

            const userTotalValue = userContributedValueMap[userId] || 0;

            // Single method call to get all values
            const contributorResult =
              this.distributionCalculationService.calculateContributorTokens({
                txContributedValue: txValueAda,
                userTotalValue,
                totalAcquiredAda,
                totalTvl: totalContributedValueAda,
                lpAdaAmount,
                lpVtAmount: finalLpVtAmount,
                vtSupply: finalVtSupply,
                ASSETS_OFFERED_PERCENT,
              });

            // Create claim with all calculated values
            const claim = this.claimRepository.create({
              user: { id: userId },
              vault: { id: vault.id },
              type: ClaimType.CONTRIBUTOR,
              amount: String(contributorResult.vtAmount),
              status: ClaimStatus.PENDING, // Move to active after successful Extraction
              transaction: { id: tx.id },
              lovelace_amount: String(contributorResult.lovelaceAmount),
            });

            contributorClaims.push(claim);
          } catch (error) {
            this.logger.error(
              `Failed to create contributor claim for user ${userId} transaction ${tx.id}:`,
              error,
            );
          }
        }

        if (contributorClaims.length > 0) {
          try {
            await this.claimRepository.save(contributorClaims);
          } catch (error) {
            this.logger.error(
              `Failed to save batch of acquirer claims:`,
              error,
            );
          }
        }

        const finalClaims = await this.claimRepository.find({
          where: {
            vault: { id: vault.id },
            type: In([ClaimType.CONTRIBUTOR, ClaimType.ACQUIRER, ClaimType.LP]),
          },
          relations: ["transaction", "transaction.assets"],
          order: { created_at: "ASC" },
        });

        const finalContributorClaims = finalClaims.filter(
          (cl) => cl.type === ClaimType.CONTRIBUTOR,
        );
        const finalAcquirerClaims = finalClaims.filter(
          (cl) => cl.type === ClaimType.ACQUIRER,
        );

        // Calculate multipliers and update claim amounts (decimals already finalized)
        const { acquireMultiplier, adaDistribution } =
          await this.processMultipliersAndUpdateClaims({
            vault,
            contributorClaims: finalContributorClaims,
            acquirerClaims: finalAcquirerClaims,
          });

        // Validate claim amounts — include acquirer claims so 100% acquirer vaults pass
        const validationPassed = await this.validateClaimsBeforeDistribution(
          vault,
          [...finalContributorClaims, ...finalAcquirerClaims],
          acquireMultiplier,
        );

        if (!validationPassed) {
          return; // Vault set to manual mode, exit early
        }

        // Submit single update transaction with all multipliers
        const response = await this.vaultManagingService.updateVaultMetadataTx({
          vault,
          acquireMultiplier,
          adaDistribution,
          adaPairMultiplier: finalAdaPairMultiplier,
          vaultStatus: SmartContractVaultStatus.SUCCESSFUL,
        });

        if (!response.txHash) {
          this.logger.error(
            `Failed to get txHash for vault ${vault.id} metadata update transaction`,
          );
          return;
        }

        // Recalculate vault totals with fresh prices after successful metadata update
        try {
          await this.taptoolsService.updateMultipleVaultTotals([vault.id]);
        } catch (error) {
          this.logger.error(
            `Failed to update vault totals for ${vault.id}:`,
            error,
          );
        }

        // Submit token metadata PR now that decimals are finalized
        try {
          await this.metadataRegistryApiService.submitVaultTokenMetadata(
            vault.id,
          );
        } catch (metadataError) {
          this.logger.error(
            `Failed to submit token metadata for vault ${vault.id}: ${metadataError.message}`,
            metadataError.stack,
          );
          // Don't fail the transition - PR submission is non-critical
        }

        await this.executePhaseTransition({
          vaultId: vault.id,
          newStatus: VaultStatus.locked,
          phaseStartField: "governance_phase_start",
          newScStatus: SmartContractVaultStatus.SUCCESSFUL,
          txHash: response.txHash,
          acquire_multiplier: acquireMultiplier,
          ada_distribution: adaDistribution,
          ada_pair_multiplier: finalAdaPairMultiplier,
          vtPrice,
          fdv,
          fdvTvl:
            totalContributedValueAda > 0
              ? +(fdv / totalContributedValueAda).toFixed(2)
              : 0,
        });

        try {
          this.eventEmitter.emit("distribution.claim_available", {
            vaultId: vault.id,
            vaultName: vault.name,
            tokenHolderIds: [
              ...new Set([
                ...finalAcquirerClaims.map((c) => c.user_id),
                ...finalContributorClaims.map((c) => c?.user_id),
              ]),
            ],
          });
        } catch (error) {
          this.logger.error(
            `Error emitting distribution.claim_available event for vault ${vault.id}:`,
            error,
          );
        }

        try {
          this.eventEmitter.emit("vault.success", {
            vaultId: vault.id,
            vaultName: vault.name,
            tokenHoldersIds: [
              ...new Set([
                ...finalAcquirerClaims.map((c) => c.user_id),
                ...finalContributorClaims.map((c) => c?.user_id),
              ]),
            ],
            adaSpent: totalAcquiredAda,
            tokenPercentage: vault.tokens_for_acquires,
            tokenTicker: vault.vault_token_ticker,
            impliedVaultValue: totalAcquiredAda + totalContributedValueAda,
          });
        } catch (error) {
          this.logger.error(
            `Error emitting vault.success event for vault ${vault.id}:`,
            error,
          );
        }
      } else {
        this.logger.warn(
          `Vault ${vault.id} does not meet the threshold: ` +
            `Total contributed: ${totalAcquiredAda} ADA, ` +
            `Required: ${requiredThresholdAda} ADA`,
        );

        const response = await this.vaultManagingService.updateVaultMetadataTx({
          vault,
          vaultStatus: SmartContractVaultStatus.CANCELLED,
        });
        await this.claimsService.createCancellationClaims(
          vault,
          "threshold_not_met",
        );

        await this.executePhaseTransition({
          vaultId: vault.id,
          newStatus: VaultStatus.failed,
          newScStatus: SmartContractVaultStatus.CANCELLED,
          txHash: response.txHash,
          failureReason: VaultFailureReason.ACQUIRE_THRESHOLD_NOT_MET,
          failureDetails: {
            message: "Required acquisition threshold not met",
            requiredAda: requiredThresholdAda,
            actualAda: totalAcquiredAda,
          },
        });

        await new Promise((resolve) => setTimeout(resolve, 20000)); // Wait until tx confirms

        try {
          this.eventEmitter.emit("vault.failed", {
            vaultId: vault.id,
            vaultName: vault.name,
            contributorIds: [
              ...new Set(
                contributionTransactions
                  .map((tx) => tx.user_id)
                  .filter(Boolean),
              ),
            ],
          });
          this.eventEmitter.emit("vault.failed.email", { vault });
        } catch (error) {
          this.logger.error(
            `Error emitting vault.failed event for vault ${vault.id}:`,
            error,
          );
        }
      }
    } catch (error) {
      this.logger.error(
        `Error executing acquire to governance transition for vault ${vault.id}`,
        error,
      );
    }
  }

  /**
   * Handle direct transition from Contribution to Governance (skip Acquire phase)
   * Used when Acquirers % = 0%
   *
   * Flow:
   * - No acquire phase occurs
   * - FDV = TVL of contributed assets
   * - All VT tokens (minus LP) go to contributors
   * - No ADA distribution (no acquirers to distribute from)
   * - Contributors receive VT based on their proportional contribution value
   */
  private async executeContributionDirectToGovernance(
    vault: Vault,
  ): Promise<void> {
    try {
      await this.reconcileOnChain(vault);

      const freshVault = await this.vaultRepository.findOne({
        where: { id: vault.id },
        select: ["id", "vault_status"],
      });

      // Check if vault status has already transitioned (race condition safeguard)
      if (freshVault?.vault_status !== VaultStatus.contribution) {
        this.logger.warn(
          `Vault ${vault.id} status changed to ${freshVault?.vault_status} since initial check. ` +
            `Skipping duplicate processing.`,
        );
        return;
      }

      await this.transactionsService.syncVaultTransactions(vault.id);

      // Step 1: Switch all custom prices to market prices in the asset whitelist
      await this.switchCustomPricesToMarket(vault.id);

      // Step 2: Update asset prices from market (DexHunter for FTs, WayUp for NFTs)
      try {
        await this.taptoolsService.updateAssetPrices([vault.id]);
      } catch (error) {
        this.logger.error(
          `Failed to update asset prices for vault ${vault.id}:`,
          error,
        );
      }

      // Step 3: Recalculate and persist vault TVL with updated market prices (includes all asset types for display)
      await this.taptoolsService.updateMultipleVaultTotals([vault.id]);

      // Load all contributed assets (excluding FEE assets)
      const allContributedAssets = await this.assetsRepository.find({
        where: {
          vault: { id: vault.id },
          origin_type: AssetOriginType.CONTRIBUTED,
          deleted: false,
        },
        relations: ["transaction"],
      });

      // Calculate total contributed value manually (excluding FEE assets for accurate FDV/distribution)
      let totalContributedValueAda = 0;
      for (const asset of allContributedAssets) {
        totalContributedValueAda += asset.valueAda;
      }

      // Use raw units for claim calculations (on-chain minting needs decimal-adjusted amounts)
      const vtSupply =
        vault.ft_token_supply * 10 ** vault.ft_token_decimals || 0;

      // Calculate FDV and VT price directly (no LP in 0% acquirer scenario)
      const fdv = totalContributedValueAda; // FDV = TVL when no acquirers (excluding FEE assets)
      const vtPrice = fdv > 0 ? fdv / vtSupply : 0;

      this.logger.log(
        `Vault ${vault.id} (0% acquirers): FDV = ${fdv} ADA (from contributed assets, excluding fees), ` +
          `VT Price = ${vtPrice} ADA, No LP created (no incoming ADA)`,
      );

      // Get contribution transactions with their assets
      const contributionTransactions = await this.transactionsRepository.find({
        where: {
          vault_id: vault.id,
          type: TransactionType.contribute,
          status: TransactionStatus.confirmed,
        },
        relations: ["user", "assets"],
        order: { created_at: "ASC" },
      });

      // STEP 1: Calculate multipliers using centralized distribution-calculation service
      // This handles policy grouping logic (same price → policy-level, different prices → asset-level)
      const calculationResult =
        this.distributionCalculationService.calculateMultipliersFromAssets({
          assets: allContributedAssets,
          totalContributedValueAda,
          vtSupply,
        });
      let acquireMultiplier = calculationResult.acquireMultiplier;
      let adaDistribution = calculationResult.adaDistribution;
      const multipliersByAssetId = calculationResult.multipliersByAssetId;

      this.logger.log(
        `Vault ${vault.id}: Calculated ${acquireMultiplier.length} multiplier entries ` +
          `for ${allContributedAssets.length} contributed assets`,
      );

      // STEP 1.5: Check optimal decimals BEFORE creating claims
      // Calculate min/max multipliers for optimal decimal determination
      const maxMultiplier = Math.max(...acquireMultiplier.map((m) => m[2]), 0);
      const minMultiplier = Math.min(
        ...acquireMultiplier.map((m) => m[2]).filter((m) => m > 0),
        Infinity,
      );

      this.logger.log(
        `Vault ${vault.id} multiplier stats: ` +
          `maxMultiplier=${maxMultiplier}, minMultiplier=${minMultiplier === Infinity ? "N/A" : minMultiplier}, ` +
          `acquireMultiplier entries=${acquireMultiplier.length}`,
      );

      const optimalDecimals =
        this.distributionCalculationService.calculateOptimalDecimals(
          vault.ft_token_supply || 1_000_000,
          minMultiplier === Infinity ? undefined : minMultiplier,
          undefined, // No LP multiplier in 0% acquirer scenario
        );

      // Store final values to use for claim creation (may be recalculated if decimals upgraded)
      let finalMultipliersByAssetId = multipliersByAssetId;

      // Update vault decimals and recalculate if needed
      if (optimalDecimals > vault.ft_token_decimals) {
        const oldDecimals = vault.ft_token_decimals;
        const decimalMultiplier = Math.pow(10, optimalDecimals - oldDecimals);

        this.logger.log(
          `Upgrading vault ${vault.id} decimals from ${oldDecimals} to ${optimalDecimals} ` +
            `(multiplier: ${decimalMultiplier}x). Recalculating multipliers with new decimals.`,
        );

        vault.ft_token_decimals = optimalDecimals;
        await this.vaultRepository.save(vault);

        // Recalculate vtSupply with new decimals
        const recalculatedVtSupply =
          vault.ft_token_supply * 10 ** vault.ft_token_decimals;

        // Recalculate multipliers with new decimals
        const recalculated =
          this.distributionCalculationService.calculateMultipliersFromAssets({
            assets: allContributedAssets,
            totalContributedValueAda,
            vtSupply: recalculatedVtSupply,
          });

        // Update to use recalculated values
        acquireMultiplier = recalculated.acquireMultiplier;
        adaDistribution = recalculated.adaDistribution;
        finalMultipliersByAssetId = recalculated.multipliersByAssetId;

        this.logger.log(
          `Recalculated with ${optimalDecimals} decimals: ` +
            `${acquireMultiplier.length} multipliers (no LP in 0% acquirer scenario)`,
        );
      } else if (optimalDecimals < vault.ft_token_decimals) {
        this.logger.log(
          `Keeping vault ${vault.id} decimals at ${vault.ft_token_decimals} (optimal: ${optimalDecimals}, but never downgrade)`,
        );
      } else {
        this.logger.log(
          `Vault ${vault.id} decimals already optimal at ${vault.ft_token_decimals}`,
        );
      }

      // STEP 2: Create claims directly using pre-calculated multipliers (with finalized decimals)
      // For each transaction, sum up (quantity × vtPerUnit) for all its assets
      const contributorClaims: Partial<Claim>[] = [];

      for (const tx of contributionTransactions) {
        if (!tx.user || !tx.user.id) continue;

        // Get assets for this transaction
        const txAssets = allContributedAssets.filter(
          (asset) => asset.transaction?.id === tx.id,
        );

        if (txAssets.length === 0) {
          this.logger.warn(
            `No assets found for contribution transaction ${tx.id}`,
          );
          continue;
        }

        // Calculate claim amount: sum of (quantity × vtPerUnit) for all assets
        // Use finalMultipliersByAssetId which contains correct values with finalized decimals
        let claimAmount = 0;
        for (const asset of txAssets) {
          const multiplierData = finalMultipliersByAssetId.get(asset.id);
          if (!multiplierData) {
            this.logger.warn(`No multiplier found for asset ${asset.id}`);
            continue;
          }

          const quantity = asset.quantity || 1;
          const vtForThisAsset = quantity * multiplierData.vtPerUnit;
          claimAmount += vtForThisAsset;
        }

        if (claimAmount <= 0) {
          this.logger.warn(
            `Calculated claim amount is 0 for transaction ${tx.id}`,
          );
          continue;
        }

        try {
          // Check if claim already exists
          const claimExists = await this.claimRepository.exists({
            where: {
              transaction: { id: tx.id },
              type: ClaimType.CONTRIBUTOR,
            },
          });

          if (claimExists) {
            this.logger.log(
              `Claim already exists for contributor transaction ${tx.id}`,
            );
            continue;
          }

          // Create claim with pre-calculated amount (already equals quantity × multiplier)
          const claim = this.claimRepository.create({
            user: { id: tx.user.id },
            vault: { id: vault.id },
            type: ClaimType.CONTRIBUTOR,
            amount: String(Math.floor(claimAmount)),
            lovelace_amount: "0", // No ADA for 0% acquirers case
            status: ClaimStatus.PENDING,
            transaction: { id: tx.id },
            metadata: {
              noAcquirers: true,
            },
          });

          contributorClaims.push(claim);
        } catch (error) {
          this.logger.error(
            `Failed to create contributor claim for transaction ${tx.id}:`,
            error,
          );
        }
      }

      // Save all contributor claims
      if (contributorClaims.length > 0) {
        try {
          await this.claimRepository.save(contributorClaims);
          this.logger.log(
            `Saved ${contributorClaims.length} contributor claims for vault ${vault.id} ` +
              `(amounts pre-calculated using multipliers, no recalculation needed)`,
          );
        } catch (error) {
          this.logger.error(
            `Failed to save batch of contributor claims for vault ${vault.id}:`,
            error,
          );
          throw error;
        }
      } else {
        this.logger.warn(
          `No contributor claims created for vault ${vault.id}. ` +
            `This may indicate an issue with contribution value calculations.`,
        );
      }

      // STEP 2.5: Validate claim amounts to detect multiplier underflow
      const validationPassed = await this.validateClaimsBeforeDistribution(
        vault,
        contributorClaims,
        acquireMultiplier,
      );

      if (!validationPassed) {
        return; // Vault set to manual mode, exit early
      }

      // STEP 3: Submit single update transaction with all multipliers
      // (Decimals already finalized in STEP 1.5, all claims created with correct precision)
      const response = await this.vaultManagingService.updateVaultMetadataTx({
        vault,
        acquireMultiplier,
        adaDistribution, // Empty array for no acquirers scenario
        adaPairMultiplier: 0, // No LP in 0% acquirer scenario
        vaultStatus: SmartContractVaultStatus.SUCCESSFUL,
      });

      if (!response.txHash) {
        this.logger.error(
          `Failed to get txHash for vault ${vault.id} metadata update transaction`,
        );
        throw new Error("Failed to update vault metadata");
      }

      // Recalculate vault totals with fresh prices after successful metadata update
      try {
        await this.taptoolsService.updateMultipleVaultTotals([vault.id]);
      } catch (error) {
        this.logger.error(
          `Failed to update vault totals for ${vault.id}:`,
          error,
        );
      }

      // Submit token metadata PR now that decimals are finalized
      try {
        this.logger.log(
          `Submitting token metadata PR for vault ${vault.id} with finalized decimals: ${vault.ft_token_decimals}`,
        );
        await this.metadataRegistryApiService.submitVaultTokenMetadata(
          vault.id,
        );
      } catch (metadataError) {
        this.logger.error(
          `Failed to submit token metadata for vault ${vault.id}: ${metadataError.message}`,
          metadataError.stack,
        );
        // Don't fail the transition - PR submission is non-critical
      }

      // Transition to governance phase
      await this.executePhaseTransition({
        vaultId: vault.id,
        newStatus: VaultStatus.locked,
        phaseStartField: "governance_phase_start",
        newScStatus: SmartContractVaultStatus.SUCCESSFUL,
        txHash: response.txHash,
        acquire_multiplier: acquireMultiplier,
        ada_distribution: adaDistribution, // Empty for no acquirers scenario
        ada_pair_multiplier: 0, // No LP in 0% acquirer scenario
        vtPrice,
        fdv,
        fdvTvl: 1, // FDV = TVL when no acquirers
      });

      this.logger.log(
        `Successfully transitioned vault ${vault.id} directly to governance ` +
          `(0% acquirers). FDV: ${fdv} ADA, VT Price: ${vtPrice} ADA`,
      );

      // Emit events
      try {
        // Fetch saved claims for event emission
        const savedClaims = await this.claimRepository.find({
          where: {
            vault: { id: vault.id },
            type: ClaimType.CONTRIBUTOR,
          },
          select: ["user_id"],
        });

        const tokenHolderIds = [
          ...new Set(savedClaims.map((c) => c.user_id).filter(Boolean)),
        ];

        this.eventEmitter.emit("distribution.claim_available", {
          vaultId: vault.id,
          vaultName: vault.name,
          tokenHolderIds,
        });

        this.eventEmitter.emit("vault.success", {
          vaultId: vault.id,
          vaultName: vault.name,
          tokenHoldersIds: tokenHolderIds,
          adaSpent: 0, // No acquirers
          tokenPercentage: 0, // 0% for acquirers
          tokenTicker: vault.vault_token_ticker,
          impliedVaultValue: totalContributedValueAda, // FDV = TVL
        });
      } catch (error) {
        this.logger.error(
          `Error emitting events for vault ${vault.id}:`,
          error,
        );
      }
    } catch (error) {
      this.logger.error(
        `Error in direct contribution to governance for vault ${vault.id}:`,
        error,
      );
      throw error;
    }
  }

  /**
   * Handle transition from Expansion phase back to Locked (governance) phase
   * Runs periodically to check for vaults whose expansion duration has expired OR asset max is reached
   * Calculates and creates claims for new contributors during expansion
   */
  private async handleExpansionToLocked(): Promise<void> {
    const now = new Date();

    // Find vaults in expansion phase whose expansion duration has expired
    const durationExpiredVaults: Pick<
      Vault,
      | "id"
      | "vault_status"
      | "expansion_phase_start"
      | "vt_price"
      | "ft_token_decimals"
    >[] = await this.vaultRepository
      .createQueryBuilder("vault")
      .where("vault.vault_status = :status", { status: VaultStatus.expansion })
      .andWhere("vault.expansion_phase_start IS NOT NULL")
      .andWhere("vault.expansion_duration IS NOT NULL")
      .andWhere(
        `vault.expansion_phase_start + (vault.expansion_duration * interval '1 millisecond') <= :now`,
        { now },
      )
      // Expansion is Cardano-only for now — never run against EVM vaults.
      .andWhere(`(vault.chain_type IS NULL OR vault.chain_type <> :evmChain)`, {
        evmChain: ChainType.robinhood,
      })
      .andWhere("vault.id NOT IN (:...processingIds)", {
        processingIds:
          this.processingVaults.size > 0
            ? Array.from(this.processingVaults)
            : ["00000000-0000-0000-0000-000000000000"],
      })
      .select([
        "vault.id",
        "vault.vault_status",
        "vault.expansion_phase_start",
        "vault.vt_price",
        "vault.ft_token_decimals",
      ])
      .getMany();

    if (durationExpiredVaults.length > 0) {
      this.logger.log(
        `Found ${durationExpiredVaults.length} vault(s) with expired expansion phase: ${durationExpiredVaults.map((v) => v.id).join(", ")}`,
      );
    }

    // Find vaults in expansion phase whose asset max has been reached
    const assetMaxReachedVaults = await this.findExpansionVaultsAtAssetMax();

    // Combine both sets, removing duplicates
    const expansionVaultsMap = new Map<
      string,
      Pick<
        Vault,
        | "id"
        | "vault_status"
        | "expansion_phase_start"
        | "vt_price"
        | "ft_token_decimals"
      >
    >();
    for (const vault of [...durationExpiredVaults, ...assetMaxReachedVaults]) {
      expansionVaultsMap.set(vault.id, vault);
    }
    const expansionVaults = Array.from(expansionVaultsMap.values());

    for (const vault of expansionVaults) {
      // Skip if vault is already being processed
      if (this.processingVaults.has(vault.id)) {
        continue;
      }

      this.processingVaults.add(vault.id);

      try {
        await this.expansionService.executeExpansionToLockedTransition(vault);
      } catch (error) {
        this.logger.error(
          `Failed to process expansion->locked transition for vault ${vault.id}: ${error.message}`,
          error.stack,
        );
      } finally {
        this.processingVaults.delete(vault.id);
      }
    }
  }

  /**
   * Find expansion vaults that have reached their asset maximum
   * Queries expansion proposals to check if currentAssetCount >= assetMax
   */
  private async findExpansionVaultsAtAssetMax(): Promise<
    Pick<
      Vault,
      | "id"
      | "vault_status"
      | "expansion_phase_start"
      | "vt_price"
      | "ft_token_decimals"
    >[]
  > {
    // Find all expansion vaults not already being processed (Cardano only)
    const expansionVaults: Pick<
      Vault,
      | "id"
      | "vault_status"
      | "expansion_phase_start"
      | "vt_price"
      | "ft_token_decimals"
    >[] = await this.vaultRepository.find({
      where: {
        vault_status: VaultStatus.expansion,
        chain_type: Not(ChainType.robinhood),
      },
      select: [
        "id",
        "vault_status",
        "expansion_phase_start",
        "vt_price",
        "ft_token_decimals",
      ],
    });

    const vaultsAtMax: Pick<
      Vault,
      "id" | "vault_status" | "expansion_phase_start"
    >[] = [];

    for (const vault of expansionVaults) {
      if (this.processingVaults.has(vault.id)) {
        continue;
      }

      // Find the active expansion proposal for this vault
      const expansionProposal = await this.proposalRepository.findOne({
        where: {
          vaultId: vault.id,
          proposalType: ProposalType.EXPANSION,
          status: ProposalStatus.EXECUTED,
        },
        order: { executionDate: "DESC" },
      });

      if (!expansionProposal?.metadata?.expansion) {
        continue;
      }

      const expansionConfig = expansionProposal.metadata.expansion;

      // Skip if no max configured
      if (expansionConfig.noMax || !expansionConfig.assetMax) {
        continue;
      }

      // Check if currentAssetCount >= assetMax
      const currentAssetCount = expansionConfig.currentAssetCount || 0;
      if (currentAssetCount >= expansionConfig.assetMax) {
        this.logger.log(
          `Vault ${vault.id} reached expansion asset max: ${currentAssetCount}/${expansionConfig.assetMax}`,
        );
        vaultsAtMax.push(vault);
      }
    }

    return vaultsAtMax;
  }

  /**
   * Handle transition from Expansion phase back to Locked (governance) phase for acquire expansion
   * Runs periodically to check for vaults whose acquire expansion duration has expired OR max ADA is reached
   * Calculates and creates claims for new acquirers during expansion
   */
  private async handleAcquireExpansionToLocked(): Promise<void> {
    const now = new Date();

    // Find vaults in acquire_expansion phase with active acquire expansion proposals whose duration has expired
    const durationExpiredVaults: Pick<
      Vault,
      | "id"
      | "vault_status"
      | "expansion_phase_start"
      | "vt_price"
      | "ft_token_decimals"
      | "ft_token_supply"
    >[] = await this.vaultRepository
      .createQueryBuilder("vault")
      .where("vault.vault_status = :status", {
        status: VaultStatus.acquire_expansion,
      })
      .andWhere("vault.expansion_phase_start IS NOT NULL")
      .andWhere("vault.expansion_duration IS NOT NULL")
      .andWhere(
        `vault.expansion_phase_start + (vault.expansion_duration * interval '1 millisecond') <= :now`,
        { now },
      )
      // Acquire expansion is Cardano-only for now — never run against EVM vaults.
      .andWhere(`(vault.chain_type IS NULL OR vault.chain_type <> :evmChain)`, {
        evmChain: ChainType.robinhood,
      })
      .andWhere("vault.id NOT IN (:...processingIds)", {
        processingIds:
          this.processingVaults.size > 0
            ? Array.from(this.processingVaults)
            : ["00000000-0000-0000-0000-000000000000"],
      })
      .select([
        "vault.id",
        "vault.vault_status",
        "vault.expansion_phase_start",
        "vault.vt_price",
        "vault.ft_token_decimals",
        "vault.ft_token_supply",
      ])
      .getMany();

    // Filter for acquire expansion proposals only
    const acquireExpansionDurationExpired =
      await this.filterVaultsWithAcquireExpansion(durationExpiredVaults);

    if (acquireExpansionDurationExpired.length > 0) {
      this.logger.log(
        `Found ${acquireExpansionDurationExpired.length} vault(s) with expired acquire expansion phase: ${acquireExpansionDurationExpired.map((v) => v.id).join(", ")}`,
      );
    }

    // Find vaults in expansion phase with active acquire expansion whose max ADA has been reached
    const adaMaxReachedVaults = await this.findAcquireExpansionVaultsAtAdaMax();

    // Combine both sets, removing duplicates
    const acquireExpansionVaultsMap = new Map<
      string,
      Pick<
        Vault,
        | "id"
        | "vault_status"
        | "expansion_phase_start"
        | "vt_price"
        | "ft_token_decimals"
        | "ft_token_supply"
      >
    >();
    for (const vault of [
      ...acquireExpansionDurationExpired,
      ...adaMaxReachedVaults,
    ]) {
      acquireExpansionVaultsMap.set(vault.id, vault);
    }
    const acquireExpansionVaults = Array.from(
      acquireExpansionVaultsMap.values(),
    );

    for (const vault of acquireExpansionVaults) {
      // Skip if vault is already being processed
      if (this.processingVaults.has(vault.id)) {
        continue;
      }

      this.processingVaults.add(vault.id);

      try {
        await this.expansionService.executeAcquireExpansionToLockedTransition(
          vault,
        );
      } catch (error) {
        this.logger.error(
          `Failed to process acquire expansion->locked transition for vault ${vault.id}: ${error.message}`,
          error.stack,
        );
      } finally {
        this.processingVaults.delete(vault.id);
      }
    }
  }

  /**
   * Filter vaults to only include those with active ACQUIRE_EXPANSION proposals
   */
  private async filterVaultsWithAcquireExpansion(
    vaults: Pick<
      Vault,
      | "id"
      | "vault_status"
      | "expansion_phase_start"
      | "vt_price"
      | "ft_token_decimals"
      | "ft_token_supply"
    >[],
  ): Promise<
    Pick<
      Vault,
      | "id"
      | "vault_status"
      | "expansion_phase_start"
      | "vt_price"
      | "ft_token_decimals"
      | "ft_token_supply"
    >[]
  > {
    const acquireExpansionVaults: typeof vaults = [];

    for (const vault of vaults) {
      if (this.processingVaults.has(vault.id)) {
        continue;
      }

      // Find the active acquire expansion proposal for this vault
      const acquireExpansionProposal = await this.proposalRepository.findOne({
        where: {
          vaultId: vault.id,
          proposalType: ProposalType.ACQUIRE_EXPANSION,
          status: ProposalStatus.EXECUTED,
        },
        order: { executionDate: "DESC" },
      });

      if (acquireExpansionProposal) {
        acquireExpansionVaults.push(vault);
      }
    }

    return acquireExpansionVaults;
  }

  /**
   * Find acquire expansion vaults that have reached their ADA maximum
   * Queries acquire expansion proposals to check if currentAdaRaised >= maxAda
   */
  /**
   * Robinhood: once an acquire expansion's on-chain `nativeCollected` reaches its maximum (or is
   * less than one minimum acquire short of it), move its end to when the last still-usable
   * contribution signature expires (now, if none), plus a small margin — if that is earlier than
   * the current end. Idempotent.
   * The maximum is the proposal's "Maximum ETH" and, on V13 at a fixed price, the ETH that fits
   * under the cycle's VT cap, whichever is lower. The VT cap also covers proposals made with
   * "No Max" before it was removed.
   */
  private async shortenAcquireExpansionAtMax(
    vault: {
      id: string;
      contract_address?: string | null;
      expansion_phase_start?: Date | null;
      expansion_duration?: number | string | null;
      evm_protocol_version?: number | null;
      ft_token_decimals?: number | null;
    },
    cycleId: bigint,
    nativeCollected: bigint,
    openedAt: bigint,
  ): Promise<void> {
    const proposal = await this.proposalRepository.findOne({
      where: {
        vaultId: vault.id,
        proposalType: ProposalType.ACQUIRE_EXPANSION,
        status: ProposalStatus.EXECUTED,
      },
      order: { executionDate: "DESC" },
    });
    const cfg = proposal?.metadata?.acquireExpansion;
    if (!cfg) return;

    // The form stores the ETH maximum × 1e6 (the lovelace scale), so × 1e12 gives wei.
    const ethMaxWei =
      !cfg.noMax && cfg.maxAda
        ? BigInt(Math.round(Number(cfg.maxAda))) * 10n ** 12n
        : null;
    const vtPerEth =
      cfg.priceType === "limit" ? Number(cfg.limitPrice) || 0 : 0;
    let vtCapMaxWei: bigint | null = null;
    if (
      isV13Version(vault.evm_protocol_version) &&
      vtPerEth > 0 &&
      vault.contract_address
    ) {
      const view = toV13CycleView(
        (await this.evmContractReader.publicClient.readContract({
          address: vault.contract_address as `0x${string}`,
          abi: VAULT_V13_ABI,
          functionName: "cycleV13",
          args: [cycleId],
        })) as readonly unknown[],
      );
      // ETH the whole cycle can take under its VT cap (nothing used yet).
      vtCapMaxWei = acquireExpansionCapacity({
        vtCap: view.vtCap,
        fixedVtTotal: view.fixedVtTotal,
        usedWei: 0n,
        vtPerEth,
        vtDecimals: Number(vault.ft_token_decimals ?? 18),
      }).leftWei;
    }
    const maxWei =
      ethMaxWei !== null && vtCapMaxWei !== null
        ? ethMaxWei < vtCapMaxWei
          ? ethMaxWei
          : vtCapMaxWei
        : (ethMaxWei ?? vtCapMaxWei);
    if (maxWei === null || !acquireExpansionIsFull(nativeCollected, maxWei))
      return;

    // Ending early is only safe where the on-chain acquire window can be closed before the
    // snapshot (see handleEvmContributionToSnapshotReady). Vaults without `closeAcquireWindow`
    // keep their full duration: a cancel after the snapshot would otherwise keep its VT.
    if (!vault.contract_address) return;
    if (
      !(await this.evmCycleCloseService.supportsCloseAcquireWindow(
        vault.contract_address as `0x${string}`,
      ))
    )
      return;

    const start = new Date(vault.expansion_phase_start as Date).getTime();
    const currentEnd = start + Number(vault.expansion_duration ?? 0);
    const lastDeadline = await latestOutstandingAcquireDeadline(
      this.dataSource.getRepository(Transaction),
      vault.id,
    );
    // V13 refuses to close an expansion before 24 h after it opened (ExpansionWindowTooShort).
    const earliestClose = v13ExpansionEarliestClose(vault, true, openedAt);
    const closeAt =
      Math.max(
        Date.now(),
        (lastDeadline ?? 0) * 1000,
        earliestClose !== null ? Number(earliestClose) * 1000 : 0,
      ) + EVM_EARLY_CLOSE_MARGIN_MS;
    if (closeAt >= currentEnd) return;

    await this.vaultRepository.update(
      { id: vault.id },
      { expansion_duration: closeAt - start },
    );
    this.logger.log(
      `EVM acquire expansion reached its maximum: vault=${vault.id} collected=${nativeCollected} max=${maxWei} wei — ` +
        `window now ends ${new Date(closeAt).toISOString()} (was ${new Date(currentEnd).toISOString()})`,
    );
  }

  private async findAcquireExpansionVaultsAtAdaMax(): Promise<
    Pick<
      Vault,
      | "id"
      | "vault_status"
      | "expansion_phase_start"
      | "vt_price"
      | "ft_token_decimals"
      | "ft_token_supply"
    >[]
  > {
    // Find all acquire_expansion vaults not already being processed (Cardano only)
    const expansionVaults: Pick<
      Vault,
      | "id"
      | "vault_status"
      | "expansion_phase_start"
      | "vt_price"
      | "ft_token_decimals"
      | "ft_token_supply"
    >[] = await this.vaultRepository.find({
      where: {
        vault_status: VaultStatus.acquire_expansion,
        chain_type: Not(ChainType.robinhood),
      },
      select: [
        "id",
        "vault_status",
        "expansion_phase_start",
        "vt_price",
        "ft_token_decimals",
        "ft_token_supply",
      ],
    });

    const vaultsAtMax: Pick<
      Vault,
      | "id"
      | "vault_status"
      | "expansion_phase_start"
      | "vt_price"
      | "ft_token_decimals"
      | "ft_token_supply"
    >[] = [];

    for (const vault of expansionVaults) {
      if (this.processingVaults.has(vault.id)) {
        continue;
      }

      // Find the active acquire expansion proposal for this vault
      const acquireExpansionProposal = await this.proposalRepository.findOne({
        where: {
          vaultId: vault.id,
          proposalType: ProposalType.ACQUIRE_EXPANSION,
          status: ProposalStatus.EXECUTED,
        },
        order: { executionDate: "DESC" },
      });

      if (!acquireExpansionProposal?.metadata?.acquireExpansion) {
        continue;
      }

      const expansionConfig =
        acquireExpansionProposal.metadata.acquireExpansion;

      // Skip if no max configured
      if (expansionConfig.noMax || !expansionConfig.maxAda) {
        continue;
      }

      // Check if currentAdaRaised >= maxAda
      const currentAdaRaised = expansionConfig.currentAdaRaised || 0;
      if (currentAdaRaised >= expansionConfig.maxAda) {
        this.logger.log(
          `Vault ${vault.id} reached acquire expansion ADA max: ${currentAdaRaised}/${expansionConfig.maxAda} lovelace`,
        );
        vaultsAtMax.push(vault);
      }
    }

    return vaultsAtMax;
  }

  /**
   * Handle transition from Published to Acquire phase for acquire-only vaults.
   * These vaults skip the contribution phase entirely.
   * Transition fires when:
   *   - uponAssetWindowClosing → immediately after the createVault tx confirms
   *   - custom               → when the configured acquire_open_window_time has arrived
   */
  private async handlePublishedToAcquire(): Promise<void> {
    // Immediate-start acquire-only vaults (uponAssetWindowClosing = go straight to acquire)
    const immediateStartVaults = await this.vaultRepository
      .createQueryBuilder("vault")
      .leftJoin("transactions", "tx", "tx.vault_id = vault.id")
      .where("vault.vault_status = :status", { status: VaultStatus.published })
      .andWhere("vault.contract_address IS NOT NULL")
      .andWhere("vault.is_acquire_only = :isAcquireOnly", {
        isAcquireOnly: true,
      })
      // Acquire-only Cardano path; EVM handled by handleEvmAcquireToLocked.
      .andWhere(`(vault.chain_type IS NULL OR vault.chain_type <> :evmChain)`, {
        evmChain: ChainType.robinhood,
      })
      .andWhere("vault.acquire_open_window_type = :type", {
        type: InvestmentWindowType.uponAssetWindowClosing,
      })
      .andWhere("tx.type = :txType", { txType: TransactionType.createVault })
      .andWhere("tx.status = :txStatus", {
        txStatus: TransactionStatus.confirmed,
      })
      .getMany();

    for (const vault of immediateStartVaults) {
      await this.executePhaseTransition({
        vaultId: vault.id,
        newStatus: VaultStatus.acquire,
        phaseStartField: "acquire_phase_start",
        newScStatus: SmartContractVaultStatus.OPEN,
      });
    }

    // Custom-start acquire-only vaults
    const customStartVaults = await this.vaultRepository
      .createQueryBuilder("vault")
      .leftJoin("transactions", "tx", "tx.vault_id = vault.id")
      .where("vault.vault_status = :status", { status: VaultStatus.published })
      .andWhere("vault.contract_address IS NOT NULL")
      .andWhere("vault.is_acquire_only = :isAcquireOnly", {
        isAcquireOnly: true,
      })
      .andWhere(`(vault.chain_type IS NULL OR vault.chain_type <> :evmChain)`, {
        evmChain: ChainType.robinhood,
      })
      .andWhere("vault.acquire_open_window_type = :type", {
        type: InvestmentWindowType.custom,
      })
      .andWhere("vault.acquire_open_window_time IS NOT NULL")
      .andWhere("tx.type = :txType", { txType: TransactionType.createVault })
      .andWhere("tx.status = :txStatus", {
        txStatus: TransactionStatus.confirmed,
      })
      .getMany();

    const now = new Date();
    for (const vault of customStartVaults) {
      const transitionTime = new Date(vault.acquire_open_window_time);
      if (now >= transitionTime) {
        await this.executePhaseTransition({
          vaultId: vault.id,
          newStatus: VaultStatus.acquire,
          phaseStartField: "acquire_phase_start",
          newScStatus: SmartContractVaultStatus.OPEN,
        });
      }
    }
  }

  /**
   * Handle transition from Acquire phase to Locked or Failed for acquire-only vaults.
   * Triggered when the acquire window expires.
   *
   * If min_acquire_threshold is set:
   *   Success: totalAcquiredAda >= min_acquire_threshold → locked
   *   Failure: totalAcquiredAda < min_acquire_threshold → failed
   *
   * If min_acquire_threshold is NOT set:
   *   Success: totalAcquiredAda > 0 → locked
   *   Failure: totalAcquiredAda === 0 → failed
   */
  private async handleAcquireOnlyToLockedOrFailed(): Promise<void> {
    const now = new Date();

    const acquireOnlyVaults = await this.vaultRepository
      .createQueryBuilder("vault")
      .where("vault.vault_status = :status", { status: VaultStatus.acquire })
      .andWhere("vault.is_acquire_only = :isAcquireOnly", {
        isAcquireOnly: true,
      })
      .andWhere("vault.acquire_phase_start IS NOT NULL")
      .andWhere("vault.acquire_window_duration IS NOT NULL")
      // EVM acquire-only vaults use handleEvmAcquireToLocked / airdrop cron.
      .andWhere(`(vault.chain_type IS NULL OR vault.chain_type <> :evmChain)`, {
        evmChain: ChainType.robinhood,
      })
      .andWhere(
        `vault.acquire_phase_start + (vault.acquire_window_duration * interval '1 millisecond') <= :now`,
        {
          now,
        },
      )
      .andWhere("vault.id NOT IN (:...processingIds)", {
        processingIds:
          this.processingVaults.size > 0
            ? Array.from(this.processingVaults)
            : ["00000000-0000-0000-0000-000000000000"],
      })
      .andWhere(
        "(vault.manual_distribution_mode IS NULL OR vault.manual_distribution_mode = :manualDist)",
        {
          manualDist: false,
        },
      )
      .leftJoinAndSelect("vault.owner", "owner")
      .getMany();

    for (const vault of acquireOnlyVaults) {
      const failedTransactionsCount = await this.transactionsRepository.count({
        where: {
          vault_id: vault.id,
          type: TransactionType.updateVault,
          status: TransactionStatus.failed,
        },
      });

      if (failedTransactionsCount >= this.MAX_FAILED_ATTEMPTS) {
        this.logger.warn(
          `Skipping acquire-only vault ${vault.id} - exceeded max failed attempts (${failedTransactionsCount}/${this.MAX_FAILED_ATTEMPTS})`,
        );
        continue;
      }

      try {
        this.processingVaults.add(vault.id);
        await this.executeAcquireOnlyTransition(vault);
      } finally {
        this.processingVaults.delete(vault.id);
      }
    }
  }

  /**
   * Execute the acquire-only vault end-of-acquire-window transition.
   *
   * Unlike the standard acquire→governance flow this method:
   *  - Uses vault.min_acquire_threshold if set, otherwise checks if any ADA was acquired
   *  - Creates only acquirer claims (no contributor claims, no LP)
   *  - Transitions directly to locked on success (skips governance)
   *  - Sends ADA to treasury_wallet (done by the distribution service)
   */
  private async executeAcquireOnlyTransition(vault: Vault): Promise<void> {
    try {
      await this.reconcileOnChain(vault);

      await this.transactionsService.syncVaultTransactions(vault.id);

      const acquisitionTransactions = await this.transactionsRepository.find({
        where: {
          vault_id: vault.id,
          type: TransactionType.acquire,
          status: TransactionStatus.confirmed,
        },
        relations: ["user"],
        order: { created_at: "ASC" },
      });

      let totalAcquiredAda = 0;
      const userAcquiredAdaMap: Record<string, number> = {};

      for (const tx of acquisitionTransactions) {
        if (!tx.user_id) continue;
        totalAcquiredAda += tx.amount || 0;
        if (!userAcquiredAdaMap[tx.user_id]) {
          userAcquiredAdaMap[tx.user_id] = 0;
        }
        userAcquiredAdaMap[tx.user_id] += tx.amount || 0;
      }

      await this.vaultRepository.update(
        { id: vault.id },
        { total_acquired_value_ada: totalAcquiredAda },
      );

      // Check threshold based on whether min_acquire_threshold is set
      const minThresholdLovelace = vault.min_acquire_threshold ?? null;
      const totalAcquiredLovelace = Math.floor(totalAcquiredAda * 1_000_000);

      let meetsThreshold: boolean;
      if (minThresholdLovelace !== null && minThresholdLovelace > 0) {
        // If threshold is set, check if acquired amount meets or exceeds it
        meetsThreshold = totalAcquiredLovelace >= minThresholdLovelace;
      } else {
        // If threshold is not set, vault succeeds if ANY ADA was acquired
        meetsThreshold = totalAcquiredAda > 0;
      }

      this.logger.log(
        `Acquire-only vault ${vault.id}: acquired ${totalAcquiredLovelace} lovelace (${totalAcquiredAda} ADA), ` +
          `threshold: ${minThresholdLovelace !== null ? `${minThresholdLovelace} lovelace` : "none (any amount)"}, ` +
          `meets threshold: ${meetsThreshold}`,
      );

      if (meetsThreshold) {
        const vtSupply =
          vault.ft_token_supply * 10 ** vault.ft_token_decimals || 0;
        const LP_PERCENT = vault.liquidity_pool_contribution * 0.01;
        const hasLpConfigured = vault.liquidity_pool_contribution > 0;

        // Calculate LP amounts (assetsOfferedPercent=1 because 100% tokens go to acquirers, no contributors)
        const {
          lpAdaAmount,
          lpVtAmount,
          adjustedVtLpAmount,
          adaPairMultiplier,
        } = this.distributionCalculationService.calculateLpTokens({
          vtSupply,
          totalAcquiredAda,
          totalContributedValueAda: 0,
          assetsOfferedPercent: 1,
          lpPercent: LP_PERCENT,
        });

        const lpAdaInLovelace = Math.floor(lpAdaAmount * 1_000_000);
        const minLpLiquidity =
          this.systemSettingsService.lpRecommendedMinLiquidity;

        if (hasLpConfigured && lpAdaInLovelace < minLpLiquidity) {
          this.logger.error(
            `Acquire-only vault ${vault.id} FAILED: LP configured but insufficient liquidity. ` +
              `LP ADA: ${lpAdaAmount} ADA (${lpAdaInLovelace} lovelace) is below ` +
              `required minimum ${minLpLiquidity / 1_000_000} ADA (${minLpLiquidity} lovelace).`,
          );

          const cancellationResponse =
            await this.vaultManagingService.updateVaultMetadataTx({
              vault,
              acquireMultiplier: [],
              adaDistribution: [],
              adaPairMultiplier: 0,
              vaultStatus: SmartContractVaultStatus.CANCELLED,
            });

          if (!cancellationResponse.txHash) {
            this.logger.error(
              `Failed to get txHash for vault ${vault.id} cancellation transaction`,
            );
            return;
          }

          await this.claimsService.createCancellationClaims(
            vault,
            "insufficient_lp_liquidity",
          );
          await this.executePhaseTransition({
            vaultId: vault.id,
            newStatus: VaultStatus.failed,
            newScStatus: SmartContractVaultStatus.CANCELLED,
            txHash: cancellationResponse.txHash,
            failureReason: VaultFailureReason.INSUFFICIENT_LP_LIQUIDITY,
            failureDetails: {
              lpAdaAmount,
              lpAdaInLovelace,
              minLpLiquidity,
              minLpLiquidityAda: minLpLiquidity / 1_000_000,
              message: `LP liquidity ${lpAdaAmount} ADA is below required minimum ${minLpLiquidity / 1_000_000} ADA`,
            },
          });

          this.eventEmitter.emit("vault.failed", {
            vaultId: vault.id,
            vaultName: vault.name,
            reason: VaultFailureReason.INSUFFICIENT_LP_LIQUIDITY,
            lpAdaAmount,
            minLpLiquidityAda: minLpLiquidity / 1_000_000,
          });

          return;
        }

        // Create LP claim if LP is configured and has enough liquidity
        if (hasLpConfigured && adjustedVtLpAmount > 0 && lpAdaAmount > 0) {
          const existingLpClaim = await this.claimRepository.findOne({
            where: { vault: { id: vault.id }, type: ClaimType.LP },
          });
          if (existingLpClaim) {
            await this.claimRepository.update(existingLpClaim.id, {
              amount: String(adjustedVtLpAmount),
              lovelace_amount: String(lpAdaInLovelace),
            });
            this.logger.log(
              `Updated existing LP claim: ${adjustedVtLpAmount} VT, ${lpAdaAmount} ADA`,
            );
          } else {
            await this.claimRepository.save({
              vault: { id: vault.id },
              type: ClaimType.LP,
              amount: String(adjustedVtLpAmount),
              status: ClaimStatus.AVAILABLE,
              lovelace_amount: String(lpAdaInLovelace),
            });
            this.logger.log(
              `Created LP claim: ${adjustedVtLpAmount} VT, ${lpAdaAmount} ADA`,
            );
          }
        }

        // Calculate ONE multiplier for the entire vault, excluding LP VT from supply
        // Multiplier = (vtSupply - lpVtAmount) / ADA acquired (in lovelace)
        const totalAcquiredLovelace = totalAcquiredAda * 1_000_000;
        const distributableVtSupply =
          vtSupply - (hasLpConfigured ? lpVtAmount : 0);
        const vaultMultiplier =
          totalAcquiredLovelace > 0
            ? Math.floor(distributableVtSupply / totalAcquiredLovelace)
            : 0;

        // Handle multiplier underflow: increase decimals and skip this cycle
        if (
          vaultMultiplier === 0 &&
          totalAcquiredLovelace > 0 &&
          distributableVtSupply > 0
        ) {
          // Calculate additional decimals needed: ensure multiplier >= 1
          // We need: (distributableVtSupply * 10^n) / totalAcquiredLovelace >= 1
          // So: n >= log10(totalAcquiredLovelace / distributableVtSupply)
          const ratio = totalAcquiredLovelace / distributableVtSupply;
          const additionalDecimals = Math.ceil(Math.log10(ratio));
          const newDecimals = vault.ft_token_decimals + additionalDecimals;

          this.logger.warn(
            `Acquire-only vault ${vault.id}: multiplier would be 0. ` +
              `Increasing decimals from ${vault.ft_token_decimals} to ${newDecimals} ` +
              `(+${additionalDecimals} decimals). Deleting existing claims and skipping this cycle.`,
          );

          // Delete any existing claims so next cycle can create them fresh with correct amounts
          await this.claimRepository.delete({
            vault: { id: vault.id },
            type: In([ClaimType.ACQUIRER, ClaimType.LP]),
          });

          // Update vault decimals and exit - next cycle will handle distribution with correct decimals
          await this.vaultRepository.update(
            { id: vault.id },
            { ft_token_decimals: newDecimals },
          );
          return;
        }

        // Build acquirer claims (all using the same vault-level multiplier)
        const acquirerClaims: Partial<Claim>[] = [];

        for (const tx of acquisitionTransactions) {
          if (!tx.user || !tx.user.id) continue;
          const adaSent = tx.amount || 0;
          if (adaSent <= 0) continue;

          const claimExists = await this.claimRepository.exists({
            where: { transaction: { id: tx.id }, type: ClaimType.ACQUIRER },
          });
          if (claimExists) continue;

          // Calculate claim amount: multiplier * ADA sent (in lovelace)
          const claimAmount = vaultMultiplier * adaSent * 1_000_000;

          acquirerClaims.push(
            this.claimRepository.create({
              user: { id: tx.user.id },
              vault: { id: vault.id },
              type: ClaimType.ACQUIRER,
              amount: String(claimAmount),
              status: ClaimStatus.PENDING,
              transaction: { id: tx.id },
              multiplier: vaultMultiplier,
              is_treasury_claim: true,
            }),
          );
        }

        if (acquirerClaims.length > 0) {
          await this.claimRepository.save(acquirerClaims);
        }

        // For acquire-only: asset multipliers for ADA (empty policy/name for ADA)
        const acquireMultiplier: [string, string | null, number][] =
          vaultMultiplier > 0 ? [["", "", vaultMultiplier]] : [];
        const adaDistribution: [string, string | null, number][] = [];

        const response = await this.vaultManagingService.updateVaultMetadataTx({
          vault,
          acquireMultiplier,
          adaDistribution,
          adaPairMultiplier: hasLpConfigured ? adaPairMultiplier : 0,
          vaultStatus: SmartContractVaultStatus.SUCCESSFUL,
        });

        if (!response.txHash) {
          this.logger.error(
            `Failed to get txHash for acquire-only vault ${vault.id} metadata update`,
          );
          return;
        }

        try {
          await this.metadataRegistryApiService.submitVaultTokenMetadata(
            vault.id,
          );
        } catch (err) {
          this.logger.error(
            `Failed to submit token metadata for acquire-only vault ${vault.id}:`,
            err.message,
          );
        }

        const vtPrice = totalAcquiredAda > 0 ? totalAcquiredAda / vtSupply : 0;
        const fdv = totalAcquiredAda;

        await this.executePhaseTransition({
          vaultId: vault.id,
          newStatus: VaultStatus.locked,
          phaseStartField: "governance_phase_start",
          newScStatus: SmartContractVaultStatus.SUCCESSFUL,
          txHash: response.txHash,
          acquire_multiplier: acquireMultiplier,
          ada_distribution: adaDistribution,
          ada_pair_multiplier: hasLpConfigured ? adaPairMultiplier : 0,
          vtPrice,
          fdv,
          fdvTvl: 1,
        });

        try {
          this.eventEmitter.emit("distribution.claim_available", {
            vaultId: vault.id,
            vaultName: vault.name,
            tokenHolderIds: [
              ...new Set(
                acquisitionTransactions.map((t) => t.user_id).filter(Boolean),
              ),
            ],
          });
          this.eventEmitter.emit("vault.success", {
            vaultId: vault.id,
            vaultName: vault.name,
            tokenHoldersIds: [
              ...new Set(
                acquisitionTransactions.map((t) => t.user_id).filter(Boolean),
              ),
            ],
            adaSpent: totalAcquiredAda,
            tokenPercentage: 100,
            tokenTicker: vault.vault_token_ticker,
            impliedVaultValue: totalAcquiredAda,
          });
        } catch (err) {
          this.logger.error(
            `Error emitting success events for acquire-only vault ${vault.id}:`,
            err,
          );
        }
      } else {
        const failureMessage =
          minThresholdLovelace !== null && minThresholdLovelace > 0
            ? `Acquire-only vault ${vault.id} failed: threshold not met (acquired ${totalAcquiredLovelace} lovelace, required ${minThresholdLovelace} lovelace)`
            : `Acquire-only vault ${vault.id} failed: no ADA was acquired during the acquire window`;

        this.logger.warn(failureMessage);

        const response = await this.vaultManagingService.updateVaultMetadataTx({
          vault,
          vaultStatus: SmartContractVaultStatus.CANCELLED,
        });
        await this.claimsService.createCancellationClaims(
          vault,
          "threshold_not_met",
        );

        await this.executePhaseTransition({
          vaultId: vault.id,
          newStatus: VaultStatus.failed,
          newScStatus: SmartContractVaultStatus.CANCELLED,
          txHash: response.txHash,
          failureReason: VaultFailureReason.ACQUIRE_THRESHOLD_NOT_MET,
          failureDetails: {
            message:
              minThresholdLovelace !== null && minThresholdLovelace > 0
                ? `Acquire-only vault minimum threshold not met`
                : `Acquire-only vault failed: no ADA was acquired`,
            requiredLovelace: minThresholdLovelace,
            actualLovelace: totalAcquiredLovelace,
            acquiredAda: totalAcquiredAda,
          },
        });

        await new Promise((resolve) => setTimeout(resolve, 20000));

        try {
          this.eventEmitter.emit("vault.failed", {
            vaultId: vault.id,
            vaultName: vault.name,
            acquirerIds: [
              ...new Set(
                acquisitionTransactions.map((t) => t.user_id).filter(Boolean),
              ),
            ],
          });
          this.eventEmitter.emit("vault.failed.email", { vault });
        } catch (err) {
          this.logger.error(
            `Error emitting failure events for acquire-only vault ${vault.id}:`,
            err,
          );
        }
      }
    } catch (error) {
      this.logger.error(
        `Error executing acquire-only transition for vault ${vault.id}:`,
        error,
      );
    }
  }

  /**
   * EVM: acquire-only vaults that scheduled their acquire window for a later
   * date stay `published` after creation (the webhook only opens immediate
   * ones). The contract already holds the scheduled window, so this is a
   * DB-only flip at that time, with the phase start pinned to the scheduled
   * moment so the DB and on-chain windows end together.
   */
  private async handleEvmScheduledAcquireOpen(): Promise<void> {
    if (!this.isEvmCycleAutomationEnabled()) return;
    try {
      const result = await this.vaultRepository
        .createQueryBuilder()
        .update(Vault)
        // The signer opens the on-chain window at max(scheduled, creation), so the DB phase start must match.
        .set({
          vault_status: VaultStatus.acquire,
          acquire_phase_start: () =>
            "GREATEST(acquire_open_window_time, created_at)",
        })
        .where("chain_type = :evmChain", { evmChain: ChainType.robinhood })
        .andWhere("vault_status = :status", { status: VaultStatus.published })
        .andWhere("is_acquire_only = true")
        .andWhere("contract_address IS NOT NULL")
        .andWhere("acquire_open_window_type = :type", {
          type: InvestmentWindowType.custom,
        })
        .andWhere("acquire_open_window_time IS NOT NULL")
        .andWhere("acquire_open_window_time <= :now", { now: new Date() })
        .execute();
      if (result.affected) {
        this.logger.log(
          `EVM scheduled acquire opened for ${result.affected} vault(s)`,
        );
      }
    } catch (error) {
      this.logger.error(
        `EVM scheduled acquire open failed: ${(error as Error).message}`,
      );
    }
  }

  /**
   * EVM: DB-only status flip from `contribution` → `acquire` once the
   * configured contribution window has elapsed. This is a UI label only —
   * the on-chain contract has independent asset and acquire windows that
   * run in parallel; the DB status is what the client uses to render the
   * current phase.
   *
   * Nothing on-chain changes here. The real transition to `locked` still
   * requires closeCycle via handleEvmContributionToSnapshotReady +
   * handleEvmAcquireToLocked.
   */
  private async handleEvmContributionToAcquireLabel(): Promise<void> {
    if (!this.isEvmCycleAutomationEnabled()) return;
    const now = new Date();
    try {
      const result = await this.vaultRepository
        .createQueryBuilder()
        .update(Vault)
        .set({ vault_status: VaultStatus.acquire, acquire_phase_start: now })
        .where("chain_type = :evmChain", { evmChain: ChainType.robinhood })
        .andWhere("vault_status = :status", {
          status: VaultStatus.contribution,
        })
        .andWhere("contribution_phase_start IS NOT NULL")
        .andWhere("contribution_duration IS NOT NULL")
        .andWhere(
          `contribution_phase_start + (contribution_duration * interval '1 millisecond') <= :now`,
          { now },
        )
        .andWhere("evm_root_committed_at IS NULL")
        .andWhere("evm_cancel_cycle_tx_hash IS NULL")
        .andWhere("CAST(tokens_for_acquires AS numeric) > 0")
        .returning(["id"])
        .execute();
      if (result.affected && result.affected > 0) {
        this.logger.log(
          `EVM label flip: ${result.affected} vault(s) contribution → acquire`,
        );
        // Same notification the Cardano contribution → acquire transition sends.
        for (const row of (result.raw ?? []) as { id: string }[]) {
          await this.emitEvmContributionCompleteEvent(row.id);
        }
      }
    } catch (err) {
      this.logger.error(
        `EVM contribution→acquire label sweep failed: ${(err as Error).message}`,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // EVM: contribution/acquire → ready snapshot.
  //
  // Bridges the gap between "user contributions have flowed in" and
  // handleEvmAcquireToLocked (which needs a `ready` snapshot to broadcast
  // closeCycle). For every EVM vault whose on-chain cycle windows have closed
  // and whose native collection meets the on-chain min threshold, this method:
  //   1. Reads the on-chain cycle (currentCycleId + getCycle).
  //   2. Skips vaults whose cycle is not Active, whose windows are still open,
  //      or whose collection is below `minAcquireThreshold` (those go to the
  //      refund pipeline instead).
  //   3. Skips vaults that already have a non-`calculated` snapshot for this
  //      cycle — we never recompute a snapshot that has been marked ready or
  //      committed on-chain.
  //   4. Runs the lock-time pricing pipeline, computes the allocation snapshot,
  //      and marks it `ready`.
  //
  // Gated by the same feature flag as the rest of the EVM cycle automation.
  // ---------------------------------------------------------------------------
  private async handleEvmContributionToSnapshotReady(): Promise<void> {
    if (!this.isEvmCycleAutomationEnabled()) return;

    // Candidate vaults: EVM, deployed, no root yet committed, not cancelled,
    // in acquire or higher status. Vaults must transition contribution → acquire
    // via handleEvmContributionToAcquireLabel FIRST before we build snapshots here.
    // We include `published` for edge cases where DB row lags behind on-chain state.
    const candidates: Array<
      Pick<
        Vault,
        | "id"
        | "contract_address"
        | "vault_status"
        | "ft_token_decimals"
        | "acquire_phase_start"
        | "acquire_window_duration"
        | "tokens_for_acquires"
        | "expansion_phase_start"
        | "expansion_duration"
      >
    > = await this.vaultRepository
      .createQueryBuilder("vault")
      .where("vault.chain_type = :evmChain", { evmChain: ChainType.robinhood })
      .andWhere("vault.contract_address IS NOT NULL")
      .andWhere("vault.evm_root_committed_at IS NULL")
      .andWhere("vault.evm_cancel_cycle_tx_hash IS NULL")
      .andWhere("vault.vault_status IN (:...statuses)", {
        statuses: [
          VaultStatus.contribution,
          VaultStatus.acquire,
          VaultStatus.published,
          VaultStatus.expansion,
          VaultStatus.acquire_expansion,
        ],
      })
      .andWhere("vault.id NOT IN (:...processingIds)", {
        processingIds:
          this.processingVaults.size > 0
            ? Array.from(this.processingVaults)
            : ["00000000-0000-0000-0000-000000000000"],
      })
      .select([
        "vault.id",
        "vault.contract_address",
        "vault.vault_status",
        "vault.ft_token_decimals",
        "vault.acquire_phase_start",
        "vault.acquire_window_duration",
        "vault.tokens_for_acquires",
        "vault.expansion_phase_start",
        "vault.expansion_duration",
        "vault.evm_protocol_version",
      ])
      .getMany();

    if (candidates.length === 0) return;

    const nowSec = BigInt(Math.floor(Date.now() / 1000));
    const snapshotsRepo = this.dataSource.getRepository(EvmValuationSnapshot);

    for (const vault of candidates) {
      if (this.processingVaults.has(vault.id)) continue;

      // Vaults with acquirers must pass through the acquire label flip first;
      // only 0% acquirer vaults can snapshot directly from contribution.
      if (
        vault.vault_status === VaultStatus.contribution &&
        Number(vault.tokens_for_acquires) > 0
      )
        continue;

      let cycleId: bigint;
      let nativeCollected: bigint;
      let minThreshold: bigint;
      try {
        cycleId = await this.evmContractReader.currentCycleId(
          vault.contract_address as `0x${string}`,
        );
        if (cycleId === 0n) {
          this.logger.debug(
            `EVM snapshot skip: vault=${vault.id} reason=no-cycle-opened`,
          );
          continue;
        }

        const cycleView = await this.evmContractReader.getCycle(
          vault.contract_address as `0x${string}`,
          cycleId,
        );

        // Only act on Active cycles — Locked/Cancelled are handled elsewhere.
        if (cycleView.status !== EvmCycleStatus.Active) {
          this.logger.debug(
            `EVM snapshot skip: vault=${vault.id} cycle=${cycleId} reason=cycle-not-active status=${cycleView.status}`,
          );
          continue;
        }

        // Both configured windows must have ended. Zero-length windows are
        // treated as already closed.
        const assetEnded =
          cycleView.assetWindow.end === 0n ||
          cycleView.assetWindow.end <= nowSec;
        // Acquire expansion ends with its governance duration, not the on-chain
        // window ("no limit" opens the window for a year).
        const expansionEnded =
          vault.vault_status === VaultStatus.acquire_expansion &&
          !!vault.expansion_phase_start &&
          vault.expansion_duration != null &&
          new Date(vault.expansion_phase_start).getTime() +
            Number(vault.expansion_duration) <=
            Date.now();

        // Acquire expansion that reached its "Maximum ETH" ends early: right away when no
        // contribution signature is still usable, otherwise once the last one expires (ETH
        // landing after the snapshot would sit in no Merkle leaf). New signatures are refused
        // at the maximum. The duration-ended path then snapshots, closes the cycle
        // (vault → locked) and mints the VT.
        if (
          vault.vault_status === VaultStatus.acquire_expansion &&
          !expansionEnded &&
          vault.expansion_phase_start
        ) {
          await this.shortenAcquireExpansionAtMax(
            vault,
            cycleId,
            cycleView.nativeCollected,
            cycleView.openedAt,
          );
        }
        if (!assetEnded) continue;

        // The snapshot is built only once the acquire window is closed ON-CHAIN. While it is
        // open, a contributor can `cancelContribution` after the snapshot and still be in the
        // root `closeCycle` commits — refunded AND allocated VT. A normal cycle and an expansion
        // that runs its full duration end on-chain no later than in the DB, so they pass here.
        // An acquire expansion that ended early (its "Maximum ETH") is ended in the DB only:
        // close its window on-chain first (vaults created from the post-V10 deployer), and
        // snapshot on a later tick. Older vaults have no `closeAcquireWindow`; they wait for the
        // on-chain end (shortenAcquireExpansionAtMax does not shorten them).
        const acquireEndedOnChain =
          cycleView.acquireWindow.end === 0n ||
          cycleView.acquireWindow.end <= nowSec;
        if (!acquireEndedOnChain) {
          if (expansionEnded) {
            const closed =
              await this.evmCycleCloseService.closeAcquireWindowIfSupported(
                vault.id,
              );
            const msg =
              `EVM snapshot deferred: vault=${vault.id} cycle=${cycleId} expansion ended but on-chain acquire ` +
              `window open — ${closed ? "closed it on-chain, snapshot next tick" : "no closeAcquireWindow on this vault, waiting for the on-chain end"}`;
            if (closed) this.logger.log(msg);
            else this.logger.debug(msg);
          }
          continue;
        }

        // DB-side guard: on-chain both windows share the same end time when
        // acquire_open_window_type=upon-asset-window-closing, so the on-chain
        // check above passes the moment the asset window closes. We must also
        // wait for the DB-recorded sequential acquire window to elapse.
        // acquire_window_duration is a bigint column — TypeORM hands it back as a
        // string, so it must be coerced or `+` concatenates instead of adding.
        if (vault.acquire_phase_start && vault.acquire_window_duration) {
          const dbAcquireEnd =
            new Date(vault.acquire_phase_start).getTime() +
            Number(vault.acquire_window_duration);
          if (dbAcquireEnd > Date.now()) {
            this.logger.debug(
              `EVM snapshot skip: vault=${vault.id} cycle=${cycleId} reason=db-acquire-window-open ` +
                `endsAt=${new Date(dbAcquireEnd).toISOString()}`,
            );
            continue;
          }
        }

        nativeCollected = cycleView.nativeCollected;
        minThreshold = cycleView.minAcquireThreshold;
      } catch (err) {
        this.logger.warn(
          `EVM handleEvmContributionToSnapshotReady: on-chain read failed for vault ${vault.id} ` +
            `(${vault.contract_address}): ${(err as Error).message}`,
        );
        continue;
      }

      // Threshold not met → refund path picks it up. Nothing to snapshot here.
      if (nativeCollected < minThreshold) {
        this.logger.debug(
          `EVM snapshot skip: vault=${vault.id} cycle=${cycleId} reason=below-min-threshold ` +
            `collected=${nativeCollected} min=${minThreshold}`,
        );
        continue;
      }

      // Parity with Cardano flow: enforce asset whitelist min/max caps before
      // preparing lock snapshot. If violated, cancel on-chain cycle and mark
      // vault failed with explicit details + notifications.
      const whitelistCheck = await this.validateEvmAssetWhitelistThresholds(
        vault.id,
      );
      if (!whitelistCheck.isValid) {
        await this.cancelAndFailEvmVault(vault.id, cycleId, {
          failureReason: VaultFailureReason.ASSET_THRESHOLD_VIOLATION,
          failureDetails: {
            message: "Assets do not meet threshold requirements",
            thresholdViolations: whitelistCheck.thresholdViolations,
            hasAnyAssets: whitelistCheck.hasAnyAssets,
            contributedAssetsCount: whitelistCheck.contributedAssetsCount,
          },
          cancelReason: `Asset whitelist threshold violation at cycle close: ${JSON.stringify(
            whitelistCheck.thresholdViolations,
          )}`,
        });
        continue;
      }

      // Idempotency: skip if a non-`calculated` snapshot already exists.
      // (`computeSnapshot` also enforces this, but querying first avoids
      // unnecessary pricing work.)
      const existing = await snapshotsRepo.findOne({
        where: { vault_id: vault.id, cycle_id: cycleId.toString() },
        select: ["id", "status", "failure_reason", "submit_tx_hash"],
      });
      // A closeCycle refused in simulation with ExpansionWindowTooShort (V13 24 h minimum) sent
      // nothing, yet older code marked its snapshot `failed`, which nothing retries. The cycle is
      // still Active on-chain (checked above), so rebuild it: prices are refreshed and the close
      // runs once the minimum has passed (the commit step waits for it).
      if (
        existing?.status === EvmSnapshotStatus.failed &&
        !existing.submit_tx_hash &&
        isExpansionWindowTooShortReason(existing.failure_reason)
      ) {
        const reset = await snapshotsRepo.update(
          { id: existing.id, status: EvmSnapshotStatus.failed },
          {
            status: EvmSnapshotStatus.calculated,
            failure_reason:
              "closeCycle refused before the V13 expansion minimum; rebuilding",
          },
        );
        if (!reset.affected) continue;
        existing.status = EvmSnapshotStatus.calculated;
        this.logger.warn(
          `EVM snapshot ${existing.id} (vault=${vault.id} cycle=${cycleId}) failed on ExpansionWindowTooShort — ` +
            `reset to calculated for a rebuild`,
        );
      }
      if (existing && existing.status !== EvmSnapshotStatus.calculated)
        continue;

      this.processingVaults.add(vault.id);
      try {
        this.logger.log(
          `EVM snapshot build: vault=${vault.id} cycle=${cycleId} nativeCollected=${nativeCollected} threshold=${minThreshold}`,
        );

        // An expansion cycle nobody contributed to has nothing to price. Close it
        // with an empty allocation so the vault returns to locked; cancelling it
        // would cancel the whole vault on-chain.
        if (
          (vault.vault_status === VaultStatus.expansion ||
            vault.vault_status === VaultStatus.acquire_expansion) &&
          (await this.evmAllocationService.isCycleEmpty(
            vault.id,
            vault.contract_address as `0x${string}`,
            cycleId,
            nativeCollected,
          ))
        ) {
          const { snapshotId } =
            await this.evmAllocationService.computeEmptySnapshot(
              vault.id,
              cycleId,
            );
          await this.evmAllocationService.markReady(snapshotId);
          this.logger.log(
            `EVM empty expansion cycle: vault=${vault.id} cycle=${cycleId} snapshot=${snapshotId} ready`,
          );
          continue;
        }

        // 1. Price every active contribution at lock-time.
        const pricing =
          await this.evmLockTimePricingService.resolvePricesForCycle(
            vault.id,
            cycleId,
          );

        // 2. For expansion cycles with limit pricing, compute VT entitlements directly
        //    from limitPrice × normalizedQuantity instead of using full vault supply.
        let expansionVtOverride: Map<string, bigint> | undefined;
        if (vault.vault_status === VaultStatus.expansion) {
          const expansionProposal = await this.proposalRepository.findOne({
            where: {
              vaultId: vault.id,
              proposalType: ProposalType.EXPANSION,
              status: ProposalStatus.EXECUTED,
            },
            order: { createdAt: "DESC" },
          });
          const expCfg = expansionProposal?.metadata?.expansion;
          if (expCfg?.priceType === "limit" && expCfg.limitPrice > 0) {
            const vtDecimals = vault.ft_token_decimals ?? 18;
            const vtDecimalMul = 10n ** BigInt(vtDecimals);
            const SCALE = 1_000_000n;
            const limitPriceScaled = BigInt(
              Math.round(expCfg.limitPrice * 1_000_000),
            );
            expansionVtOverride = new Map<string, bigint>();
            for (const [contribId, v] of pricing.contributionValues) {
              const unitPrice = BigInt(v.unitPriceNative);
              if (unitPrice === 0n) continue;
              const valueNative = BigInt(v.valueNative);
              // VT = (valueNative / unitPrice) * limitPrice * 10^vtDecimals
              expansionVtOverride.set(
                contribId,
                (valueNative * limitPriceScaled * vtDecimalMul) /
                  (unitPrice * SCALE),
              );
            }
            this.logger.log(
              `EVM expansion limit-price override: vault=${vault.id} limitPrice=${expCfg.limitPrice} contributions=${expansionVtOverride.size} ` +
                `totalVt=${[...expansionVtOverride.values()].reduce((a, b) => a + b, 0n)} base units`,
            );
          }
        }

        if (vault.vault_status === VaultStatus.acquire_expansion) {
          const acquireExpansionProposal =
            await this.proposalRepository.findOne({
              where: {
                vaultId: vault.id,
                proposalType: ProposalType.ACQUIRE_EXPANSION,
                status: ProposalStatus.EXECUTED,
              },
              order: { createdAt: "DESC" },
            });
          const expCfg = acquireExpansionProposal?.metadata?.acquireExpansion;
          if (expCfg?.priceType === "limit" && expCfg.limitPrice > 0) {
            const vtDecimals = vault.ft_token_decimals ?? 18;
            const vtDecimalMul = 10n ** BigInt(vtDecimals);
            const SCALE = 1_000_000n;
            const NATIVE_UNIT = 10n ** 18n;
            const limitPriceScaled = BigInt(
              Math.round(expCfg.limitPrice * 1_000_000),
            );
            expansionVtOverride = new Map<string, bigint>();
            for (const [contribId, v] of pricing.contributionValues) {
              const unitPrice = BigInt(v.unitPriceNative);
              if (unitPrice === 0n) continue;
              // valueNative is already in wei and limitPrice is VT per 1 whole native
              // unit, so scale by the native decimals (18), not by the unit price.
              const valueNative = BigInt(v.valueNative);
              expansionVtOverride.set(
                contribId,
                (valueNative * limitPriceScaled * vtDecimalMul) /
                  (NATIVE_UNIT * SCALE),
              );
            }
            this.logger.log(
              `EVM acquire-expansion limit-price override: vault=${vault.id} limitPrice=${expCfg.limitPrice} contributions=${expansionVtOverride.size} ` +
                `totalVt=${[...expansionVtOverride.values()].reduce((a, b) => a + b, 0n)} base units`,
            );
          } else if (expCfg?.priceType === "nav") {
            expansionVtOverride = await this.navAcquireExpansionOverride(
              vault.id,
              cycleId,
              pricing.contributionValues,
            );
          }
        }

        // 3. Compute + persist the snapshot (status='calculated').
        const { snapshotId, leafCount } =
          await this.evmAllocationService.computeSnapshot({
            vaultId: vault.id,
            cycleId,
            contributionValues: pricing.contributionValues,
            priceSource: pricing.priceSource,
            rawPrices: pricing.rawPrices,
            normalizedPrices: pricing.normalizedPrices,
            expansionVtOverride,
          });

        // 3. Advance to 'ready' so handleEvmAcquireToLocked will broadcast
        //    closeCycle on the next tick.
        await this.evmAllocationService.markReady(snapshotId);

        this.logger.log(
          `EVM snapshot ready: vault=${vault.id} cycle=${cycleId} snapshot=${snapshotId} leaves=${leafCount}`,
        );
      } catch (err) {
        if (err instanceof MissingPriceError) {
          await this.cancelAndFailEvmVault(vault.id, cycleId, {
            failureReason: VaultFailureReason.ASSET_THRESHOLD_VIOLATION,
            failureDetails: {
              message:
                "Missing lock-time pricing for one or more contributed assets",
              error: err.message,
            },
            cancelReason: `Missing lock-time pricing at cycle close: ${err.message}`,
          });
          continue;
        }
        if (err instanceof EmptyAllocationError) {
          await this.cancelAndFailEvmVault(vault.id, cycleId, {
            failureReason: VaultFailureReason.ACQUIRE_THRESHOLD_NOT_MET,
            failureDetails: {
              message:
                "No distributable allocation at cycle close — nothing was acquired",
              nativeCollected: nativeCollected.toString(),
              tokensForAcquires: vault.tokens_for_acquires,
              error: err.message,
            },
            cancelReason: `Zero allocation at cycle close: ${err.message}`,
          });
          continue;
        }
        this.logger.error(
          `EVM handleEvmContributionToSnapshotReady failed for vault ${vault.id} cycle ${cycleId}: ${(err as Error).message}`,
        );
      } finally {
        this.processingVaults.delete(vault.id);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // EVM: broadcast closeCycle for vaults whose snapshot is ready.
  //
  // Lifecycle paths supported (all three end at Locked):
  //   Contribution → Locked                     (Acquire window absent/zero-length)
  //   Acquire      → Locked                     (Asset window absent/zero-length)
  //   Contribution → Acquire → Locked           (standard two-window flow)
  //
  // We do NOT filter by DB `vault_status` — the source of truth for close
  // eligibility is the on-chain cycle. This method requires:
  //   1. A snapshot for the vault + cycle is in status='ready'.
  //   2. On-chain cycle status is Active AND both configured windows have ended.
  //      (closeCycleForVault's own preflight enforces (1) and Cycle=Active.
  //       We enforce (2) here so we don't broadcast during a still-open window.)
  //
  // Gated by env `EVM_CYCLE_AUTOMATION_ENABLED=true`. Defaults to false while
  // pricing, reconciliation, and webhook handlers are still being built out.
  // ---------------------------------------------------------------------------
  private async handleEvmAcquireToLocked(): Promise<void> {
    if (!this.isEvmCycleAutomationEnabled()) return;

    const readySnapshots = await this.dataSource
      .getRepository(EvmValuationSnapshot)
      .createQueryBuilder("snap")
      .innerJoin(Vault, "vault", "vault.id = snap.vault_id")
      .where("snap.status = :status", { status: EvmSnapshotStatus.ready })
      .andWhere("vault.chain_type = :evmChain", {
        evmChain: ChainType.robinhood,
      })
      .andWhere("vault.evm_root_committed_at IS NULL")
      .select(["snap.id", "snap.vault_id", "snap.cycle_id", "snap.created_at"])
      .getMany();

    if (readySnapshots.length === 0) return;

    const nowSec = BigInt(Math.floor(Date.now() / 1000));

    for (const snap of readySnapshots) {
      if (this.processingVaults.has(snap.vault_id)) continue;

      // On-chain gate: both windows must have ended AND cycle must still be Active.
      // Note: closeCycleForVault repeats the Active check under its DB gate.
      let bothWindowsClosed = false;
      try {
        const vault = await this.vaultRepository.findOne({
          where: { id: snap.vault_id },
          select: [
            "id",
            "contract_address",
            "chain_id",
            "vault_status",
            "expansion_phase_start",
            "expansion_duration",
            "evm_protocol_version",
          ],
        });
        if (!vault?.contract_address) continue;
        const cycleView = await this.evmContractReader.getCycle(
          vault.contract_address as `0x${string}`,
          BigInt(snap.cycle_id),
        );
        // Cycle must still be Active on-chain.
        if (cycleView.status !== 0 /* EvmCycleStatus.Active */) continue;
        // V13: an expansion cannot be closed before 24 h after it opened, even if it reached its
        // ETH maximum early; closeCycle would revert (ExpansionWindowTooShort). Wait instead.
        const earliestClose = v13ExpansionEarliestClose(
          vault,
          vault.vault_status === VaultStatus.acquire_expansion ||
            vault.vault_status === VaultStatus.expansion,
          cycleView.openedAt,
        );
        if (earliestClose !== null && nowSec < earliestClose) {
          this.logger.debug(
            `EVM closeCycle waiting: vault=${snap.vault_id} cycle=${snap.cycle_id} — V13 expansion closes no ` +
              `earlier than ${new Date(Number(earliestClose) * 1000).toISOString()}`,
          );
          continue;
        }
        // Both windows must have ended ON-CHAIN. Zero-length windows (start==end==0)
        // are treated as already closed. There is deliberately no DB-duration bypass:
        // while the acquire window is open on-chain a contributor can cancel after the
        // snapshot and keep their allocation (see handleEvmContributionToSnapshotReady,
        // which closes an early-ended expansion's window before snapshotting).
        const assetEnded =
          cycleView.assetWindow.end === 0n ||
          cycleView.assetWindow.end <= nowSec;
        const acquireEnded =
          cycleView.acquireWindow.end === 0n ||
          cycleView.acquireWindow.end <= nowSec;
        bothWindowsClosed = assetEnded && acquireEnded;

        // A snapshot built before the acquire window closed may include a contribution that
        // was cancelled afterwards. Send it back for a rebuild instead of committing it.
        const acquireEndMs = Number(cycleView.acquireWindow.end) * 1000;
        if (
          bothWindowsClosed &&
          acquireEndMs > 0 &&
          new Date(snap.created_at).getTime() < acquireEndMs
        ) {
          await this.dataSource.getRepository(EvmValuationSnapshot).update(
            { id: snap.id, status: EvmSnapshotStatus.ready },
            {
              status: EvmSnapshotStatus.calculated,
              failure_reason:
                "built before the acquire window closed on-chain; rebuilding",
            },
          );
          this.logger.warn(
            `EVM closeCycle skipped: vault=${snap.vault_id} cycle=${snap.cycle_id} snapshot=${snap.id} was built ` +
              `before the acquire window closed on-chain — reset to calculated for a rebuild`,
          );
          continue;
        }
      } catch (err) {
        this.logger.warn(
          `EVM handleEvmAcquireToLocked window check failed for vault ${snap.vault_id}: ${(err as Error).message}`,
        );
        continue;
      }
      if (!bothWindowsClosed) continue;

      this.processingVaults.add(snap.vault_id);
      try {
        this.logger.log(
          `EVM closeCycle: vault=${snap.vault_id} cycle=${snap.cycle_id} snapshot=${snap.id}`,
        );
        await this.evmCycleCloseService.closeCycleForVault(
          snap.vault_id,
          BigInt(snap.cycle_id),
        );
        // closeCycleForVault returns once the cycle is confirmed and the vault is locked.
        await this.emitEvmVaultLockedEvents(snap.vault_id, snap.cycle_id);
      } catch (err) {
        this.logger.error(
          `EVM closeCycle failed for vault ${snap.vault_id} cycle ${snap.cycle_id}: ${(err as Error).message}`,
        );
      } finally {
        this.processingVaults.delete(snap.vault_id);
      }
    }
  }

  private async validateEvmAssetWhitelistThresholds(vaultId: string): Promise<{
    isValid: boolean;
    thresholdViolations: Array<{
      policyId: string;
      count: number;
      min: number;
      max: number;
    }>;
    hasAnyAssets: boolean;
    contributedAssetsCount: number;
  }> {
    const vault = await this.vaultRepository.findOne({
      where: { id: vaultId },
      relations: ["assets_whitelist"],
    });

    // An index vault's whitelist lists the basket it will BUY after lock; nothing
    // is ever contributed against it, so contribution caps do not apply.
    if (
      !vault ||
      !vault.assets_whitelist?.length ||
      vault.vault_archetype === VaultArchetype.index_weighted
    ) {
      return {
        isValid: true,
        thresholdViolations: [],
        hasAnyAssets: false,
        contributedAssetsCount: 0,
      };
    }

    // Counted from the chain: contributions that landed and were not refunded. DB Asset rows can
    // exist without a contribution, and a cancelled one keeps its row (RELEASED), so counting rows
    // let anyone push a vault over a maximum (failing it) or satisfy a minimum without assets.
    const usage = await this.evmContributionCaps.onChainUsage(vaultId);
    const policyIdCounts = Object.fromEntries(usage.perAsset) as Record<
      string,
      number
    >;

    const hasAnyAssets = usage.contributionCount > 0;
    const thresholdViolations: Array<{
      policyId: string;
      count: number;
      min: number;
      max: number;
    }> = [];

    for (const whitelistItem of vault.assets_whitelist) {
      const policyId = (whitelistItem.policy_id || "").toLowerCase();
      const count = Number(policyIdCounts[policyId]) || 0;
      const minRequired = Number(whitelistItem.asset_count_cap_min);
      const maxAllowed = Number(whitelistItem.asset_count_cap_max);

      const isSoftRequirement = hasAnyAssets && minRequired === 1;
      const violatesMinimum = !isSoftRequirement && count < minRequired;
      const violatesMaximum = count > maxAllowed;

      if (violatesMinimum || violatesMaximum) {
        thresholdViolations.push({
          policyId: whitelistItem.policy_id,
          count,
          min: minRequired,
          max: maxAllowed,
        });
      }
    }

    return {
      isValid: thresholdViolations.length === 0,
      thresholdViolations,
      hasAnyAssets,
      contributedAssetsCount: usage.contributionCount,
    };
  }

  private async cancelAndFailEvmVault(
    vaultId: string,
    cycleId: bigint,
    data: {
      failureReason: VaultFailureReason;
      failureDetails: Record<string, any>;
      cancelReason: string;
    },
  ): Promise<void> {
    try {
      const cancelResponse = await this.evmCycleCloseService.cancelCurrentCycle(
        vaultId,
        data.cancelReason,
        data.failureDetails.message,
      );

      await this.executePhaseTransition({
        vaultId,
        newStatus: VaultStatus.failed,
        newScStatus: SmartContractVaultStatus.CANCELLED,
        txHash: cancelResponse.txHash,
        failureReason: data.failureReason,
        failureDetails: {
          ...data.failureDetails,
          cycleId: cycleId.toString(),
          chainType: ChainType.robinhood,
        },
      });

      await this.emitEvmVaultFailedEvents(vaultId);
    } catch (err) {
      this.logger.error(
        `EVM cancelAndFail failed for vault ${vaultId} cycle ${cycleId}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * EVM counterpart of the Cardano lock notifications (`vault.success` +
   * `distribution.claim_available`). Recipients are the users behind the
   * cycle's allocation addresses (contributors and acquirers alike).
   */
  private async emitEvmVaultLockedEvents(
    vaultId: string,
    cycleId: string,
  ): Promise<void> {
    try {
      const vault = await this.vaultRepository.findOne({
        where: { id: vaultId },
        select: [
          "id",
          "name",
          "vault_status",
          "vault_token_ticker",
          "tokens_for_acquires",
        ],
      });
      if (!vault || vault.vault_status !== VaultStatus.locked) return;

      const allocations = await this.dataSource
        .getRepository(EvmAllocation)
        .find({
          where: { vault_id: vaultId, cycle_id: cycleId },
          select: ["contributor"],
        });
      const addresses = [
        ...new Set(allocations.map((a) => a.contributor.toLowerCase())),
      ];
      const holders = addresses.length
        ? await this.dataSource
            .getRepository(User)
            .createQueryBuilder("user")
            .select("user.id", "id")
            .where("LOWER(user.address) IN (:...addresses)", { addresses })
            .getRawMany<{ id: string }>()
        : [];
      const tokenHolderIds = holders.map((h) => h.id);

      this.eventEmitter.emit("distribution.claim_available", {
        vaultId: vault.id,
        vaultName: vault.name,
        tokenHolderIds,
      });
      this.eventEmitter.emit("vault.success", {
        vaultId: vault.id,
        vaultName: vault.name,
        tokenHoldersIds: tokenHolderIds,
        tokenPercentage: vault.tokens_for_acquires,
        tokenTicker: vault.vault_token_ticker,
      });
    } catch (err) {
      this.logger.error(
        `Error emitting EVM vault locked events for vault ${vaultId}:`,
        err,
      );
    }
  }

  private async emitEvmContributionCompleteEvent(
    vaultId: string,
  ): Promise<void> {
    try {
      const assets = await this.assetsRepository.find({
        where: { vault: { id: vaultId }, deleted: false },
        relations: ["added_by"],
      });
      const vault = await this.vaultRepository.findOne({
        where: { id: vaultId },
        select: ["id", "name"],
      });
      if (!vault) return;
      this.eventEmitter.emit("vault.contribution_complete", {
        vaultId: vault.id,
        vaultName: vault.name,
        contributorIds: [
          ...new Set(assets.map((asset) => asset.added_by?.id).filter(Boolean)),
        ],
      });
    } catch (err) {
      this.logger.error(
        `Error emitting EVM contribution complete event for vault ${vaultId}:`,
        err,
      );
    }
  }

  private async emitEvmVaultFailedEvents(vaultId: string): Promise<void> {
    try {
      const vault = await this.vaultRepository.findOne({
        where: { id: vaultId },
        relations: ["owner", "assets", "assets.added_by"],
      });
      if (!vault) return;

      const contributorIds = [
        ...new Set(
          vault.assets
            .map((asset) => asset.added_by?.id)
            .filter((id): id is string => Boolean(id)),
        ),
      ];

      this.eventEmitter.emit("vault.failed", {
        vaultId: vault.id,
        vaultName: vault.name,
        contributorIds,
      });
      this.eventEmitter.emit("vault.failed.email", { vault });
    } catch (err) {
      this.logger.error(
        `Error emitting EVM vault.failed events for vault ${vaultId}:`,
        err,
      );
    }
  }

  /**
   * Feature flag for the automated EVM close-cycle pipeline. Defaults to
   * FALSE so the cron does nothing until pricing, reconciliation, and
   * webhook handlers are all wired up.
   */
  /**
   * Seeds the VT/WETH pool for every confirmed raise with a pending LP carveout
   * (technical cycle → provideLiquidity → close). Runs before index buys so the
   * LP native is spent on the pool, not on the basket. Retries failed attempts
   * on later ticks; see EvmLiquidityService.
   */
  private async handleEvmLiquidity(): Promise<void> {
    if (!this.isEvmCycleAutomationEnabled()) return;
    try {
      // V13 FromSale: sell the LP slice of each token first; the pool is seeded once all are sold.
      await this.evmV13LpSaleService.runPendingSales();
    } catch (err) {
      this.logger.error(
        `EVM V13 LP sale sweep failed: ${(err as Error).message}`,
      );
    }
    try {
      await this.evmLiquidityService.processPending();
    } catch (err) {
      this.logger.error(`EVM LP sweep failed: ${(err as Error).message}`);
    }
  }

  /**
   * Index-weighted vaults raise native and then buy their basket. Runs after
   * `closeCycle` confirms, for the initial cycle and every acquire-expansion
   * cycle alike; the rebalance is keyed per cycle, so a vault is invested once
   * per cycle no matter how often this ticks.
   */
  private async handleEvmIndexInitialBuys(): Promise<void> {
    if (!this.isEvmCycleAutomationEnabled()) return;
    try {
      await this.indexVaultService.runPendingInitialBuys();
    } catch (err) {
      this.logger.error(
        `EVM index initial-buy sweep failed: ${(err as Error).message}`,
      );
    }
  }

  /** Index vaults with auto-rebalance on: trade back to target weights once per cadence. */
  private async handleEvmIndexScheduledRebalances(): Promise<void> {
    if (!this.isEvmCycleAutomationEnabled()) return;
    try {
      await this.indexVaultService.runScheduledRebalances();
    } catch (err) {
      this.logger.error(
        `EVM index auto-rebalance sweep failed: ${(err as Error).message}`,
      );
    }
  }

  private isEvmCycleAutomationEnabled(): boolean {
    const raw = process.env.EVM_CYCLE_AUTOMATION_ENABLED;
    return raw === undefined || raw === "" || raw === "true" || raw === "1";
  }

  /**
   * EVM: fan out claim batches for vaults whose snapshots are confirmed
   * and still have unclaimed allocation rows. Delegates all the heavy
   * lifting (candidate selection, RPC guards, batch broadcast, event
   * reconciliation) to EvmAirdropOrchestrator. Gated by the same feature
   * flag as closeCycle automation.
   */
  private async handleEvmAirdropClaims(): Promise<void> {
    if (!this.isEvmCycleAutomationEnabled()) return;
    try {
      const stats = await this.evmAirdropOrchestrator.pushAllVaults();
      if (stats.batchesBroadcast > 0 || stats.alreadyClaimedSkipped > 0) {
        this.logger.log(
          `EVM airdrop sweep: batches=${stats.batchesBroadcast} claims=${stats.claimsBroadcast} alreadyOnChain=${stats.alreadyClaimedSkipped}`,
        );
      }
    } catch (err) {
      this.logger.error(`EVM airdrop sweep failed: ${(err as Error).message}`);
    }
  }

  /**
   * EVM: detect vaults whose acquire window has ended without meeting the
   * on-chain minAcquireThreshold and broadcast `cancelCurrentCycle()`.
   * Feeds the refund pipeline below.
   */
  private async handleEvmFailedVaultDetection(): Promise<void> {
    if (!this.isEvmCycleAutomationEnabled()) return;
    try {
      const stats =
        await this.evmRefundOrchestrator.detectAndCancelFailedVaults();
      if (stats.cancellationsInitiated > 0 || stats.cancellationsFailed > 0) {
        this.logger.log(
          `EVM failed-vault sweep: checked=${stats.vaultsChecked} cancelled=${stats.cancellationsInitiated} failed=${stats.cancellationsFailed}`,
        );
      }
    } catch (err) {
      this.logger.error(
        `EVM failed-vault detection failed: ${(err as Error).message}`,
      );
    }
  }

  /**
   * EVM: fan out refund batches for vaults whose cycle is Cancelled on-chain
   * and still have active EvmContribution rows. Delegates candidate
   * selection, RPC guards, batch broadcast, and event reconciliation to
   * EvmRefundOrchestrator.
   */
  private async handleEvmRefundBatches(): Promise<void> {
    if (!this.isEvmCycleAutomationEnabled()) return;
    try {
      const stats = await this.evmRefundOrchestrator.pushAllVaults();
      if (stats.batchesBroadcast > 0 || stats.alreadyRefundedSkipped > 0) {
        this.logger.log(
          `EVM refund sweep: batches=${stats.batchesBroadcast} refunds=${stats.refundsBroadcast} alreadyOnChain=${stats.alreadyRefundedSkipped}`,
        );
      }
    } catch (err) {
      this.logger.error(`EVM refund sweep failed: ${(err as Error).message}`);
    }
  }

  /**
   * EVM: mark `vault_status = failed` for vaults whose on-chain cycle has
   * been cancelled AND whose active contributions (if any) have all been
   * refunded. Mirrors Cardano's "no contributions → failed" behaviour.
   */
  private async handleEvmFinalizeCancelledVaults(): Promise<void> {
    if (!this.isEvmCycleAutomationEnabled()) return;
    try {
      const stats = await this.evmRefundOrchestrator.finalizeCancelledVaults();
      if (stats.finalized > 0) {
        this.logger.log(
          `EVM finalize failed sweep: ${stats.finalized} vault(s) marked failed`,
        );
      }
    } catch (err) {
      this.logger.error(
        `EVM finalize failed sweep failed: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Sweep accrued native fees for all EVM vaults that have a non-zero balance.
   * Runs every minute but `EvmFeeWithdrawService.withdrawNativeFees` no-ops when balance is 0.
   */
  private async handleEvmFeeWithdraw(): Promise<void> {
    if (!this.isEvmCycleAutomationEnabled()) return;
    try {
      // Only V4 vaults have accruedFeeNative(). evm_vault_id is set exclusively
      // during the V4 createVault flow so it reliably gates pre-V4 contracts.
      const vaults = await this.vaultRepository.find({
        where: { chain_type: ChainType.robinhood },
        select: ["id", "contract_address", "vault_status", "evm_vault_id"],
      });
      for (const vault of vaults) {
        if (!vault.contract_address || !vault.evm_vault_id) continue;
        try {
          await this.evmFeeWithdrawService.withdrawNativeFees(vault.id);
        } catch (err) {
          this.logger.error(
            `EVM fee withdraw failed for vault ${vault.id}: ${(err as Error).message}`,
          );
        }
      }
    } catch (err) {
      this.logger.error(
        `EVM fee withdraw sweep failed: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Drives a terminating EVM vault through the rest of its life:
   *
   *   1. every holder has redeemed  → `finalizeTermination()` (status flip only;
   *      redemption stays open regardless, so this strands nobody)
   *   2. the claim window has closed → `sweepTerminationRemainder(asset)` per
   *      committed and waived asset
   *
   * The two are independent. Finalizing is cosmetic and can happen at any
   * point; sweeping is gated on-chain at `terminationDeadline` and there is no
   * early-sweep path, so this never has to guess.
   */
  private async handleEvmFinalizeTerminating(): Promise<void> {
    if (!this.isEvmCycleAutomationEnabled()) return;
    try {
      const terminatingVaults = await this.vaultRepository.find({
        where: {
          chain_type: ChainType.robinhood,
          vault_status: VaultStatus.terminating,
        },
        select: ["id", "contract_address", "termination_metadata"],
      });

      for (const vault of terminatingVaults) {
        if (!vault.contract_address) continue;
        const vaultAddress = vault.contract_address as `0x${string}`;
        try {
          const [onchainStatus, outstanding] = (await Promise.all([
            this.evmContractReader.publicClient.readContract({
              address: vaultAddress,
              abi: VAULT_ABI,
              functionName: "status",
            }),
            this.evmContractReader.publicClient.readContract({
              address: vaultAddress,
              abi: VAULT_ABI,
              functionName: "terminationOutstanding",
            }),
          ])) as [number, bigint];

          if (onchainStatus === 6 /* Terminated */) {
            // Already finalized on-chain but the DB never caught up (crash
            // between the on-chain confirm and the DB commit). Reconcile
            // directly — re-sending finalizeTermination would just revert.
            await this.evmTerminationService.reconcileFinalized(vault.id);
            await this.handleEvmTerminationSweep(vault.id, vaultAddress);
            continue;
          }

          // VT stuck on a v4 PoolManager (forfeited at LP seeding) or 0xdead can never be
          // redeemed, so it must not hold the vault open. Finalizing is a status flip only:
          // redemption stays open until the deadline either way.
          let redeemable = outstanding;
          if (outstanding > 0n) {
            const vt = (await this.evmContractReader.publicClient.readContract({
              address: vaultAddress,
              abi: VAULT_ABI,
              functionName: "vaultToken",
            })) as `0x${string}`;
            const stuck = await this.evmLpExitService.unredeemableVt(
              vaultAddress,
              vt,
            );
            redeemable = outstanding > stuck ? outstanding - stuck : 0n;
          }

          if (redeemable === 0n) {
            await this.evmTerminationService.finalizeTermination(vault.id);
            this.logger.log(
              `EVM finalizeTermination submitted for vault ${vault.id}` +
                (outstanding > 0n
                  ? ` (${outstanding} VT left is unredeemable: PoolManager/0xdead)`
                  : ""),
            );
          }

          await this.handleEvmTerminationSweep(vault.id, vaultAddress);
        } catch (err) {
          this.logger.error(
            `EVM terminating upkeep failed for vault ${vault.id}: ${(err as Error).message}`,
          );
        }
      }
    } catch (err) {
      this.logger.error(
        `EVM finalize terminating sweep failed: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Sweep every committed and waived asset once the claim window has closed.
   *
   * Idempotent by construction: the contract zeroes an asset's rate and reserve
   * on sweep, so a second call reverts with `AmountZero` and is skipped. Assets
   * already recorded as swept are not retried.
   */
  private async handleEvmTerminationSweep(
    vaultId: string,
    vaultAddress: `0x${string}`,
  ): Promise<void> {
    const deadline = (await this.evmContractReader.publicClient.readContract({
      address: vaultAddress,
      abi: VAULT_ABI,
      functionName: "terminationDeadline",
    })) as bigint;

    if (deadline === 0n) return; // rates never committed
    const now = BigInt(Math.floor(Date.now() / 1000));
    if (now < deadline) return; // holders can still redeem

    const committed = (await this.evmContractReader.publicClient.readContract({
      address: vaultAddress,
      abi: VAULT_ABI,
      functionName: "terminationAssets",
    })) as `0x${string}`[];
    const waived = (await this.evmContractReader.publicClient.readContract({
      address: vaultAddress,
      abi: VAULT_ABI,
      functionName: "waivedAssets",
    })) as `0x${string}`[];

    const vault = await this.vaultRepository.findOne({
      where: { id: vaultId },
    });
    const meta = vault?.termination_metadata?.evm;
    const alreadySwept = new Set(
      (meta?.sweptAssets ?? []).map((a) => a.toLowerCase()),
    );
    const swept: string[] = [...(meta?.sweptAssets ?? [])];

    for (const asset of [...committed, ...waived]) {
      if (alreadySwept.has(asset.toLowerCase())) continue;
      try {
        await this.evmTerminationService.sweepTerminationRemainder(
          vaultId,
          asset,
        );
        swept.push(asset);
        this.logger.log(
          `EVM sweepTerminationRemainder ok vault=${vaultId} asset=${asset}`,
        );
      } catch (err) {
        // Nothing left for this asset is the common, expected case.
        this.logger.debug?.(
          `EVM sweep skipped vault=${vaultId} asset=${asset}: ${(err as Error).message.slice(0, 200)}`,
        );
      }
    }

    if (vault && meta && swept.length !== (meta.sweptAssets ?? []).length) {
      await this.vaultRepository.update(
        { id: vaultId },
        {
          termination_metadata: {
            ...vault.termination_metadata!,
            evm: { ...meta, phase: "claim_window_closed", sweptAssets: swept },
          },
        },
      );
    }
  }
}
