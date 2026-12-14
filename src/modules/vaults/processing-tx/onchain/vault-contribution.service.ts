import { Buffer } from 'node:buffer';

import { BlockFrostAPI } from '@blockfrost/blockfrost-js';
import { FixedTransaction, PrivateKey, Address } from '@emurgo/cardano-serialization-lib-nodejs';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import Redis from 'ioredis';
import { Repository } from 'typeorm';

import { TransactionsService } from '../offchain-tx/transactions.service';

import { BlockchainService } from './blockchain.service';
import { SubmitTransactionDto } from './dto/transaction.dto';
import { InsufficientAssetsException } from './exceptions/insufficient-assets.exception';
import { UTxOInsufficientException } from './exceptions/utxo-insufficient.exception';
import { UtxoSpentException } from './exceptions/utxo-spent.exception';
import { ValidityIntervalException } from './exceptions/validity-interval.exception';
import { ValueNotConservedException } from './exceptions/value-not-conserved.exception';
import { BuildTransactionParams, TransactionSubmitResponse } from './types/transaction-status.enum';
import { Redeemer } from './types/type';
import { getPaymentKeyHashFromAddress, getUtxosExtract } from './utils/lib';

import { createBlockfrostApi } from '@/common/cardano/blockfrost-api';
import { Asset } from '@/database/asset.entity';
import { Proposal } from '@/database/proposal.entity';
import { Transaction } from '@/database/transaction.entity';
import { Vault } from '@/database/vault.entity';
import { ContributionInput } from '@/modules/distribution/distribution.types';
import { REDIS_CLIENT } from '@/modules/redis/redis.module';
import { sumContributionQuantitiesForLimits } from '@/modules/vaults/phase-management/contribution/contribution-asset.utils';
import { AssetStatus, AssetOriginType, AssetType } from '@/types/asset.types';
import { ProposalStatus, ProposalType } from '@/types/proposal.types';
import { TransactionStatus, TransactionType } from '@/types/transaction.types';
import { VaultStatus } from '@/types/vault.types';

// Acquire and Contribution

// H-1: the body hash of the tx the server built, so submit can refuse any other CBOR
const builtBodyKey = (txId: string): string => `contribution:built-body:${txId}`;

@Injectable()
export class VaultContributionService {
  // Transaction validity duration (how long a built transaction remains valid for signing/submission)
  // Also used as the stale transaction cutoff for contribution limit checks
  private readonly TX_VALIDITY_MINUTES = 120; // 2 hours (default Anvil behavior)

  private readonly logger = new Logger(VaultContributionService.name);
  private readonly adminAddress: string;
  private readonly adminHash: string;
  private readonly adminSKey: string;
  private readonly isMainnet: boolean;

  private blockfrost: BlockFrostAPI;
  constructor(
    @InjectRepository(Vault)
    private readonly vaultsRepository: Repository<Vault>,
    @InjectRepository(Transaction)
    private readonly transactionRepository: Repository<Transaction>,
    @InjectRepository(Asset)
    private readonly assetRepository: Repository<Asset>,
    @InjectRepository(Proposal)
    private readonly proposalRepository: Repository<Proposal>,
    private readonly transactionsService: TransactionsService,
    private readonly configService: ConfigService,
    @Inject(BlockchainService)
    private readonly blockchainService: BlockchainService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis
  ) {
    this.adminAddress = this.configService.get<string>('ADMIN_ADDRESS');
    this.adminHash = this.configService.get<string>('ADMIN_KEY_HASH');
    this.adminSKey = this.configService.get<string>('ADMIN_S_KEY');
    this.isMainnet = this.configService.get<string>('CARDANO_NETWORK') === 'mainnet';
    this.blockfrost = createBlockfrostApi(this.configService);
  }

  async buildContributionTransaction(
    requestParams: BuildTransactionParams,
    userId: string
  ): Promise<{
    presignedTx: string;
  }> {
    let params = requestParams;
    try {
      // Validate that the transaction exists and get its current state
      const transaction = await this.transactionsService.validateTransactionExists(params.txId);
      if (transaction.user_id !== userId) {
        throw new ForbiddenException('Transaction does not belong to the current user');
      }
      // H-1: build exactly what was declared (and is later counted) for this transaction,
      // never the amounts from the build request body.
      params = { ...params, outputs: [{ ...(params.outputs?.[0] ?? {}), assets: this.declaredAssets(transaction) }] };

      // Security check: Verify the changeAddress matches the transaction creator's address
      const transactionWithUser = await this.transactionRepository.findOne({
        where: { id: params.txId },
        relations: ['user'],
        select: {
          id: true,
          user: {
            id: true,
            address: true,
          },
        },
      });

      if (!transactionWithUser?.user?.address) {
        throw new BadRequestException('Transaction user address not found');
      }

      if (transactionWithUser.user.address !== params.changeAddress) {
        this.logger.warn(
          `Address mismatch for transaction ${params.txId}: ` +
            `User address: ${transactionWithUser.user.address}, ` +
            `Change address: ${params.changeAddress}`
        );
        throw new UnauthorizedException(
          'Change address does not match the transaction creator address. ' +
            'Please ensure you are using the correct wallet.'
        );
      }

      const vault = await this.vaultsRepository.findOne({
        where: {
          id: transaction.vault_id,
        },
      });

      if (!vault.last_update_tx_hash) {
        throw new BadRequestException(
          'Vault last update transaction hash not found - vault may not be properly published'
        );
      }

      if (!vault.script_hash) {
        throw new BadRequestException('Vault script hash is missing - vault may not be properly configured');
      }

      // ========== CONCURRENCY CHECK ==========
      // Validate asset limits at build time to prevent race conditions
      // This prevents multiple users from contributing simultaneously and exceeding limits
      await this.validateContributionLimits(transaction, vault);
      // =======================================

      const VAULT_ID = vault.asset_vault_name;
      const CONTRIBUTION_SCRIPT_HASH = vault.script_hash;
      const LAST_UPDATE_TX_HASH = vault.last_update_tx_hash;
      const LAST_UPDATE_TX_INDEX = 0;
      const isAda = params.outputs[0].assets[0].assetName === 'lovelace';

      let quantity = 0;
      let assetsList = [];
      let requiredInputs: string[] = [];
      let allUtxos: string[] = [];

      // Determine what tokens the user is contributing
      if (isAda) {
        // Cardano acquire/contribution API passes lovelace in base units.
        // Do not scale again, otherwise 230 ADA (230_000_000 lovelace)
        // becomes 230_000_000 ADA.
        quantity = Number(params.outputs[0].assets[0].quantity || 0);

        // For ADA contributions, we just need UTXOs with sufficient ADA + minimum for fees
        const { utxos, totalAdaCollected } = await getUtxosExtract(
          Address.from_bech32(params.changeAddress),
          this.blockfrost,
          {
            validateUtxos: false,
            maxUtxos: 200,
          }
        );

        if (totalAdaCollected < quantity + 2_000_000) {
          throw new BadRequestException(
            `Insufficient ADA in UTXOs to cover contribution amount and fees - required: ${(quantity + 2_000_000) / 1_000_000} ADA, available: ${totalAdaCollected / 1_000_000} ADA`
          );
        }
        // For ADA, any UTXO with sufficient balance works
        allUtxos = utxos;
      } else {
        // For NFT/Token contributions, collect all assets in one call
        const targetAssets = params.outputs[0].assets.map(asset => ({
          token: `${asset.policyId}${asset.assetName}`,
          amount: Number(asset.quantity),
        }));

        const { filteredUtxos, requiredInputs: tokenUtxos } = await getUtxosExtract(
          Address.from_bech32(params.changeAddress),
          this.blockfrost,
          {
            targetAssets,
            validateUtxos: false,
            minAda: 1000000,
            filterByAda: 4_000_000,
          }
        );

        // Set required inputs and all available UTXOs
        requiredInputs = tokenUtxos;
        allUtxos = filteredUtxos;

        // Format assets for the transaction output
        assetsList = params.outputs[0].assets.map(asset => ({
          assetName: { name: asset.assetName, format: 'hex' },
          policyId: asset.policyId,
          quantity: asset.quantity,
        }));
      }

      const input: ContributionInput = {
        changeAddress: params.changeAddress,
        message: `${isAda ? `${quantity / 1000000} ADA acquired` : `${params.outputs[0].assets.length} Asset(s) contributed`} to vault`,
        utxos: allUtxos, // All available UTXOs for selection
        mint: [
          {
            version: 'cip25',
            assetName: { name: 'receipt', format: 'utf8' },
            policyId: CONTRIBUTION_SCRIPT_HASH,
            type: 'plutus',
            quantity: 1, // Mint 1 receipt token
            metadata: {},
          },
        ],
        scriptInteractions: [
          {
            purpose: 'mint',
            hash: CONTRIBUTION_SCRIPT_HASH,
            redeemer: {
              type: 'json',
              value: {
                output_index: 0,
                contribution: isAda ? 'Lovelace' : 'Asset',
              } satisfies Redeemer,
            },
          },
        ],
        outputs: [
          {
            address: vault.contract_address,
            lovelace: isAda ? (quantity > 0 ? quantity : 10000000) : undefined,
            assets: isAda
              ? [
                  {
                    assetName: { name: 'receipt', format: 'utf8' },
                    policyId: CONTRIBUTION_SCRIPT_HASH,
                    quantity: 1,
                  },
                ]
              : [
                  {
                    assetName: { name: 'receipt', format: 'utf8' },
                    policyId: CONTRIBUTION_SCRIPT_HASH,
                    quantity: 1,
                  },
                  ...assetsList,
                ],
            datum: {
              type: 'inline',
              value: {
                policy_id: CONTRIBUTION_SCRIPT_HASH,
                asset_name: VAULT_ID,
                owner: params.changeAddress,
              },
              shape: {
                validatorHash: CONTRIBUTION_SCRIPT_HASH,
                purpose: 'spend',
              },
            },
          },
          // Protocol Fee
          ...(transaction.fee > 0
            ? [
                {
                  address: this.adminAddress,
                  lovelace: transaction.fee,
                },
              ]
            : []),
        ],
        requiredSigners: [this.adminHash, getPaymentKeyHashFromAddress(params.changeAddress)],
        requiredInputs, // Add the required inputs here
        referenceInputs: [
          {
            txHash: LAST_UPDATE_TX_HASH,
            index: LAST_UPDATE_TX_INDEX,
          },
        ],
        validityInterval: {
          start: true,
          end: true,
        },
        network: this.isMainnet ? 'mainnet' : 'preprod',
      };

      // Build the transaction using BlockchainService
      const buildResponse = await this.blockchainService.buildTransaction(input);

      // Sign the transaction
      const txToSubmitOnChain = FixedTransaction.from_bytes(Buffer.from(buildResponse.complete, 'hex'));
      txToSubmitOnChain.sign_and_add_vkey_signature(PrivateKey.from_bech32(this.adminSKey));
      await this.redis.set(
        builtBodyKey(params.txId),
        txToSubmitOnChain.transaction_hash().to_hex(),
        'EX',
        (this.TX_VALIDITY_MINUTES + 60) * 60
      );

      return {
        presignedTx: txToSubmitOnChain.to_hex(),
      };
    } catch (error) {
      await this.transactionsService.updateTransactionStatusById(params.txId, TransactionStatus.failed);

      // Handle UTxO Insufficient error - not enough ADA to build transaction
      if (error instanceof UTxOInsufficientException) {
        throw new UTxOInsufficientException(error['requiredLovelace']);
      }

      // Handle insufficient assets error with user-friendly message
      if (error.message && error.message.includes('Insufficient assets found')) {
        // Extract the "Missing: ..." part from the error message
        const missingPart = error.message.replace('Insufficient assets found. ', '');
        throw new InsufficientAssetsException(
          missingPart,
          'You do not have the required assets in your wallet to complete this transaction. ' +
            'Please ensure all selected assets are still in your wallet and try again.'
        );
      }

      throw error;
    }
  }

  /**
   * Submit a signed transaction to the blockchain
   * @param signedTx - Object containing the transaction and signatures
   * @returns Transaction hash
   */
  async submitContributionTransaction(
    signedTx: SubmitTransactionDto,
    userId: string
  ): Promise<TransactionSubmitResponse> {
    if (!signedTx.txId) {
      throw new BadRequestException('Contribution transaction ID is required');
    }

    if (!signedTx.transaction) {
      throw new BadRequestException('Contribution transaction data is required');
    }

    try {
      // ========== CONCURRENCY CHECK (SUBMIT TIME) ==========
      // Extra validation layer: re-check limits at submit time
      // Guards against cases where user built transaction but someone else contributed before they submitted
      const transaction = await this.transactionsService.validateTransactionExists(signedTx.txId);
      if (transaction.user_id !== userId) {
        throw new ForbiddenException('Transaction does not belong to the current user');
      }

      // H-1: only the tx the server built for this record may be submitted, so the
      // amounts written to the DB are the amounts that actually go on chain.
      const expectedBodyHash = await this.redis.get(builtBodyKey(signedTx.txId));
      let submittedBodyHash: string | undefined;
      try {
        submittedBodyHash = FixedTransaction.from_bytes(Buffer.from(signedTx.transaction, 'hex'))
          .transaction_hash()
          .to_hex();
      } catch {
        submittedBodyHash = undefined;
      }
      if (!expectedBodyHash || submittedBodyHash !== expectedBodyHash) {
        throw new BadRequestException('Transaction does not match the one built for this contribution');
      }

      const vault = await this.vaultsRepository.findOne({
        where: { id: transaction.vault_id },
      });

      if (!vault) {
        throw new BadRequestException('Vault not found');
      }

      await this.validateContributionLimits(transaction, vault);
      // =====================================================

      // Submit the transaction using BlockchainService
      const result = await this.blockchainService.submitTransaction({
        transaction: signedTx.transaction,
        signatures: signedTx.signatures || [],
      });

      if (!result.txHash) {
        throw new BadRequestException('No transaction hash returned from blockchain submission');
      }

      await this.transactionsService.createAssets(signedTx.txId);
      await this.transactionsService.updateTransactionHash(signedTx.txId, result.txHash);
      return { txHash: result.txHash };
    } catch (error) {
      this.logger.error('Error submitting transaction', error);
      await this.transactionsService.updateTransactionStatusById(signedTx.txId, TransactionStatus.failed);

      // Re-throw HTTP exceptions as-is (they contain proper status codes and messages)
      if (error instanceof ValidityIntervalException) {
        throw error;
      }

      if (error instanceof UtxoSpentException) {
        // Re-throw the exception with a user-friendly message
        throw new UtxoSpentException(
          error.txHash,
          error.outputIndex,
          'One or more of your wallet UTXOs were already spent in another transaction. ' +
            'Please refresh your wallet and try again.'
        );
      }

      if (error instanceof ValueNotConservedException) {
        // Re-throw the exception with a user-friendly message
        throw new ValueNotConservedException(
          error.supplied,
          error.expected,
          'Transaction value mismatch detected. This is likely a bug in the transaction builder. ' +
            'Please contact support with this transaction ID: ' +
            signedTx.txId
        );
      }

      if (error instanceof ForbiddenException || error instanceof BadRequestException) {
        throw error;
      }

      throw new BadRequestException(`Failed to submit contribution transaction: ${error.message}`);
    }
  }

  /** Assets declared when the transaction record was created, in build-request shape. */
  private declaredAssets(transaction: Transaction): Array<{ policyId: string; assetName: string; quantity: number }> {
    const raw = transaction.metadata;
    const items: any[] = Array.isArray(raw) ? raw : ((raw as any)?.assets ?? []);
    if (!items.length) {
      throw new BadRequestException('Transaction has no declared assets');
    }
    return items.map(item => {
      const isAda =
        String(item.type ?? '').toLowerCase() === 'ada' ||
        item.assetName === 'lovelace' ||
        item.policyId === 'lovelace';
      const quantity = Number(item.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0) {
        throw new BadRequestException('Invalid declared asset quantity');
      }
      return isAda
        ? { policyId: 'lovelace', assetName: 'lovelace', quantity }
        : { policyId: String(item.policyId), assetName: String(item.assetName), quantity };
    });
  }

  /**
   * Validate contribution limits at build time (optimistic concurrency control)
   * Counts confirmed assets + pending transactions to prevent race conditions
   * This is the critical checkpoint that prevents multiple simultaneous contributions from exceeding limits
   *
   * Note: Quantities in metadata are raw blockchain values. For limit checking, we need decimal-adjusted quantities.
   */
  async validateContributionLimits(transaction: Transaction, vault: Vault): Promise<void> {
    // Handle metadata structure for acquire transactions
    // New format: { assets: [...] }
    // Old format: [...] (array directly)
    let contributingAssets = (transaction.metadata as any[]) || [];
    if (transaction.type === TransactionType.acquire && transaction.metadata && !Array.isArray(transaction.metadata)) {
      contributingAssets = (transaction.metadata as any).assets || [];
    }

    const contributingAssetCount = sumContributionQuantitiesForLimits(contributingAssets);

    if (vault.vault_status === VaultStatus.expansion) {
      await this.validateExpansionLimits(transaction.id, transaction.vault_id, contributingAssetCount);
    } else if (vault.vault_status === VaultStatus.contribution) {
      await this.validateNormalContributionLimits(
        transaction.id,
        transaction.vault_id,
        vault.max_contribute_assets,
        contributingAssetCount
      );
    }
  }

  /**
   * Validate limits for normal contribution phase
   */
  private async validateNormalContributionLimits(
    currentTxId: string,
    vaultId: string,
    maxContributeAssets: number,
    contributingAssetCount: number
  ): Promise<void> {
    // Count confirmed assets (convert FT raw quantities to decimal using decimals) - done in SQL for performance
    const confirmedResult = await this.assetRepository
      .createQueryBuilder('asset')
      .select(
        `COALESCE(
          SUM(
            CASE 
              WHEN asset.type = :nftType THEN 1
              WHEN asset.type = :ftType THEN
                CASE 
                  WHEN COALESCE(asset.decimals, 6) > 0 
                  THEN asset.quantity / POWER(10, COALESCE(asset.decimals, 6))
                  ELSE asset.quantity
                END
              ELSE 1
            END
          ), 0
        )`,
        'currentAssetCount'
      )
      .where('asset.vault_id = :vaultId', { vaultId })
      .andWhere('asset.status IN (:...statuses)', {
        statuses: [AssetStatus.PENDING, AssetStatus.LOCKED, AssetStatus.EXTRACTED],
      })
      .andWhere('asset.origin_type = :originType', {
        originType: AssetOriginType.CONTRIBUTED,
      })
      .setParameters({
        nftType: AssetType.NFT,
        ftType: AssetType.FT,
      })
      .getRawOne();

    const currentAssetCount = Number(confirmedResult?.currentAssetCount || 0);

    // Count pending contribution transactions (excluding current transaction)
    // Sum actual quantities from JSON metadata (convert raw to decimal for FTs) - done in SQL for performance
    // Exclude stale "created" transactions older than TX_VALIDITY_MINUTES (matches tx validity interval)
    const staleCutoff = new Date(Date.now() - this.TX_VALIDITY_MINUTES * 60 * 1000);
    const pendingResult = await this.transactionRepository
      .createQueryBuilder('t')
      .select(
        `COALESCE(
          SUM(
            (SELECT SUM(
              CASE 
                WHEN (elem->>'type') = 'nft' THEN 1
                WHEN (elem->>'type') = 'ft' THEN
                  CASE 
                    WHEN COALESCE((elem->>'decimals')::int, 6) > 0 
                    THEN (elem->>'quantity')::numeric / POWER(10, COALESCE((elem->>'decimals')::int, 6))
                    ELSE (elem->>'quantity')::numeric
                  END
                ELSE 1
              END
            )
            FROM jsonb_array_elements(t.metadata) AS elem)
          ), 0
        )`,
        'pendingAssetCount'
      )
      .where('t.vault_id = :vaultId', { vaultId })
      .andWhere('t.id != :currentTxId', { currentTxId })
      .andWhere('t.type = :type', { type: TransactionType.contribute })
      .andWhere('t.status IN (:...statuses)', {
        statuses: [TransactionStatus.created, TransactionStatus.pending],
      })
      .andWhere('(t.status != :createdStatus OR t.created_at > :staleCutoff)', {
        createdStatus: TransactionStatus.created,
        staleCutoff,
      })
      .getRawOne();

    const pendingAssetCount = Number(pendingResult?.pendingAssetCount || 0);

    const totalAssetCount = currentAssetCount + pendingAssetCount;
    const projectedCount = totalAssetCount + contributingAssetCount;

    if (projectedCount > maxContributeAssets) {
      throw new BadRequestException(
        `Cannot build transaction: Adding ${contributingAssetCount} assets would exceed vault capacity. ` +
          `Current: ${currentAssetCount} confirmed + ${pendingAssetCount} pending. Max: ${maxContributeAssets}. ` +
          `Another user may have contributed before you. Please refresh and try again.`
      );
    }
  }

  /**
   * Validate limits for expansion phase
   */
  private async validateExpansionLimits(
    currentTxId: string,
    vaultId: string,
    contributingAssetCount: number
  ): Promise<void> {
    // Get expansion configuration
    const expansionProposal = await this.proposalRepository.findOne({
      where: {
        vaultId,
        proposalType: ProposalType.EXPANSION,
        status: ProposalStatus.EXECUTED,
      },
      order: { executionDate: 'DESC' },
    });

    if (!expansionProposal || !expansionProposal.metadata?.expansion) {
      throw new BadRequestException('No active expansion configuration found');
    }

    const expansionConfig = expansionProposal.metadata.expansion;

    // Skip limit check if noMax is enabled
    if (expansionConfig.noMax || !expansionConfig.assetMax) {
      return;
    }

    // Count confirmed expansion assets (convert raw to decimal for FTs) - done in SQL for performance
    const confirmedResult = await this.assetRepository
      .createQueryBuilder('asset')
      .select(
        `COALESCE(
          SUM(
            CASE 
              WHEN asset.type = :nftType THEN 1
              WHEN asset.type = :ftType THEN
                CASE 
                  WHEN COALESCE(asset.decimals, 6) > 0 
                  THEN asset.quantity / POWER(10, COALESCE(asset.decimals, 6))
                  ELSE asset.quantity
                END
              ELSE 1
            END
          ), 0
        )`,
        'currentAssetCount'
      )
      .innerJoin('asset.transaction', 'tx')
      .where('asset.vault_id = :vaultId', { vaultId })
      .andWhere('asset.status IN (:...statuses)', {
        statuses: [AssetStatus.PENDING, AssetStatus.LOCKED, AssetStatus.EXTRACTED],
      })
      .andWhere('asset.origin_type = :originType', { originType: AssetOriginType.CONTRIBUTED })
      .andWhere('tx.created_at >= (SELECT expansion_phase_start FROM vaults WHERE id = :vaultId)', { vaultId })
      .setParameters({
        nftType: AssetType.NFT,
        ftType: AssetType.FT,
      })
      .getRawOne();

    const currentAssetCount = Number(confirmedResult?.currentAssetCount || 0);

    // Count pending expansion transactions (excluding current transaction)
    // Sum actual quantities from JSON metadata (convert raw to decimal for FTs) - done in SQL for performance
    // Exclude stale "created" transactions older than TX_VALIDITY_MINUTES (matches tx validity interval)
    const staleCutoff = new Date(Date.now() - this.TX_VALIDITY_MINUTES * 60 * 1000);
    const pendingResult = await this.transactionRepository
      .createQueryBuilder('t')
      .select(
        `COALESCE(
          SUM(
            (SELECT SUM(
              CASE 
                WHEN (elem->>'type') = 'nft' THEN 1
                WHEN (elem->>'type') = 'ft' THEN
                  CASE 
                    WHEN COALESCE((elem->>'decimals')::int, 6) > 0 
                    THEN (elem->>'quantity')::numeric / POWER(10, COALESCE((elem->>'decimals')::int, 6))
                    ELSE (elem->>'quantity')::numeric
                  END
                ELSE 1
              END
            )
            FROM jsonb_array_elements(t.metadata) AS elem)
          ), 0
        )`,
        'pendingAssetCount'
      )
      .where('t.vault_id = :vaultId', { vaultId })
      .andWhere('t.id != :currentTxId', { currentTxId })
      .andWhere('t.type = :type', { type: TransactionType.contribute })
      .andWhere('t.status IN (:...statuses)', {
        statuses: [TransactionStatus.created, TransactionStatus.pending],
      })
      .andWhere('(t.status != :createdStatus OR t.created_at > :staleCutoff)', {
        createdStatus: TransactionStatus.created,
        staleCutoff,
      })
      .getRawOne();

    const pendingAssetCount = Number(pendingResult?.pendingAssetCount || 0);

    const totalAssetCount = currentAssetCount + pendingAssetCount;
    const projectedCount = totalAssetCount + contributingAssetCount;

    if (projectedCount > expansionConfig.assetMax) {
      throw new BadRequestException(
        `Cannot build transaction: Adding ${contributingAssetCount} assets would exceed expansion limit. ` +
          `Current: ${currentAssetCount} confirmed + ${pendingAssetCount} pending. Max: ${expansionConfig.assetMax}. ` +
          `Another user may have contributed before you. Please refresh and try again.`
      );
    }
  }
}
