import { Buffer } from 'buffer';

import { BlockFrostAPI } from '@blockfrost/blockfrost-js';
import { Address, FixedTransaction, PrivateKey } from '@emurgo/cardano-serialization-lib-nodejs';
import { BadRequestException, ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import Redis from 'ioredis';
import NodeCache from 'node-cache';
import { In, Repository } from 'typeorm';

import { TransactionsService } from '../../processing-tx/offchain-tx/transactions.service';
import { BlockchainService } from '../../processing-tx/onchain/blockchain.service';
import { SubmitTransactionDto } from '../../processing-tx/onchain/dto/transaction.dto';
import { getUtxosExtract } from '../../processing-tx/onchain/utils/lib';
import { VaultManagingService } from '../../processing-tx/onchain/vault-managing.service';
import { TreasuryWalletService } from '../../treasure/treasure-wallet.service';
import { TreasuryExtractionService } from '../../treasure/treasury-extraction.service';

import { createBlockfrostApi } from '@/common/cardano/blockfrost-api';
import { getBurnWallet } from '@/common/cardano/burn-wallet';
import { Asset } from '@/database/asset.entity';
import { Claim } from '@/database/claim.entity';
import { Snapshot } from '@/database/snapshot.entity';
import { User } from '@/database/user.entity';
import { Vault } from '@/database/vault.entity';
import { REDIS_CLIENT } from '@/modules/redis/redis.module';
import { VyfiService } from '@/modules/vyfi/vyfi.service';
import { AssetOriginType, AssetStatus, AssetType } from '@/types/asset.types';
import type { TerminationClaimMetadata } from '@/types/claim-metadata.types';
import { ClaimStatus, ClaimType } from '@/types/claim.types';
import { TransactionStatus, TransactionType } from '@/types/transaction.types';
import { ChainType, VaultStatus } from '@/types/vault.types';

/**
 * Termination flow status tracking
 */
export enum TerminationStatus {
  INITIATED = 'initiated', // Termination proposal passed
  NFT_BURNING = 'nft_burning', // Burning NFTs in progress
  NFT_BURNED = 'nft_burned', // All NFTs sent to burn wallet
  LP_REMOVAL_PENDING = 'lp_removal_pending', // LP tokens sent to VyFi
  LP_REMOVAL_AWAITING = 'lp_removal_awaiting', // Waiting for VyFi to return VT + ADA
  LP_RETURN_RECEIVED = 'lp_return_received', // VT + ADA received at admin wallet
  VT_BURNED = 'vt_burned', // Returned VT burned
  ADA_IN_TREASURY = 'ada_in_treasury', // ADA transferred to treasury
  CLAIMS_CREATED = 'claims_created', // Termination claims created for VT holders
  CLAIMS_PROCESSING = 'claims_processing', // Users are claiming VT -> ADA
  CLAIMS_COMPLETE = 'claims_complete', // All claims processed
  VAULT_BURNED = 'vault_burned', // Vault NFT burned, termination complete
  TREASURY_CLEANED = 'treasury_cleaned', // Treasury wallet swept and KMS keys deleted
}

export interface TerminationMetadata {
  status: TerminationStatus;
  proposalId: string;
  nftBurnTxHash?: string;
  ftExtractionTxHash?: string; // FTs extracted to treasury for distribution
  lpRemovalTxHash?: string;
  lpAmountRemoved?: string; // Actual LP tokens sent to VyFi (may be partial if not all LP in admin)
  lpTotalClaimed?: string; // Total LP tokens claimed by users (from LP claim metadata)
  lpRecoveryPercentage?: number; // Percentage of claimed LP that was recovered (lpAmountRemoved / lpTotalClaimed * 100)
  isPartialLpRecovery?: boolean; // True if not all claimed LP tokens were in admin wallet
  vyfiOrderAddress?: string; // VyFi order address to track returns from
  lpRemovalTimestamp?: string; // ISO timestamp when LP removal was submitted
  lpReturnTxHash?: string;
  actualVtReturn?: string; // Actual VT received from VyFi
  actualAdaReturn?: string; // Actual ADA received from VyFi (in lovelace)
  vtBurnTxHash?: string;
  adaTransferTxHash?: string;
  treasurySweepTxHash?: string;
  sweptLovelace?: string;
  totalAdaForDistribution?: string; // In lovelace
  ftsForDistribution?: Array<{ policyId: string; assetId: string; quantity: string; name?: string }>; // FTs to distribute to VT holders
  expectedVtReturn?: string; // Calculated based on pool reserves at removal time
  expectedAdaReturn?: string; // Calculated based on pool reserves at removal time
  claimsCreatedAt?: string;
  lastCheckedAt?: string;
  partialRecoveryWarning?: string; // Warning message if LP recovery was partial
  error?: string;
}

@Injectable()
export class TerminationService {
  private readonly logger = new Logger(TerminationService.name);
  private readonly isMainnet: boolean;
  private readonly blockfrost: BlockFrostAPI;
  private readonly adminAddress: string;
  private readonly adminSKey: string;
  private readonly adminHash: string;

  // Minimum ADA for distribution (2 ADA per user minimum to cover tx costs)
  private readonly MIN_ADA_PER_CLAIM = 2_000_000;
  // Minimum total ADA to justify treasury distribution (10 ADA)
  private readonly MIN_TOTAL_ADA_FOR_DISTRIBUTION = 10_000_000;
  // Minimum ADA to justify sweeping treasury wallet (5 ADA - below this, tx fees consume too much)
  private readonly MIN_ADA_FOR_SWEEP = 5_000_000;
  private readonly DUST_THRESHOLD = 100;

  // Cache to prevent duplicate claim creation within a short time window
  private readonly claimCreationCache: NodeCache;
  // Cache treasury balance checks to reduce blockchain calls
  private readonly treasuryBalanceCache: NodeCache;

  constructor(
    @InjectRepository(Vault)
    private readonly vaultRepository: Repository<Vault>,
    @InjectRepository(Claim)
    private readonly claimRepository: Repository<Claim>,
    @InjectRepository(Asset)
    private readonly assetRepository: Repository<Asset>,
    @InjectRepository(Snapshot)
    private readonly snapshotRepository: Repository<Snapshot>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly configService: ConfigService,
    private readonly blockchainService: BlockchainService,
    private readonly eventEmitter: EventEmitter2,
    private readonly vyfiService: VyfiService,
    private readonly treasuryWalletService: TreasuryWalletService,
    private readonly vaultManagingService: VaultManagingService,
    private readonly treasuryExtractionService: TreasuryExtractionService,
    private readonly transactionsService: TransactionsService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis
  ) {
    this.isMainnet = this.configService.get<string>('CARDANO_NETWORK') === 'mainnet';
    this.adminAddress = this.configService.get<string>('ADMIN_ADDRESS');
    this.adminSKey = this.configService.get<string>('ADMIN_S_KEY');
    this.adminHash = this.configService.get<string>('ADMIN_KEY_HASH');

    this.blockfrost = createBlockfrostApi(this.configService);

    // Cache claim creation attempts for 5 minutes to prevent duplicates
    this.claimCreationCache = new NodeCache({
      stdTTL: 300, // 5 minutes
      checkperiod: 60,
      useClones: false,
    });

    // Cache treasury balance for 2 minutes
    this.treasuryBalanceCache = new NodeCache({
      stdTTL: 120, // 2 minutes
      checkperiod: 60,
      useClones: false,
    });
  }

  /**
   * Get burn wallet address based on network
   */
  private get burnWallet(): string {
    return getBurnWallet(this.isMainnet);
  }

  /**
   * Acquire a distributed lock using Redis
   * Uses Redis SET NX EX for atomic lock acquisition with TTL
   */
  private async acquireLock(lockKey: string, ttlSeconds: number): Promise<boolean> {
    try {
      // SET NX EX: Set if Not eXists with EXpiration
      // Returns 'OK' if lock acquired, null if already exists
      const result = await this.redis.set(lockKey, '1', 'EX', ttlSeconds, 'NX');
      return result === 'OK';
    } catch (error: any) {
      this.logger.error(`Failed to acquire lock ${lockKey}: ${error.message}`);
      return false;
    }
  }

  /**
   * Release a distributed lock
   */
  private async releaseLock(lockKey: string): Promise<void> {
    try {
      await this.redis.del(lockKey);
    } catch (error: any) {
      this.logger.warn(`Failed to release lock ${lockKey}: ${error.message}`);
    }
  }

  /**
   * Monitor termination progress every 10 minutes
   * Checks for pending LP returns and advances termination state
   * Uses distributed locking to prevent multiple instances from processing simultaneously
   */
  @Cron(CronExpression.EVERY_10_MINUTES)
  async monitorTerminations(): Promise<void> {
    const lockKey = 'termination:monitor:lock';
    const acquired = await this.acquireLock(lockKey, 540); // 9 min TTL (in seconds)

    if (!acquired) {
      this.logger.debug('Another instance is processing terminations, skipping');
      return;
    }

    try {
      // Find vaults in terminating status
      const terminatingVaults = await this.vaultRepository.find({
        where: { vault_status: VaultStatus.terminating },
        relations: ['treasury_wallet'],
      });

      if (terminatingVaults.length === 0) {
        return;
      }

      for (const vault of terminatingVaults) {
        // EVM vaults keep their own state under termination_metadata.evm and are driven by the EVM termination flow.
        if (vault.chain_type === ChainType.robinhood) continue;
        try {
          await this.processTerminationStep(vault);
        } catch (error: any) {
          this.logger.error(`Error processing termination for vault ${vault.id}: ${error.message}`, error.stack);
        }
      }
    } catch (error: any) {
      this.logger.error(`Error in termination monitor: ${error.message}`, error.stack);
    } finally {
      await this.releaseLock(lockKey);
    }
  }

  /**
   * Initialize termination for a vault (called when TERMINATION proposal passes)
   */
  async initiateTermination(vaultId: string, proposalId: string): Promise<void> {
    this.logger.log(`Initiating termination for vault ${vaultId} from proposal ${proposalId}`);

    const vault = await this.vaultRepository.findOne({
      where: { id: vaultId },
      relations: ['treasury_wallet'],
    });

    if (!vault) {
      throw new NotFoundException(`Vault ${vaultId} not found`);
    }

    // Initialize termination metadata
    const terminationMetadata: TerminationMetadata = {
      status: TerminationStatus.INITIATED,
      proposalId,
    };

    // Update vault status to terminating
    await this.vaultRepository.update(
      { id: vaultId },
      {
        vault_status: VaultStatus.terminating,
        termination_metadata: terminationMetadata,
      }
    );

    // Refresh vault object with updated termination_metadata
    vault.vault_status = VaultStatus.terminating;
    vault.termination_metadata = terminationMetadata;

    this.eventEmitter.emit('vault.termination_started', {
      vaultId,
      proposalId,
    });

    // Start the termination process
    await this.processTerminationStep(vault);
  }

  /**
   * Process the next step in the termination flow based on current status
   */
  private async processTerminationStep(vault: Vault): Promise<void> {
    const termination = vault.termination_metadata as TerminationMetadata | undefined;

    if (!termination) {
      this.logger.warn(`Vault ${vault.id} has no termination metadata`);
      return;
    }

    switch (termination.status) {
      case TerminationStatus.INITIATED:
        await this.stepBurnNFTs(vault);
        break;

      case TerminationStatus.NFT_BURNED:
        await this.stepRemoveLiquidity(vault);
        break;

      case TerminationStatus.LP_REMOVAL_AWAITING:
        await this.stepCheckLPReturn(vault);
        break;

      case TerminationStatus.LP_RETURN_RECEIVED:
        await this.stepBurnReturnedVT(vault);
        break;

      case TerminationStatus.VT_BURNED:
        await this.stepTransferAdaToTreasury(vault);
        break;

      case TerminationStatus.ADA_IN_TREASURY:
        await this.stepCreateClaims(vault);
        break;

      case TerminationStatus.CLAIMS_CREATED:
      case TerminationStatus.CLAIMS_PROCESSING:
        await this.stepCheckClaimsComplete(vault);
        break;

      case TerminationStatus.CLAIMS_COMPLETE:
        await this.stepBurnVault(vault);
        break;

      case TerminationStatus.VAULT_BURNED:
        await this.stepCleanupTreasuryWallet(vault);
        break;

      case TerminationStatus.TREASURY_CLEANED:
        this.logger.log(`Vault ${vault.id} termination complete`);
        break;

      default:
        this.logger.warn(`Unknown termination status: ${termination.status}`);
    }
  }

  /**
   * Step 1: Process locked assets in the vault (except fee assets)
   * - NFTs: Extract to burn wallet (destroyed)
   * - FTs: Extract to treasury wallet for distribution to VT holders
   */
  private async stepBurnNFTs(vault: Vault): Promise<void> {
    this.logger.log(`[Step 1] Processing locked assets for vault ${vault.id}`);

    // Get all locked assets except fee assets
    const assetsToProcess = await this.assetRepository.find({
      where: {
        vault: { id: vault.id },
        status: AssetStatus.LOCKED,
      },
    });

    // Filter out fee assets
    const nonFeeAssets = assetsToProcess.filter(asset => asset.origin_type !== AssetOriginType.FEE);

    // Separate NFTs (to burn) from FTs (to distribute)
    const nftsToburn = nonFeeAssets.filter(asset => asset.type === AssetType.NFT);
    const ftsToDistribute = nonFeeAssets.filter(asset => asset.type === AssetType.FT);

    if (nonFeeAssets.length === 0) {
      this.logger.log(`No assets to process for vault ${vault.id}, skipping to LP removal`);
      await this.updateTerminationStatus(vault.id, TerminationStatus.NFT_BURNED);
      return;
    }

    this.logger.log(
      `Found ${nftsToburn.length} NFTs to burn and ${ftsToDistribute.length} FTs to distribute ` +
        `(excluding ${assetsToProcess.length - nonFeeAssets.length} fee assets)`
    );

    // Get treasury wallet for FT extraction
    const treasuryWallet = await this.treasuryWalletService.getTreasuryWallet(vault.id);
    const ftDestination = treasuryWallet?.address || this.adminAddress;

    let nftBurnTxHash: string | undefined;
    let ftExtractionTxHash: string | undefined;

    try {
      // Step 1a: Extract NFTs to burn wallet
      if (nftsToburn.length > 0) {
        const burnResult = await this.treasuryExtractionService.extractAssetsFromVault({
          vaultId: vault.id,
          assetIds: nftsToburn.map(a => a.id),
          treasuryAddress: this.burnWallet,
          skipOnchain: true,
          isBurn: true,
        });
        nftBurnTxHash = burnResult.txHash;

        // Update NFTs status to BURNED
        await this.assetRepository.update({ id: In(nftsToburn.map(a => a.id)) }, { status: AssetStatus.BURNED });
      }

      // Step 1b: Extract FTs to treasury for distribution
      if (ftsToDistribute.length > 0) {
        this.logger.log(
          `Extracting ${ftsToDistribute.length} FTs to treasury (${ftDestination}) for VT holder distribution`
        );
        const ftResult = await this.treasuryExtractionService.extractAssetsFromVault({
          vaultId: vault.id,
          assetIds: ftsToDistribute.map(a => a.id),
          treasuryAddress: ftDestination,
          skipOnchain: true,
          isBurn: false,
        });
        ftExtractionTxHash = ftResult.txHash;
        this.logger.log(`FTs extracted to treasury: ${ftExtractionTxHash}`);

        // Update FTs status to EXTRACTED (will be distributed later)
        await this.assetRepository.update(
          { id: In(ftsToDistribute.map(a => a.id)) },
          { status: AssetStatus.EXTRACTED }
        );
      }

      // Store FT distribution info in metadata
      const ftsForDistribution = ftsToDistribute.map(ft => ({
        policyId: ft.policy_id,
        assetId: ft.asset_id,
        quantity: ft.quantity?.toString() || '1',
        name: ft.name,
      }));

      await this.updateTerminationStatus(vault.id, TerminationStatus.NFT_BURNED, {
        nftBurnTxHash,
        ftExtractionTxHash,
        ftsForDistribution: ftsForDistribution.length > 0 ? ftsForDistribution : undefined,
      });

      this.eventEmitter.emit('vault.assets_processed', {
        vaultId: vault.id,
        nftBurnTxHash,
        ftExtractionTxHash,
        nftsBurned: nftsToburn.length,
        ftsExtracted: ftsToDistribute.length,
      });
    } catch (error: any) {
      // If extraction fails (e.g., non-mainnet, no assets in UTXOs), log and continue
      if (error.message?.includes('non-mainnet') || error.message?.includes('only available on mainnet')) {
        this.logger.warn(`[TESTNET] Skipping on-chain asset extraction for vault ${vault.id}`);

        // Mark assets appropriately in database only
        if (nftsToburn.length > 0) {
          await this.assetRepository.update({ id: In(nftsToburn.map(a => a.id)) }, { status: AssetStatus.BURNED });
        }
        if (ftsToDistribute.length > 0) {
          await this.assetRepository.update(
            { id: In(ftsToDistribute.map(a => a.id)) },
            { status: AssetStatus.EXTRACTED }
          );
        }

        // Store FT distribution info even on testnet
        const ftsForDistribution = ftsToDistribute.map(ft => ({
          policyId: ft.policy_id,
          assetId: ft.asset_id,
          quantity: ft.quantity?.toString() || '1',
          name: ft.name,
        }));

        await this.updateTerminationStatus(vault.id, TerminationStatus.NFT_BURNED, {
          ftsForDistribution: ftsForDistribution.length > 0 ? ftsForDistribution : undefined,
        });
        return;
      }

      this.logger.error(`Failed to process assets for vault ${vault.id}: ${error.message}`, error.stack);
      await this.updateTerminationMetadata(vault.id, {
        error: `Asset processing failed: ${error.message}`,
      });
      throw error;
    }
  }

  /**
   * Step 2: Remove liquidity from VyFi pool
   * Sends LP tokens to VyFi order address with remove liquidity datum
   */
  private async stepRemoveLiquidity(vault: Vault): Promise<void> {
    this.logger.log(`[Step 2] Removing liquidity for vault ${vault.id}`);

    // Check if vault has LP tokens
    const lpClaim = await this.claimRepository.findOne({
      where: {
        vault: { id: vault.id },
        type: ClaimType.LP,
        status: ClaimStatus.CLAIMED,
      },
    });

    if (!lpClaim) {
      this.logger.log(`No LP tokens found for vault ${vault.id}, skipping to claims creation`);
      await this.updateTerminationStatus(vault.id, TerminationStatus.ADA_IN_TREASURY);
      return;
    }

    // Get total LP claimed from claim metadata
    const lpClaimMetadata = lpClaim.metadata as any;
    const totalLpClaimed = lpClaimMetadata?.lpAmount ? BigInt(lpClaimMetadata.lpAmount) : BigInt(0);

    try {
      // Use VyfiService to remove liquidity (removes only what's in admin wallet)
      const result = await this.vyfiService.removeLiquidityForVault(vault.id);

      const lpRemoved = BigInt(result.lpAmount);

      // Check if this is a partial LP recovery
      const isPartial = totalLpClaimed > BigInt(0) && lpRemoved < totalLpClaimed;
      const recoveryPercentage =
        totalLpClaimed > BigInt(0) ? Number((lpRemoved * BigInt(10000)) / totalLpClaimed) / 100 : 100;

      // Log LP recovery status
      if (isPartial) {
        this.logger.warn(
          `⚠️  PARTIAL LP RECOVERY for vault ${vault.id}:\n` +
            `   Total LP claimed: ${totalLpClaimed}\n` +
            `   LP in admin wallet: ${lpRemoved}\n` +
            `   Recovery rate: ${recoveryPercentage.toFixed(2)}%\n` +
            `   Missing LP: ${totalLpClaimed - lpRemoved} (${(100 - recoveryPercentage).toFixed(2)}%)\n` +
            `   ⚠️  VT holders will receive reduced distribution based on recovered LP only`
        );
      } else {
        this.logger.log(
          `✓ Full LP recovery for vault ${vault.id}: ${lpRemoved} LP tokens (${recoveryPercentage.toFixed(2)}%)`
        );
      }

      this.logger.log(`LP removal transaction submitted: ${result.txHash}`);
      this.logger.log(`Tracking returns from VyFi order address: ${result.poolInfo.orderAddress}`);

      // Calculate expected returns based on pool reserves
      // Note: These are estimates based on current pool state, actual returns may differ due to:
      // - Pool state changes between submission and execution
      // - VyFi fees
      // - Slippage
      const poolReserveA = result.poolInfo?.reserveA ? BigInt(result.poolInfo.reserveA) : BigInt(0);
      const poolReserveB = result.poolInfo?.reserveB ? BigInt(result.poolInfo.reserveB) : BigInt(0);
      const lpTotalSupply = result.poolInfo?.lpQuantity ? BigInt(result.poolInfo.lpQuantity) : BigInt(0);

      let expectedVt = '0';
      let expectedAda = '0';

      if (lpTotalSupply > 0) {
        // Proportional calculation: (lpRemoved / lpTotalSupply) * reserves
        expectedVt = ((lpRemoved * poolReserveA) / lpTotalSupply).toString();
        expectedAda = ((lpRemoved * poolReserveB) / lpTotalSupply).toString();
      }

      this.logger.log(`Expected returns: ~${expectedVt} VT, ~${expectedAda} lovelace`);

      // Build partial recovery warning if applicable
      const partialWarning = isPartial
        ? `Only ${recoveryPercentage.toFixed(2)}% of LP tokens were recovered. ` +
          `${totalLpClaimed - lpRemoved} LP tokens (${(100 - recoveryPercentage).toFixed(2)}%) remain with users/other addresses and their value is not included in this distribution.`
        : undefined;

      // Update status to awaiting return with tracking metadata
      await this.updateTerminationStatus(vault.id, TerminationStatus.LP_REMOVAL_AWAITING, {
        lpRemovalTxHash: result.txHash,
        lpAmountRemoved: result.lpAmount,
        lpTotalClaimed: totalLpClaimed.toString(),
        lpRecoveryPercentage: recoveryPercentage,
        isPartialLpRecovery: isPartial,
        partialRecoveryWarning: partialWarning,
        vyfiOrderAddress: result.poolInfo.orderAddress,
        lpRemovalTimestamp: new Date().toISOString(),
        expectedVtReturn: expectedVt,
        expectedAdaReturn: expectedAda,
      });
    } catch (error: any) {
      this.logger.error(`Failed to remove liquidity for vault ${vault.id}: ${error.message}`, error.stack);

      // If pool not found, skip to claims creation (vault might not have LP)
      if (error.message.includes('Pool not found') || error.message.includes('No LP tokens')) {
        this.logger.log(`Skipping LP removal for vault ${vault.id}, proceeding to claims creation`);
        await this.updateTerminationStatus(vault.id, TerminationStatus.ADA_IN_TREASURY);
        return;
      }

      // Store error and re-throw
      await this.updateTerminationMetadata(vault.id, {
        error: `LP removal failed: ${error.message}`,
      });
      throw error;
    }
  }

  /**
   * Step 3: Check if VyFi has returned VT + ADA to admin wallet
   *
   * Tracks the specific transaction from VyFi order address returning assets.
   * This ensures we capture the exact amounts returned by VyFi, not random VT transfers.
   *
   * Validations performed:
   * - Transaction must have input from VyFi order address
   * - Transaction must be after LP removal timestamp
   * - Aggregates all VT and ADA amounts across all outputs to admin
   * - Validates minimum amounts (prevents dust attacks)
   * - Tracks slippage vs expected returns (warns if >5%)
   * - Logs effective LP value (VT/LP and ADA/LP ratios)
   * - Progressive timeout warnings (2h, 3h, 6h)
   */
  private async stepCheckLPReturn(vault: Vault): Promise<void> {
    this.logger.debug(`[Step 3] Checking LP return for vault ${vault.id}`);

    const terminationMeta = vault.termination_metadata as TerminationMetadata;

    // Update last checked timestamp
    await this.updateTerminationMetadata(vault.id, {
      lastCheckedAt: new Date().toISOString(),
    });

    // Verify we have the required metadata to track returns
    if (!terminationMeta.vyfiOrderAddress) {
      this.logger.error(`Missing VyFi order address for vault ${vault.id}, cannot track LP return`);
      return;
    }

    const vtUnit = `${vault.script_hash}${vault.asset_vault_name}`;
    const vyfiOrderAddress = terminationMeta.vyfiOrderAddress;
    const lpRemovalTime = terminationMeta.lpRemovalTimestamp
      ? new Date(terminationMeta.lpRemovalTimestamp).getTime()
      : Date.now() - 24 * 60 * 60 * 1000; // Default to 24h ago if not set

    try {
      // Get recent transactions to admin address
      // We'll check the last 100 transactions (should be more than enough)
      const adminTxs = await this.blockfrost.addressesTransactions(this.adminAddress, {
        order: 'desc',
        count: 100,
      });

      // Find transaction where VyFi returned assets
      for (const txInfo of adminTxs) {
        const txHash = txInfo.tx_hash;
        const txTime = txInfo.block_time * 1000; // Convert to milliseconds

        // Skip if this transaction is older than our LP removal
        if (txTime < lpRemovalTime) {
          continue;
        }

        // Get transaction UTXOs to check inputs/outputs
        const txUtxos = await this.blockfrost.txsUtxos(txHash);

        // Check if any input comes from VyFi order address
        const hasVyfiInput = txUtxos.inputs.some(input => input.address === vyfiOrderAddress);

        if (!hasVyfiInput) {
          continue;
        }

        this.logger.log(`Found potential VyFi return transaction: ${txHash}`);

        // Find all outputs to admin address and aggregate VT + ADA amounts
        const adminOutputs = txUtxos.outputs.filter(output => output.address === this.adminAddress);

        let totalVtReturned = BigInt(0);
        let totalAdaReturned = BigInt(0);
        let foundVtReturn = false;

        // Aggregate all VT and ADA from admin outputs
        for (const output of adminOutputs) {
          const vtAmount = output.amount.find(a => a.unit === vtUnit);
          const adaAmount = output.amount.find(a => a.unit === 'lovelace');

          if (vtAmount && BigInt(vtAmount.quantity) > 0) {
            totalVtReturned += BigInt(vtAmount.quantity);
            foundVtReturn = true;
          }

          if (adaAmount) {
            totalAdaReturned += BigInt(adaAmount.quantity);
          }
        }

        if (!foundVtReturn) {
          continue; // This VyFi transaction doesn't contain VT returns
        }

        // Validate that we got reasonable amounts back
        const MIN_VT_RETURN = BigInt(1000000); // At least 1 VT (assuming 6 decimals)
        const MIN_ADA_RETURN = BigInt(1000000); // At least 1 ADA

        if (totalVtReturned < MIN_VT_RETURN) {
          this.logger.warn(
            `VT return amount too low for vault ${vault.id}: ${totalVtReturned} (expected at least ${MIN_VT_RETURN}). Skipping this transaction.`
          );
          continue;
        }

        if (totalAdaReturned < MIN_ADA_RETURN) {
          this.logger.warn(
            `ADA return amount too low for vault ${vault.id}: ${totalAdaReturned} (expected at least ${MIN_ADA_RETURN}). Skipping this transaction.`
          );
          continue;
        }

        const actualVt = totalVtReturned.toString();
        const actualAda = totalAdaReturned.toString();

        this.logger.log(
          `✓ LP return received for vault ${vault.id}:\n` +
            `   VT returned: ${actualVt} (${(Number(totalVtReturned) / 1_000_000).toFixed(2)} VT)\n` +
            `   ADA returned: ${actualAda} (${(Number(totalAdaReturned) / 1_000_000).toFixed(2)} ADA)\n` +
            `   Transaction: ${txHash}`
        );

        // Compare with expected values and validate slippage
        if (terminationMeta.expectedVtReturn) {
          const expectedVt = BigInt(terminationMeta.expectedVtReturn);
          const actualVtBig = BigInt(actualVt);
          const diffPercent = Number(((actualVtBig - expectedVt) * BigInt(10000)) / expectedVt) / 100;

          this.logger.log(`   VT return variance: ${diffPercent > 0 ? '+' : ''}${diffPercent.toFixed(2)}%`);

          // Warn if we got significantly less than expected (more than 5% slippage)
          if (diffPercent < -5) {
            this.logger.warn(
              `⚠️  High VT slippage detected: ${Math.abs(diffPercent).toFixed(2)}% less than expected. ` +
                `Expected: ${expectedVt}, Actual: ${actualVtBig}`
            );
          }

          // Also warn if we got significantly MORE (could indicate pool manipulation)
          if (diffPercent > 5) {
            this.logger.warn(
              `⚠️  VT return higher than expected: ${diffPercent.toFixed(2)}% more. ` +
                `Expected: ${expectedVt}, Actual: ${actualVtBig}. Verify pool state.`
            );
          }
        }

        if (terminationMeta.expectedAdaReturn) {
          const expectedAda = BigInt(terminationMeta.expectedAdaReturn);
          const actualAdaBig = BigInt(actualAda);
          const diffPercent = Number(((actualAdaBig - expectedAda) * BigInt(10000)) / expectedAda) / 100;

          this.logger.log(`   ADA return variance: ${diffPercent > 0 ? '+' : ''}${diffPercent.toFixed(2)}%`);

          // Warn if we got significantly less than expected
          if (diffPercent < -5) {
            this.logger.warn(
              `⚠️  High ADA slippage detected: ${Math.abs(diffPercent).toFixed(2)}% less than expected. ` +
                `Expected: ${expectedAda}, Actual: ${actualAdaBig}`
            );
          }

          if (diffPercent > 5) {
            this.logger.warn(
              `⚠️  ADA return higher than expected: ${diffPercent.toFixed(2)}% more. ` +
                `Expected: ${expectedAda}, Actual: ${actualAdaBig}. Verify pool state.`
            );
          }
        }

        // Calculate effective LP value recovered
        const lpAmountRemoved = terminationMeta.lpAmountRemoved ? BigInt(terminationMeta.lpAmountRemoved) : BigInt(0);
        if (lpAmountRemoved > 0) {
          const vtPerLp = Number(totalVtReturned) / Number(lpAmountRemoved);
          const adaPerLp = Number(totalAdaReturned) / Number(lpAmountRemoved);
          this.logger.log(
            `   Effective LP value: ${vtPerLp.toFixed(2)} VT/LP, ${(adaPerLp / 1_000_000).toFixed(2)} ADA/LP`
          );
        }

        await this.updateTerminationStatus(vault.id, TerminationStatus.LP_RETURN_RECEIVED, {
          lpReturnTxHash: txHash,
          actualVtReturn: actualVt,
          actualAdaReturn: actualAda,
        });

        return; // Exit after finding the return
      }

      // No return found yet
      const minutesSinceRemoval = Math.floor((Date.now() - lpRemovalTime) / (60 * 1000));
      const hoursSinceRemoval = (minutesSinceRemoval / 60).toFixed(1);

      this.logger.debug(
        `LP return not yet received for vault ${vault.id} (${hoursSinceRemoval} hours since removal at ${new Date(lpRemovalTime).toISOString()})`
      );

      // Progressive warnings based on time elapsed
      if (minutesSinceRemoval > 360) {
        // 6+ hours
        this.logger.error(
          `⚠️  CRITICAL: LP return severely delayed for vault ${vault.id} (${hoursSinceRemoval} hours). ` +
            `LP removal tx: ${terminationMeta.lpRemovalTxHash}. ` +
            `VyFi order address: ${vyfiOrderAddress}. ` +
            `Manual investigation required.`
        );
      } else if (minutesSinceRemoval > 180) {
        // 3+ hours
        this.logger.warn(
          `⚠️  LP return significantly delayed for vault ${vault.id} (${hoursSinceRemoval} hours). ` +
            `Expected within 1-2 hours. Check VyFi order status.`
        );
      } else if (minutesSinceRemoval > 120) {
        // 2+ hours
        this.logger.warn(
          `⚠️  LP return taking longer than usual for vault ${vault.id} (${hoursSinceRemoval} hours). ` +
            `Will continue monitoring.`
        );
      }
    } catch (error: any) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      const errorStack = error instanceof Error ? error.stack : undefined;

      this.logger.error(
        `Error checking LP return for vault ${vault.id}: ${errorMessage}\n` +
          `   VyFi order address: ${terminationMeta.vyfiOrderAddress}\n` +
          `   LP removal tx: ${terminationMeta.lpRemovalTxHash}\n` +
          `   Time since removal: ${Math.floor((Date.now() - lpRemovalTime) / (60 * 1000))} minutes`,
        errorStack
      );

      // Don't throw - we'll retry on next cron run
      await this.updateTerminationMetadata(vault.id, {
        error: `LP return check failed: ${errorMessage}`,
      });
    }
  }

  /**
   * Step 4: Burn the returned VT tokens (send to burn wallet)
   * Uses the actual VT amount returned by VyFi (not estimated)
   */
  private async stepBurnReturnedVT(vault: Vault): Promise<void> {
    this.logger.log(`[Step 4] Burning returned VT for vault ${vault.id}`);

    const termination = vault.termination_metadata as TerminationMetadata;
    const vtUnit = `${vault.script_hash}${vault.asset_vault_name}`;

    // Use actual returned VT amount, fallback to expected if not available
    const vtAmountToBurn = BigInt(termination.actualVtReturn || termination.expectedVtReturn || '0');

    if (vtAmountToBurn === BigInt(0)) {
      this.logger.warn(`No VT amount to burn for vault ${vault.id}`);
      return;
    }

    // Get admin UTXOs containing VT
    const { utxos: adminUtxos, requiredInputs } = await getUtxosExtract(
      Address.from_bech32(this.adminAddress),
      this.blockfrost,
      {
        targetAssets: [{ token: vtUnit, amount: Number(vtAmountToBurn) }],
      }
    );

    if (adminUtxos.length === 0) {
      this.logger.warn(`No VT tokens found in admin wallet for vault ${vault.id}`);
      return;
    }

    // Build transaction to BURN VT using BurnLp redeemer (not send to burn wallet)
    const input = {
      changeAddress: this.adminAddress,
      utxos: adminUtxos,
      message: 'Burn returned VT tokens using BurnLp redeemer',
      scriptInteractions: [
        {
          purpose: 'mint',
          hash: vault.script_hash,
          redeemer: {
            type: 'json',
            value: 'BurnLp',
          },
        },
      ],
      mint: [
        {
          version: 'cip25',
          assetName: { name: vault.asset_vault_name, format: 'hex' as const },
          policyId: vault.script_hash,
          type: 'plutus',
          quantity: -Number(vtAmountToBurn), // Negative for burn
          metadata: {},
        },
      ],
      outputs: [],
      referenceInputs: [
        {
          txHash: vault.last_update_tx_hash,
          index: vault.last_update_tx_index || 0,
        },
      ],
      requiredSigners: [this.adminHash],
      requiredInputs,
      validityInterval: {
        start: true,
        end: true,
      },
      network: this.isMainnet ? 'mainnet' : 'preprod',
    };

    const buildResponse = await this.blockchainService.buildTransaction(input);
    const txToSubmit = FixedTransaction.from_bytes(Buffer.from(buildResponse.complete, 'hex'));
    txToSubmit.sign_and_add_vkey_signature(PrivateKey.from_bech32(this.adminSKey));

    const submitResponse = await this.blockchainService.submitTransaction({
      transaction: txToSubmit.to_hex(),
      signatures: [],
    });

    this.logger.log(`VT burn transaction submitted: ${submitResponse.txHash}`);

    await this.updateTerminationStatus(vault.id, TerminationStatus.VT_BURNED, {
      vtBurnTxHash: submitResponse.txHash,
    });
  }

  /**
   * Step 5: Transfer ADA from admin wallet to treasury
   * Uses the actual ADA amount returned by VyFi (not estimated)
   */
  private async stepTransferAdaToTreasury(vault: Vault): Promise<void> {
    this.logger.log(`[Step 5] Transferring ADA to treasury for vault ${vault.id}`);

    const termination = vault.termination_metadata as TerminationMetadata;
    const treasuryAddress = vault.treasury_wallet?.treasury_address;

    if (!treasuryAddress) {
      this.logger.error(`No treasury wallet found for vault ${vault.id}`);
      return;
    }

    // Use actual returned ADA amount, fallback to expected if not available
    const actualAda = BigInt(termination.actualAdaReturn || termination.expectedAdaReturn || '0');

    // Subtract minimum UTXO that was used to send VT to burn wallet (2 ADA)
    const adaToTransfer = actualAda - BigInt(2000000);

    if (adaToTransfer <= 0) {
      this.logger.warn(`No ADA to transfer for vault ${vault.id} (received: ${actualAda}, min UTXO: 2 ADA)`);
      await this.updateTerminationStatus(vault.id, TerminationStatus.ADA_IN_TREASURY, {
        totalAdaForDistribution: '0',
      });
      return;
    }

    // Get admin UTXOs
    const { utxos: adminUtxos, requiredInputs } = await getUtxosExtract(
      Address.from_bech32(this.adminAddress),
      this.blockfrost,
      {}
    );

    // Build transaction to send ADA to treasury
    const input = {
      changeAddress: this.adminAddress,
      utxos: adminUtxos,
      outputs: [
        {
          address: treasuryAddress,
          lovelace: Number(adaToTransfer),
        },
      ],
      requiredSigners: [this.adminHash],
      requiredInputs,
      validityInterval: {
        start: true,
        end: true,
      },
      network: this.isMainnet ? 'mainnet' : 'preprod',
    };

    const buildResponse = await this.blockchainService.buildTransaction(input);
    const txToSubmit = FixedTransaction.from_bytes(Buffer.from(buildResponse.complete, 'hex'));
    txToSubmit.sign_and_add_vkey_signature(PrivateKey.from_bech32(this.adminSKey));

    const submitResponse = await this.blockchainService.submitTransaction({
      transaction: txToSubmit.to_hex(),
      signatures: [],
    });

    this.logger.log(`ADA transfer to treasury submitted: ${submitResponse.txHash}`);

    await this.updateTerminationStatus(vault.id, TerminationStatus.ADA_IN_TREASURY, {
      adaTransferTxHash: submitResponse.txHash,
      totalAdaForDistribution: adaToTransfer.toString(),
    });
  }

  /**
   * Step 6: Create termination claims for all VT holders
   * Claims include:
   * - ADA distribution (if above threshold)
   * - FT distribution (proportional to VT holdings)
   * If ADA amount is too small (below threshold), create VT-only claims
   * where users just burn their VT without receiving ADA distribution (but still get FTs if any)
   */
  private async stepCreateClaims(vault: Vault): Promise<void> {
    this.logger.log(`[Step 6] Creating termination claims for vault ${vault.id}`);

    const termination = vault.termination_metadata as TerminationMetadata;

    // Get the latest snapshot for VT holder balances
    const snapshot = await this.snapshotRepository.findOne({
      where: { vaultId: vault.id },
      order: { createdAt: 'DESC' },
    });

    if (!snapshot || !snapshot.addressBalances) {
      this.logger.error(`No snapshot found for vault ${vault.id}`);
      return;
    }

    const totalAda = BigInt(termination.totalAdaForDistribution || '0');
    const ftsForDistribution = termination.ftsForDistribution || [];
    const addressBalances = snapshot.addressBalances;

    // Calculate total VT supply from snapshot
    const totalVtSupply = Object.values(addressBalances).reduce((sum, balance) => sum + BigInt(balance), BigInt(0));

    if (totalVtSupply === BigInt(0)) {
      this.logger.warn(`No VT holders found in snapshot for vault ${vault.id}`);
      await this.updateTerminationStatus(vault.id, TerminationStatus.CLAIMS_COMPLETE);
      return;
    }

    // Count number of addresses with VT
    const vtHolderCount = Object.values(addressBalances).filter(b => BigInt(b) > BigInt(0)).length;

    // Check if we have enough ADA to distribute meaningfully
    // We need at least MIN_ADA_PER_CLAIM per user and MIN_TOTAL_ADA_FOR_DISTRIBUTION total
    const hasEnoughAdaForDistribution =
      totalAda >= BigInt(this.MIN_TOTAL_ADA_FOR_DISTRIBUTION) &&
      totalAda / BigInt(vtHolderCount) >= BigInt(this.MIN_ADA_PER_CLAIM);

    const hasFtsToDistribute = ftsForDistribution.length > 0;

    if (!hasEnoughAdaForDistribution) {
      this.logger.warn(
        `Not enough ADA for distribution. Total: ${totalAda} lovelace, Holders: ${vtHolderCount}. ` +
          `Creating VT-burn-only claims (no ADA payout).`
      );
    }

    if (hasFtsToDistribute) {
      this.logger.log(`Including ${ftsForDistribution.length} FT types for distribution to VT holders`);
    }

    // Create claims for each VT holder
    const claims: Partial<Claim>[] = [];

    for (const [address, balance] of Object.entries(addressBalances)) {
      const vtBalance = BigInt(balance);
      if (vtBalance === BigInt(0)) continue;

      // Calculate proportional ADA share (0 if not enough ADA)
      const adaShare = hasEnoughAdaForDistribution ? (totalAda * vtBalance) / totalVtSupply : BigInt(0);

      // Calculate proportional FT shares
      const ftShares = ftsForDistribution
        .map(ft => {
          const totalFtQuantity = BigInt(ft.quantity);
          const userFtShare = (totalFtQuantity * vtBalance) / totalVtSupply;
          return {
            policyId: ft.policyId,
            assetId: ft.assetId,
            quantity: userFtShare.toString(),
            name: ft.name,
          };
        })
        .filter(ft => BigInt(ft.quantity) > BigInt(0)); // Only include non-zero shares

      // Find user by address
      const user = await this.userRepository.findOne({
        where: { address },
      });

      // Build claim description
      let claimDescription = `Vault termination claim - Send ${vtBalance} VT to receive:`;
      if (hasEnoughAdaForDistribution) {
        claimDescription += ` ${adaShare} lovelace`;
      }
      if (ftShares.length > 0) {
        const ftDescriptions = ftShares.map(ft => `${ft.quantity} ${ft.name || ft.assetId}`).join(', ');
        claimDescription += hasEnoughAdaForDistribution ? ` + ${ftDescriptions}` : ` ${ftDescriptions}`;
      }
      if (!hasEnoughAdaForDistribution && ftShares.length === 0) {
        claimDescription = `Vault termination claim - Send ${vtBalance} VT to burn wallet (no distribution)`;
      }

      claims.push({
        user_id: user?.id,
        vault: vault,
        type: ClaimType.TERMINATION,
        status: ClaimStatus.AVAILABLE,
        amount: String(vtBalance), // VT amount user needs to send
        lovelace_amount: String(adaShare), // ADA amount user will receive (0 if no distribution)
        description: claimDescription,
        metadata: {
          address,
          vtAmount: vtBalance.toString(),
          adaAmount: adaShare.toString(),
          ftShares: ftShares.length > 0 ? ftShares : undefined,
          noAdaDistribution: !hasEnoughAdaForDistribution,
        },
      });
    }

    // Bulk insert claims
    await this.claimRepository.save(claims);

    this.logger.log(
      `Created ${claims.length} termination claims for vault ${vault.id} ` +
        `(ADA distribution: ${hasEnoughAdaForDistribution}, FT distribution: ${hasFtsToDistribute})`
    );

    await this.updateTerminationStatus(vault.id, TerminationStatus.CLAIMS_CREATED, {
      claimsCreatedAt: new Date().toISOString(),
    });

    this.eventEmitter.emit('vault.termination_claims_created', {
      vaultId: vault.id,
      claimCount: claims.length,
      totalAda: totalAda.toString(),
      hasAdaDistribution: hasEnoughAdaForDistribution,
      hasFtDistribution: hasFtsToDistribute,
      ftTypes: ftsForDistribution.length,
    });
  }

  /**
   * Step 7: Check if all claims have been processed
   * Verifies that the actual circulating VT supply is zero (all VT has been burned)
   * This handles cases where VT was transferred to new addresses after the snapshot
   */
  private async stepCheckClaimsComplete(vault: Vault): Promise<void> {
    this.logger.debug(`[Step 7] Checking claims completion for vault ${vault.id}`);

    try {
      // Check actual on-chain VT circulation instead of just claim status
      const circulatingSupply = await this.getCirculatingVtSupply(vault);
      const circulatingSupplyNum = Number(circulatingSupply);

      if (circulatingSupplyNum <= this.DUST_THRESHOLD) {
        this.logger.log(
          `All VT has been burned for vault ${vault.id}. Circulating supply: ${circulatingSupply} (${circulatingSupplyNum / 1_000_000} VT)`
        );
        await this.updateTerminationStatus(vault.id, TerminationStatus.CLAIMS_COMPLETE);
      } else {
        // // Count claims that haven't been processed yet
        // const pendingClaims = await this.claimRepository.count({
        //   where: {
        //     vault: { id: vault.id },
        //     type: ClaimType.TERMINATION,
        //     status: In([ClaimStatus.AVAILABLE, ClaimStatus.PENDING]),
        //   },
        // });

        // this.logger.debug(
        //   `Termination in progress for vault ${vault.id}: ` +
        //     `${pendingClaims} pending claims, ` +
        //     `${circulatingSupplyNum / 1_000_000} VT still circulating`
        // );

        // Ensure status is CLAIMS_PROCESSING
        const termination = vault.termination_metadata as TerminationMetadata;
        if (termination.status === TerminationStatus.CLAIMS_CREATED) {
          await this.updateTerminationStatus(vault.id, TerminationStatus.CLAIMS_PROCESSING);
        }
      }
    } catch (error: any) {
      this.logger.error(`Error checking claims completion for vault ${vault.id}: ${error.message}`, error.stack);
    }
  }

  /**
   * Step 8: Burn the vault NFT (final step)
   * Uses VaultManagingService to create and submit the burn transaction with VaultBurn redeemer
   */
  private async stepBurnVault(vault: Vault): Promise<void> {
    this.logger.log(`[Step 8] Burning vault NFT for vault ${vault.id}`);

    try {
      // Use VaultManagingService to create the burn transaction
      const { presignedTx, txId } = await this.vaultManagingService.createBurnTx({
        vaultId: vault.id,
        vaultOwnerAddress: this.adminAddress, // Change goes to admin
        assetVaultName: vault.asset_vault_name,
        publicationHash: vault.last_update_tx_hash,
      });

      // Submit the pre-signed transaction
      const submitResponse = await this.blockchainService.submitTransaction({
        transaction: presignedTx,
        signatures: [],
      });

      this.logger.log(`Vault burn transaction submitted: ${submitResponse.txHash} (tx record: ${txId})`);

      // Update transaction with the blockchain tx hash
      await this.transactionsService.updateTransactionHash(txId, submitResponse.txHash);

      // Update vault status to burned
      await this.vaultRepository.update(
        { id: vault.id },
        { vault_status: VaultStatus.burned, deactivated_at: new Date() }
      );

      await this.updateTerminationStatus(vault.id, TerminationStatus.VAULT_BURNED);

      this.eventEmitter.emit('vault.burned', {
        vaultId: vault.id,
        txHash: submitResponse.txHash,
      });

      this.logger.log(`Vault ${vault.id} burned successfully - proceeding to treasury cleanup`);

      await this.stepCleanupTreasuryWallet(vault);
    } catch (error: any) {
      // Handle case where vault UTXO is not found (already burned)
      if (error.message?.includes('not found') || error.status === 404) {
        this.logger.warn(`Vault UTXO not found for ${vault.asset_vault_name} - may already be burned`);
        await this.vaultRepository.update(
          { id: vault.id },
          { vault_status: VaultStatus.burned, deactivated_at: new Date() }
        );
        await this.updateTerminationStatus(vault.id, TerminationStatus.VAULT_BURNED);
        await this.stepCleanupTreasuryWallet(vault);
        return;
      }

      this.logger.error(`Failed to burn vault ${vault.id}: ${error.message}`, error.stack);
      await this.updateTerminationMetadata(vault.id, {
        error: `Vault burn failed: ${error.message}`,
      });
      throw error;
    }
  }

  /**
   * Step 9: Cleanup treasury wallet - sweep remaining ADA and delete KMS keys
   */
  private async stepCleanupTreasuryWallet(vault: Vault): Promise<void> {
    this.logger.log(`[Step 9] Cleaning up treasury wallet for vault ${vault.id}`);

    try {
      // Get treasury wallet
      const treasuryWallet = await this.treasuryWalletService.getTreasuryWallet(vault.id);

      if (!treasuryWallet) {
        this.logger.warn(`No treasury wallet found for vault ${vault.id} - skipping cleanup`);
        await this.updateTerminationStatus(vault.id, TerminationStatus.TREASURY_CLEANED);
        return;
      }

      const balance = await this.treasuryWalletService.getTreasuryWalletBalance(vault.id);

      if (balance && balance.lovelace > 0) {
        if (balance.lovelace >= this.MIN_ADA_FOR_SWEEP) {
          this.logger.log(
            `Treasury wallet has ${balance.lovelace} lovelace (${balance.lovelace / 1_000_000} ADA) remaining - sweeping to admin wallet`
          );

          // Sweep remaining ADA to admin wallet
          const sweepTxHash = await this.treasuryWalletService.sweepTreasuryWallet(vault.id, this.adminAddress);

          await this.updateTerminationMetadata(vault.id, {
            treasurySweepTxHash: sweepTxHash,
            sweptLovelace: balance.lovelace.toString(),
          });
        } else {
          this.logger.log(
            `Treasury wallet has ${balance.lovelace} lovelace (${balance.lovelace / 1_000_000} ADA) - below sweep threshold (${this.MIN_ADA_FOR_SWEEP / 1_000_000} ADA), skipping sweep`
          );
        }
      } else {
        this.logger.log(`Treasury wallet is empty - proceeding to key deletion`);
      }

      // We currently keep the KMS keys for record-keeping and manual cleanup later if needed
      // await this.treasuryWalletService.deleteTreasuryWalletKeys(vault.id);
      // this.logger.log(`KMS keys deleted for treasury wallet ${treasuryWallet.id}`);

      // Mark treasury wallet as deleted in database
      await this.treasuryWalletService.markTreasuryWalletAsDeleted(vault.id);

      await this.updateTerminationStatus(vault.id, TerminationStatus.TREASURY_CLEANED);

      // Get the proposal ID from termination metadata to mark it as executed
      const terminationMeta = vault.termination_metadata as TerminationMetadata;
      const proposalId = terminationMeta?.proposalId;

      this.eventEmitter.emit('vault.treasury.cleaned', {
        vaultId: vault.id,
        treasuryAddress: treasuryWallet.address,
      });

      // Emit event to mark termination proposal as EXECUTED (now that all steps are complete)
      if (proposalId) {
        this.eventEmitter.emit('proposal.termination.completed', {
          proposalId,
          vaultId: vault.id,
        });
        this.logger.log(`Termination complete for vault ${vault.id} - marking proposal ${proposalId} as EXECUTED`);
      }

      this.logger.log(`Treasury wallet cleanup complete for vault ${vault.id}`);
    } catch (error: any) {
      this.logger.error(`Failed to cleanup treasury wallet for vault ${vault.id}: ${error.message}`, error.stack);
      await this.updateTerminationMetadata(vault.id, {
        error: `Treasury cleanup failed: ${error.message}`,
      });
      // Don't throw - this is cleanup, not critical to termination
    }
  }

  /**
   * Update termination status in vault metadata
   */
  private async updateTerminationStatus(
    vaultId: string,
    status: TerminationStatus,
    additionalData?: Partial<TerminationMetadata>
  ): Promise<void> {
    const vault = await this.vaultRepository.findOne({
      where: { id: vaultId },
    });

    if (!vault) return;

    const currentTermination = (vault.termination_metadata || {}) as TerminationMetadata;
    const updatedTermination: TerminationMetadata = {
      ...currentTermination,
      ...additionalData,
      status,
    };

    await this.vaultRepository.update(
      { id: vaultId },
      {
        termination_metadata: updatedTermination,
      }
    );
  }

  /**
   * Update termination metadata without changing status
   */
  private async updateTerminationMetadata(vaultId: string, data: Partial<TerminationMetadata>): Promise<void> {
    const vault = await this.vaultRepository.findOne({
      where: { id: vaultId },
    });

    if (!vault) return;

    const currentTermination = (vault.termination_metadata || {}) as TerminationMetadata;
    const updatedTermination: TerminationMetadata = {
      ...currentTermination,
      ...data,
    };

    await this.vaultRepository.update(
      { id: vaultId },
      {
        termination_metadata: updatedTermination,
      }
    );
  }

  /**
   * Get user's current on-chain VT balance for a vault
   * Used to verify actual VT holdings before processing termination claims
   */
  private async getUserVtBalance(userAddress: string, vault: Vault): Promise<bigint> {
    const vtUnit = `${vault.script_hash}${vault.asset_vault_name}`;

    try {
      const utxos = await this.blockfrost.addressesUtxosAsset(userAddress, vtUnit);
      const totalVt = utxos.reduce((sum, utxo) => {
        const vtAmount = utxo.amount.find(a => a.unit === vtUnit);
        return sum + BigInt(vtAmount?.quantity || '0');
      }, BigInt(0));

      return totalVt;
    } catch (error: any) {
      // If address has no UTXOs with this asset, Blockfrost returns 404
      if (error.status_code === 404) {
        return BigInt(0);
      }
      throw error;
    }
  }

  /**
   * Get total circulating VT supply from all addresses
   * Excludes burned tokens (at burn wallet)
   */
  private async getCirculatingVtSupply(vault: Vault): Promise<bigint> {
    const vtUnit = `${vault.script_hash}${vault.asset_vault_name}`;

    try {
      // Get asset info which includes total minted
      const assetInfo = await this.blockfrost.assetsById(vtUnit);
      const totalMinted = BigInt(assetInfo.quantity);

      // Subtract any VT at burn wallet
      try {
        const burnUtxos = await this.blockfrost.addressesUtxosAsset(this.burnWallet, vtUnit);
        const burnedVt = burnUtxos.reduce((sum, utxo) => {
          const vtAmount = utxo.amount.find(a => a.unit === vtUnit);
          return sum + BigInt(vtAmount?.quantity || '0');
        }, BigInt(0));

        return totalMinted - burnedVt;
      } catch {
        // No VT at burn wallet
        return totalMinted;
      }
    } catch (error: any) {
      this.logger.error(`Failed to get VT supply for vault ${vault.id}: ${error.message}`);
      throw error;
    }
  }

  /**
   * Get current treasury balance available for distribution
   * Cached for 2 minutes to reduce blockchain API calls
   */
  private async getTreasuryBalance(vault: Vault): Promise<bigint> {
    const treasuryWallet = vault.treasury_wallet;
    if (!treasuryWallet) {
      return BigInt(0);
    }

    // Check cache first
    const cacheKey = `treasury:${vault.id}`;
    const cached = this.treasuryBalanceCache.get<string>(cacheKey);
    if (cached !== undefined) {
      return BigInt(cached);
    }

    try {
      const utxos = await this.blockfrost.addressesUtxosAll(treasuryWallet.treasury_address);
      const totalAda = utxos.reduce((sum, utxo) => {
        const adaAmount = utxo.amount.find(a => a.unit === 'lovelace');
        return sum + BigInt(adaAmount?.quantity || '0');
      }, BigInt(0));

      // Reserve some ADA for transaction fees (1 ADA)
      const reserved = BigInt(1_000_000);
      const balance = totalAda > reserved ? totalAda - reserved : BigInt(0);

      // Cache the result
      this.treasuryBalanceCache.set(cacheKey, balance.toString());

      return balance;
    } catch (error: any) {
      // If treasury wallet has never received transactions, Blockfrost returns 404
      if (error.status_code === 404 || error.message?.includes('not been found')) {
        this.logger.log(`Treasury wallet for vault ${vault.id} is empty (no transactions yet)`);
      } else {
        this.logger.error(`Failed to get treasury balance for vault ${vault.id}: ${error.message}`);
      }
      return BigInt(0);
    }
  }

  /**
   * Calculate user's dynamic ADA share based on current VT holdings and treasury balance
   * This ensures fair distribution even if VT ownership has changed since snapshot
   */
  private async calculateDynamicShare(
    userAddress: string,
    vault: Vault
  ): Promise<{
    userVtBalance: bigint;
    circulatingSupply: bigint;
    treasuryBalance: bigint;
    adaShare: bigint;
    sharePercentage: number;
  }> {
    const [userVtBalance, circulatingSupply, treasuryBalance] = await Promise.all([
      this.getUserVtBalance(userAddress, vault),
      this.getCirculatingVtSupply(vault),
      this.getTreasuryBalance(vault),
    ]);

    if (circulatingSupply === BigInt(0) || userVtBalance === BigInt(0)) {
      return {
        userVtBalance,
        circulatingSupply,
        treasuryBalance,
        adaShare: BigInt(0),
        sharePercentage: 0,
      };
    }

    // Calculate proportional share: (userVT / totalVT) * treasuryADA
    const adaShare = (treasuryBalance * userVtBalance) / circulatingSupply;
    const sharePercentage = Number((userVtBalance * BigInt(10000)) / circulatingSupply) / 100;

    return {
      userVtBalance,
      circulatingSupply,
      treasuryBalance,
      adaShare,
      sharePercentage,
    };
  }

  /**
   * Request a termination claim for any address holding VT
   * This handles the case where VT was transferred to an address not in the original snapshot.
   *
   * Flow:
   * 1. Verify vault is in termination claims phase
   * 2. Check if user already has a claim for this vault
   * 3. Verify on-chain VT balance
   * 4. Create new claim dynamically (includes FT distribution if any)
   *
   * @param vaultId - The vault being terminated
   * @param userAddress - The address requesting a claim (must hold VT)
   * @param userId - Optional user ID if the requester is a registered user
   */
  async requestTerminationClaim(
    vaultId: string,
    userAddress: string,
    userId?: string
  ): Promise<{
    claimId: string;
    vtBalance: string;
    adaShare: string;
    ftShares?: Array<{ policyId: string; assetId: string; quantity: string; name?: string }>;
    sharePercentage: number;
    isNewClaim: boolean;
  }> {
    // Check cache first to prevent duplicate claim creation within 30 seconds
    const cacheKey = `${vaultId}:${userAddress}`;
    const cachedClaimId = this.claimCreationCache.get<string>(cacheKey);

    if (cachedClaimId) {
      // Return cached claim info - this prevents creating duplicates
      const cachedClaim = await this.claimRepository.findOne({
        where: { id: cachedClaimId },
        select: ['id', 'amount', 'lovelace_amount', 'metadata'],
      });

      if (cachedClaim) {
        const metadata = cachedClaim.metadata as any;
        return {
          claimId: cachedClaim.id,
          vtBalance: metadata.vtAmount || cachedClaim.amount,
          adaShare: metadata.adaShare || cachedClaim.lovelace_amount?.toString() || '0',
          ftShares: metadata.ftShares,
          sharePercentage: metadata.sharePercentage || 0,
          isNewClaim: false,
        };
      }
    }

    // Step 1: Verify vault exists and is in claims phase
    const vault = await this.vaultRepository.findOne({
      where: { id: vaultId },
      relations: ['treasury_wallet'],
    });

    if (!vault) {
      throw new NotFoundException(`Vault ${vaultId} not found`);
    }

    const termination = vault.termination_metadata as TerminationMetadata | undefined;
    if (!termination) {
      throw new Error('Vault is not in termination process');
    }

    // Only allow claim requests during claims processing phase
    const validStatuses = [TerminationStatus.CLAIMS_CREATED, TerminationStatus.CLAIMS_PROCESSING];

    if (!validStatuses.includes(termination.status)) {
      throw new Error(
        `Cannot request claims at this stage. Current status: ${termination.status}. ` +
          `Claims can only be requested during CLAIMS_CREATED or CLAIMS_PROCESSING phase.`
      );
    }

    // Step 2: Check for existing UNCLAIMED claims (AVAILABLE or PENDING)
    // If user already claimed, they can get a new claim if they received more VT
    let existingClaim: Claim | null = null;

    if (userId) {
      existingClaim = await this.claimRepository.findOne({
        where: {
          user: { id: userId },
          vault: { id: vaultId },
          type: ClaimType.TERMINATION,
          status: In([ClaimStatus.AVAILABLE, ClaimStatus.PENDING]),
        },
      });
    }

    // If no userId or no claim found, try to find by address (for unregistered users)
    if (!existingClaim) {
      existingClaim = await this.claimRepository.findOne({
        where: {
          vault: { id: vaultId },
          type: ClaimType.TERMINATION,
          status: In([ClaimStatus.AVAILABLE, ClaimStatus.PENDING]),
        },
      });

      // Filter by address in metadata (manual filter since we can't easily query JSON)
      const allUnclaimedClaims = await this.claimRepository.find({
        where: {
          vault: { id: vaultId },
          type: ClaimType.TERMINATION,
          status: In([ClaimStatus.AVAILABLE, ClaimStatus.PENDING]),
        },
      });

      existingClaim = allUnclaimedClaims.find(claim => (claim.metadata as any)?.address === userAddress) || null;
    }

    // Step 3: Verify user's current VT balance on-chain
    const dynamicShare = await this.calculateDynamicShare(userAddress, vault);

    if (dynamicShare.userVtBalance === BigInt(0)) {
      throw new Error(
        `Address ${userAddress} has no VT balance for this vault. ` +
          `You must hold vault tokens to claim termination distribution.`
      );
    }

    if (existingClaim) {
      // Unclaimed claim exists - verify and update if amount changed
      const existingVtAmount = (existingClaim.metadata as any)?.vtAmount;

      if (existingVtAmount !== dynamicShare.userVtBalance.toString()) {
        // VT balance changed - update the claim
        this.logger.log(
          `Updating termination claim ${existingClaim.id} for user ${userId || userAddress} ` +
            `VT: ${existingVtAmount} -> ${dynamicShare.userVtBalance}`
        );

        // Recalculate distributions
        const noAdaDistribution =
          dynamicShare.treasuryBalance < BigInt(this.MIN_TOTAL_ADA_FOR_DISTRIBUTION) ||
          dynamicShare.adaShare < BigInt(this.MIN_ADA_PER_CLAIM);

        const terminationMeta = vault.termination_metadata as TerminationMetadata;
        const ftsForDistribution = terminationMeta.ftsForDistribution || [];

        const ftShares = ftsForDistribution
          .map(ft => {
            const totalFtQuantity = BigInt(ft.quantity);
            const userFtShare = (totalFtQuantity * dynamicShare.userVtBalance) / dynamicShare.circulatingSupply;
            return {
              policyId: ft.policyId,
              assetId: ft.assetId,
              quantity: userFtShare.toString(),
              name: ft.name,
            };
          })
          .filter(ft => BigInt(ft.quantity) > BigInt(0));

        const hasFtDistribution = ftShares.length > 0;

        // Update claim
        await this.claimRepository.update(
          { id: existingClaim.id },
          {
            amount: String(dynamicShare.userVtBalance),
            lovelace_amount: noAdaDistribution ? '0' : String(dynamicShare.adaShare),
            metadata: {
              address: userAddress,
              vtAmount: dynamicShare.userVtBalance.toString(),
              adaAmount: noAdaDistribution ? '0' : dynamicShare.adaShare.toString(),
              ftShares: hasFtDistribution ? ftShares : undefined,
              noAdaDistribution,
              updatedAt: new Date().toISOString(),
            } as Record<string, any>,
          }
        );
      }

      // Cache the existing claim to prevent duplicate creation attempts
      this.claimCreationCache.set(cacheKey, existingClaim.id);

      return {
        claimId: existingClaim.id,
        vtBalance: dynamicShare.userVtBalance.toString(),
        adaShare: dynamicShare.adaShare.toString(),
        ftShares: (existingClaim.metadata as any)?.ftShares,
        sharePercentage: dynamicShare.sharePercentage,
        isNewClaim: false,
      };
    }

    // Step 4: Find or create user record
    let user: User | null = null;

    if (userId) {
      user = await this.userRepository.findOne({ where: { id: userId } });
    }

    if (!user) {
      // Try to find user by wallet address
      user = await this.userRepository.findOne({
        where: { address: userAddress },
      });
    }

    // Step 5: Determine if ADA distribution is possible
    const noAdaDistribution =
      dynamicShare.treasuryBalance < BigInt(this.MIN_TOTAL_ADA_FOR_DISTRIBUTION) ||
      dynamicShare.adaShare < BigInt(this.MIN_ADA_PER_CLAIM);

    // Step 6: Calculate FT shares for this user (from termination metadata)
    const terminationMeta = vault.termination_metadata as TerminationMetadata;
    const ftsForDistribution = terminationMeta.ftsForDistribution || [];

    // Calculate proportional FT shares using circulating supply
    const ftShares = ftsForDistribution
      .map(ft => {
        const totalFtQuantity = BigInt(ft.quantity);
        const userFtShare = (totalFtQuantity * dynamicShare.userVtBalance) / dynamicShare.circulatingSupply;
        return {
          policyId: ft.policyId,
          assetId: ft.assetId,
          quantity: userFtShare.toString(),
          name: ft.name,
        };
      })
      .filter(ft => BigInt(ft.quantity) > BigInt(0));

    const hasFtDistribution = ftShares.length > 0;

    // Step 7: Create new claim
    const newClaim = this.claimRepository.create({
      ...(user ? { user } : {}),
      vault,
      type: ClaimType.TERMINATION,
      status: ClaimStatus.AVAILABLE,
      amount: String(dynamicShare.userVtBalance),
      lovelace_amount: noAdaDistribution ? '0' : String(dynamicShare.adaShare),
      description: user
        ? `Termination claim for ${dynamicShare.userVtBalance} VT`
        : `Termination claim for unregistered address ${userAddress}`,
      metadata: {
        address: userAddress,
        vtAmount: dynamicShare.userVtBalance.toString(),
        adaAmount: noAdaDistribution ? '0' : dynamicShare.adaShare.toString(),
        ftShares: hasFtDistribution ? ftShares : undefined,
        noAdaDistribution,
      },
    });

    const savedClaimArray = await this.claimRepository.save(newClaim);
    const savedClaim = Array.isArray(savedClaimArray) ? savedClaimArray[0] : savedClaimArray;

    // Cache the claim ID to prevent duplicates within 5 minutes
    this.claimCreationCache.set(cacheKey, savedClaim.id);

    this.logger.log(
      `Created on-demand termination claim ${savedClaim.id} for address ${userAddress} ` +
        `(VT: ${dynamicShare.userVtBalance}, ADA: ${dynamicShare.adaShare}, FTs: ${ftShares.length})`
    );

    return {
      claimId: savedClaim.id,
      vtBalance: dynamicShare.userVtBalance.toString(),
      adaShare: noAdaDistribution ? '0' : dynamicShare.adaShare.toString(),
      ftShares: hasFtDistribution ? ftShares : undefined,
      sharePercentage: dynamicShare.sharePercentage,
      isNewClaim: true,
    };
  }

  /**
   * Get termination status for a vault
   */
  async getTerminationStatus(vaultId: string): Promise<{
    vaultId: string;
    isTerminating: boolean;
    status?: string;
    proposalId?: string;
    totalAdaForDistribution?: string;
    treasuryBalance?: string;
    circulatingSupply?: string;
    claimsOpen: boolean;
  }> {
    const vault = await this.vaultRepository.findOne({
      where: { id: vaultId },
      relations: ['treasury_wallet'],
    });

    if (!vault) {
      throw new NotFoundException(`Vault ${vaultId} not found`);
    }

    const termination = vault.termination_metadata as TerminationMetadata | undefined;

    if (!termination) {
      return {
        vaultId,
        isTerminating: false,
        claimsOpen: false,
      };
    }

    const claimsOpenStatuses = [TerminationStatus.CLAIMS_CREATED, TerminationStatus.CLAIMS_PROCESSING];
    const claimsOpen = claimsOpenStatuses.includes(termination.status);

    // Get treasury balance if claims are open
    let treasuryBalance: string | undefined;
    let circulatingSupply: string | undefined;

    if (claimsOpen && vault.treasury_wallet) {
      try {
        const balance = await this.getTreasuryBalance(vault);
        treasuryBalance = balance.toString();

        const supply = await this.getCirculatingVtSupply(vault);
        circulatingSupply = supply.toString();
      } catch {
        // Non-critical, continue without balance info
      }
    }

    return {
      vaultId,
      isTerminating: true,
      status: termination.status,
      proposalId: termination.proposalId,
      totalAdaForDistribution: termination.totalAdaForDistribution,
      treasuryBalance,
      circulatingSupply,
      claimsOpen,
    };
  }

  /**
   * Get all termination claims for a user across all vaults
   */
  async getUserTerminationClaims(
    userId: string,
    skip: number,
    limit = 10
  ): Promise<{
    claims: Pick<
      Claim,
      | 'id'
      | 'amount'
      | 'metadata'
      | 'lovelace_amount'
      | 'status'
      | 'created_at'
      | 'updated_at'
      | 'description'
      | 'vault'
    >[];
    total: number;
  }> {
    const [claims, total]: [
      Pick<
        Claim,
        | 'id'
        | 'amount'
        | 'metadata'
        | 'lovelace_amount'
        | 'status'
        | 'created_at'
        | 'updated_at'
        | 'description'
        | 'vault'
      >[],
      number,
    ] = await this.claimRepository.findAndCount({
      where: {
        user: { id: userId },
        type: ClaimType.TERMINATION,
      },
      order: { created_at: 'DESC' },
      relations: ['vault', 'vault.vault_image'],
      select: {
        id: true,
        amount: true,
        lovelace_amount: true,
        status: true,
        created_at: true,
        updated_at: true,
        description: true,
        metadata: true,
        vault: {
          id: true,
          name: true,
          vault_token_ticker: true,
          ft_token_decimals: true,
          vault_image: { file_url: true },
        },
      },
      skip,
      take: limit,
    });

    return {
      claims,
      total,
    };
  }

  /**
   * Build a simple VT burn transaction (no distribution)
   * User burns their VT using BurnLp redeemer - actually destroys tokens on-chain
   */
  private async buildSimpleVtBurnTransaction(
    claim: Claim,
    vault: Vault,
    userAddress: string,
    vtBalance: bigint
  ): Promise<{
    transactionId: string;
    presignedTx: string;
  }> {
    const { utxos: userUtxos, requiredInputs } = await getUtxosExtract(
      Address.from_bech32(userAddress),
      this.blockfrost,
      {
        targetAssets: [
          {
            amount: Number(vtBalance),
            token: `${vault.script_hash}${vault.asset_vault_name}`,
          },
        ],
        maxUtxos: 10,
        validateUtxos: false,
      }
    );

    const transaction = await this.transactionsService.createTransaction({
      vault_id: vault.id,
      type: TransactionType.claim,
      userId: claim.user?.id,
      metadata: {
        burnOnly: true,
      },
      assets: [], // No assets needed for this transaction as it's metadata update
    });

    // Build the transaction - burn VT using BurnLp redeemer (actually destroys tokens)
    const buildInput = {
      changeAddress: userAddress, // User gets change back
      message: `Termination claim: Burn VT`,
      utxos: userUtxos,
      outputs: [], // No outputs needed - VT is burned
      scriptInteractions: [
        {
          purpose: 'mint',
          hash: vault.script_hash,
          redeemer: { type: 'json', value: 'BurnLp' },
        },
      ],
      mint: [
        {
          version: 'cip25',
          assetName: { name: vault.asset_vault_name, format: 'hex' },
          policyId: vault.script_hash,
          type: 'plutus',
          quantity: -Number(vtBalance), // Negative to burn
          metadata: {},
        },
      ],
      referenceInputs: [
        {
          txHash: vault.last_update_tx_hash,
          index: vault.last_update_tx_index || 0,
        },
      ],
      requiredSigners: [this.adminHash],
      validityInterval: {
        start: true,
        end: true,
      },
      requiredInputs,
      network: this.isMainnet ? 'mainnet' : 'preprod',
    };

    const buildResponse = await this.blockchainService.buildTransaction(buildInput);
    const txToSubmit = FixedTransaction.from_bytes(Buffer.from(buildResponse.complete, 'hex'));
    txToSubmit.sign_and_add_vkey_signature(PrivateKey.from_bech32(this.adminSKey));

    // Store transaction data in claim metadata
    await this.claimRepository.update(
      { id: claim.id },
      {
        distribution_tx_id: transaction.id,
        metadata: {
          ...claim.metadata,
          pendingTransaction: {
            vtAmount: vtBalance.toString(),
            adaAmount: '0',
            ftShares: [],
            burnOnly: true, // Flag to indicate this is a burn-only transaction
            createdAt: new Date().toISOString(),
          },
        } as Record<string, any>,
      }
    );

    return {
      transactionId: transaction.id,
      presignedTx: txToSubmit.to_hex(),
    };
  }

  /**
   * Build a single atomic transaction that:
   * 1. Takes user's VT as input and sends to admin
   * 2. Takes treasury UTXOs as input and sends user's share (ADA + FTs) back to user
   * This ensures atomic swap - user gets their share only if VT is successfully sent
   */
  async buildTerminationClaimTransaction(
    claimId: string,
    userId: string
  ): Promise<{
    transactionId: string;
    presignedTx: string;
  }> {
    const claim = await this.claimRepository.findOne({
      where: {
        id: claimId,
        user: { id: userId },
        type: ClaimType.TERMINATION,
        status: ClaimStatus.AVAILABLE,
      },
      relations: ['vault', 'vault.treasury_wallet', 'user'],
    });

    if (!claim) {
      throw new NotFoundException('Termination claim not found or already processed');
    }

    const vault = claim.vault;
    const userAddress = claim.user?.address;
    const treasuryWallet = vault.treasury_wallet;

    if (!userAddress) {
      throw new Error('User address not found');
    }

    if (!treasuryWallet) {
      throw new Error('Treasury wallet not found for vault');
    }

    // Calculate dynamic share based on current VT holdings
    const dynamicShare = await this.calculateDynamicShare(userAddress, vault);

    if (dynamicShare.userVtBalance === BigInt(0)) {
      throw new Error('No VT balance found for claim');
    }

    // Check if there's ADA to distribute
    const terminationMetadata = claim.metadata as TerminationClaimMetadata;
    const noAdaDistribution =
      terminationMetadata?.noAdaDistribution === true ||
      dynamicShare.treasuryBalance < BigInt(this.MIN_TOTAL_ADA_FOR_DISTRIBUTION) ||
      dynamicShare.adaShare < BigInt(this.MIN_ADA_PER_CLAIM);

    // Get FT shares
    const ftShares = terminationMetadata?.ftShares || [];
    const hasFtDistribution = ftShares.length > 0 && ftShares.some(ft => BigInt(ft.quantity) > BigInt(0));

    const hasAda = !noAdaDistribution;

    // Build simple VT burn transaction (no treasury involvement)
    if (!hasAda && !hasFtDistribution) {
      return await this.buildSimpleVtBurnTransaction(claim, vault, userAddress, dynamicShare.userVtBalance);
    }

    // Get user's UTXOs (for VT input)
    const { utxos: userUtxos } = await getUtxosExtract(Address.from_bech32(userAddress), this.blockfrost, {
      minAda: 2_000_000, // Min ADA for transaction
      validateUtxos: false,
    });

    if (userUtxos.length === 0) {
      throw new Error('No UTXOs found in user wallet');
    }

    // Calculate ADA needed for distribution output
    const minAdaForAssets = hasFtDistribution ? BigInt(1_500_000) * BigInt(ftShares.length) : BigInt(0);
    const adaToSend = hasAda ? dynamicShare.adaShare : minAdaForAssets;
    const totalAdaNeeded = adaToSend + BigInt(1_000_000); // Add fee buffer

    // Get treasury UTXOs
    const { utxos: treasuryUtxos } = await getUtxosExtract(
      Address.from_bech32(treasuryWallet.treasury_address),
      this.blockfrost,
      {
        minAda: Number(totalAdaNeeded),
        validateUtxos: false,
      }
    );

    if (treasuryUtxos.length === 0) {
      throw new Error('Insufficient treasury balance for distribution');
    }

    // Build outputs
    const outputs: any[] = [
      // Output 1: Send ADA + FTs to user (VT is burned, not sent to admin)
      {
        address: userAddress,
        lovelace: adaToSend.toString(),
        ...(hasFtDistribution && {
          assets: ftShares
            .filter(ft => BigInt(ft.quantity) > BigInt(0))
            .map(ft => ({
              policyId: ft.policyId,
              assetName: { name: ft.assetId, format: 'hex' },
              quantity: Number(ft.quantity),
            })),
        }),
      },
    ];

    // Combine UTXOs from both user and treasury
    const combinedUtxos = [...userUtxos, ...treasuryUtxos];

    // Build the atomic transaction - burn VT using BurnLp redeemer and distribute ADA/FT
    const buildInput = {
      changeAddress: userAddress, // User gets change from their inputs
      message: `Termination claim: Burn VT and receive distribution`,
      utxos: combinedUtxos,
      outputs,
      scriptInteractions: [
        {
          purpose: 'mint',
          hash: vault.script_hash,
          redeemer: { type: 'json', value: 'BurnLp' },
        },
      ],
      mint: [
        {
          version: 'cip25',
          assetName: { name: vault.asset_vault_name, format: 'hex' },
          policyId: vault.script_hash,
          type: 'plutus',
          quantity: -Number(dynamicShare.userVtBalance), // Negative to burn
          metadata: {},
        },
      ],
      referenceInputs: [
        {
          txHash: vault.last_update_tx_hash,
          index: vault.last_update_tx_index || 0,
        },
      ],
      requiredSigners: [this.adminHash],
      validityInterval: {
        start: true,
        end: true,
      },
      network: this.isMainnet ? 'mainnet' : 'preprod',
    };

    const buildResponse = await this.blockchainService.buildTransaction(buildInput);

    // Create transaction record
    const transaction = await this.transactionsService.createTransaction({
      vault_id: vault.id,
      type: TransactionType.claim,
      userId: userId,
      amount: Number(dynamicShare.userVtBalance),
      metadata: {
        vtAmount: dynamicShare.userVtBalance.toString(),
        adaAmount: hasAda ? dynamicShare.adaShare.toString() : '0',
        ftShares: hasFtDistribution ? ftShares : [],
        treasuryAddress: treasuryWallet.treasury_address,
        // C-2: submit only treasury-signs a tx whose body is exactly the one built here
        txBodyHash: FixedTransaction.from_bytes(Buffer.from(buildResponse.complete, 'hex')).transaction_hash().to_hex(),
        burnOnly: false,
      },
      assets: [],
    });

    // Link transaction to claim
    await this.claimRepository.update(
      { id: claimId },
      {
        distribution_tx_id: transaction.id,
      }
    );

    this.logger.log(
      `Built atomic termination claim transaction for claim ${claimId}: ` +
        `VT: ${dynamicShare.userVtBalance}, ADA: ${hasAda ? dynamicShare.adaShare : 0}, FTs: ${ftShares.length}`
    );

    return {
      transactionId: transaction.id,
      presignedTx: buildResponse.complete,
    };
  }

  /**
   * Submit the atomic termination claim transaction
   * The user has already signed their part (VT inputs)
   * Now we add the treasury KMS signature and submit
   */
  async submitTerminationClaimTransaction(
    params: SubmitTransactionDto,
    userId: string
  ): Promise<{
    success: boolean;
    vtTxHash: string;
    distributionTxHash: string;
    adaReceived: string;
    ftsReceived?: Array<{ policyId: string; assetId: string; quantity: string; name?: string }>;
  }> {
    // Find claim by transaction ID
    const claim = await this.claimRepository.findOne({
      where: {
        distribution_tx_id: params.txId,
        type: ClaimType.TERMINATION,
        status: ClaimStatus.AVAILABLE,
      },
      relations: ['vault', 'vault.treasury_wallet', 'distribution_transaction'],
    });

    if (!claim) {
      throw new NotFoundException('Termination claim transaction not found');
    }
    if (claim.user_id !== userId) {
      throw new ForbiddenException('Claim does not belong to the current user');
    }

    const vault = claim.vault;
    const vaultId = vault.id;
    const transaction = claim.distribution_transaction;

    if (!transaction) {
      throw new Error('No transaction found for claim');
    }

    const txMetadata = transaction.metadata;

    try {
      let txHash: string;

      // Check if this is a burn-only transaction (no distribution)
      if (txMetadata?.burnOnly === true) {
        // Simple burn - just submit the user-signed transaction
        this.logger.log(`Submitting burn-only transaction for claim ${claim.id}`);

        const submitResponse = await this.blockchainService.submitTransaction({
          transaction: params.transaction,
          signatures: params.signatures || [],
        });

        txHash = submitResponse.txHash;
      } else {
        // Get treasury wallet private keys using KMS
        const { privateKey, stakePrivateKey } = await this.treasuryWalletService.getTreasuryWalletPrivateKey(vaultId);

        // Parse the user-signed transaction
        const txToSubmit = FixedTransaction.from_bytes(Buffer.from(params.transaction, 'hex'));

        // C-2: never sign a body other than the one the server built for this claim. The user
        // may only add witnesses; any change to inputs/outputs changes the body hash.
        const expectedBodyHash = txMetadata?.txBodyHash;
        if (!expectedBodyHash || txToSubmit.transaction_hash().to_hex() !== expectedBodyHash) {
          throw new BadRequestException('Transaction does not match the built termination claim');
        }

        // Add treasury wallet signatures
        txToSubmit.sign_and_add_vkey_signature(privateKey);
        txToSubmit.sign_and_add_vkey_signature(stakePrivateKey);

        // Submit the fully signed transaction
        const submitResponse = await this.blockchainService.submitTransaction({
          transaction: txToSubmit.to_hex(),
          signatures: [],
        });

        txHash = submitResponse.txHash;

        this.logger.log(
          `Atomic termination claim transaction submitted for claim ${claim.id}: ${txHash} ` +
            `(VT sent to admin + distribution sent to user in single tx)`
        );
      }

      // Get distribution amounts from transaction metadata
      const adaReceived = txMetadata?.adaAmount || '0';
      const ftsReceived = txMetadata?.ftShares || [];

      // Update transaction with tx hash
      await this.transactionsService.updateTransactionHash(transaction.id, txHash);

      // Mark claim as completed
      await this.claimRepository.update(
        { id: claim.id },
        {
          status: ClaimStatus.CLAIMED,
          amount: String(txMetadata?.vtAmount || '0'),
          lovelace_amount: String(adaReceived),
          metadata: {
            ...claim.metadata,
            completedAt: new Date().toISOString(),
          } as Record<string, any>,
        }
      );

      return {
        success: true,
        vtTxHash: txHash,
        distributionTxHash: txHash, // Same tx for both VT and distribution
        adaReceived,
        ftsReceived: ftsReceived.length > 0 ? ftsReceived : undefined,
      };
    } catch (error: any) {
      // Mark transaction and claim as failed
      await this.transactionsService.updateTransactionStatusById(params.txId, TransactionStatus.failed);
      this.logger.error(`Failed to submit termination claim transaction: ${error.message}`, error.stack);
      throw error;
    }
  }
}
