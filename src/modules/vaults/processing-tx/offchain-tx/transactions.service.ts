import { Buffer } from 'node:buffer';

import { BlockFrostAPI } from '@blockfrost/blockfrost-js';
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config/dist/config.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { plainToInstance } from 'class-transformer';
import { AssetOriginType, AssetStatus, AssetType } from 'src/types/asset.types';
import { TransactionStatus, TransactionType } from 'src/types/transaction.types';
import { In, IsNull, Not, Repository } from 'typeorm';

import { TransactionsResponseDto, TransactionsResponseItemsDto } from './dto/transactions-response.dto';

import { acquireLovelaceSql } from '@/common/cardano/acquire-lovelace';
import { createBlockfrostApi } from '@/common/cardano/blockfrost-api';
import { Asset } from '@/database/asset.entity';
import { Proposal } from '@/database/proposal.entity';
import { Transaction } from '@/database/transaction.entity';
import { User } from '@/database/user.entity';
import { Vault } from '@/database/vault.entity';
import { GoogleCloudStorageService } from '@/modules/google_cloud/google_bucket/bucket.service';
import { OpenSeaPricingService } from '@/modules/opensea/opensea-pricing.service';
import { TaptoolsService } from '@/modules/taptools/taptools.service';
import {
  GetTransactionsDto,
  GetTransactionType,
} from '@/modules/vaults/processing-tx/offchain-tx/dto/get-transactions.dto';
import { ProposalStatus, ProposalType } from '@/types/proposal.types';
import { ChainType, VaultStatus } from '@/types/vault.types';
import { normalizeAssetImageSource } from '@/utils/asset-image-source.util';

@Injectable()
export class TransactionsService {
  private readonly logger = new Logger(TransactionsService.name);
  private readonly blockfrost: BlockFrostAPI;

  constructor(
    @InjectRepository(Transaction)
    private readonly transactionRepository: Repository<Transaction>,
    @InjectRepository(Vault)
    private readonly vaultRepository: Repository<Vault>,
    @InjectRepository(Asset)
    private readonly assetRepository: Repository<Asset>,
    @InjectRepository(User)
    private readonly usersRepository: Repository<User>,
    @InjectRepository(Proposal)
    private readonly proposalRepository: Repository<Proposal>,
    private readonly taptoolsService: TaptoolsService,
    private readonly configService: ConfigService,
    private readonly gcsService: GoogleCloudStorageService,
    private readonly eventEmitter: EventEmitter2,
    private readonly openSea: OpenSeaPricingService
  ) {
    this.blockfrost = createBlockfrostApi(this.configService);
  }

  async createTransaction(data: {
    vault_id: string;
    type: TransactionType;
    assets: Asset[];
    /**
     * Smallest units (lovelace / wei). Accepts a decimal string so wei above
     * Number.MAX_SAFE_INTEGER is stored exactly in the decimal(30,0) column —
     * note the entity reads it back via parseFloat, so callers dealing in wei
     * should treat the metadata copy as authoritative.
     */
    amount?: number | string;
    userId?: string;
    fee?: number;
    metadata?: object;
    is_expansion?: boolean;
    expansion_proposal_id?: string;
  }): Promise<Transaction> {
    return this.transactionRepository.save({
      vault_id: data.vault_id,
      type: data.type,
      status: TransactionStatus.created,
      assets: data.assets,
      amount: data.amount as number,
      user_id: data.userId,
      fee: data.fee,
      metadata: data.metadata,
      is_expansion: data.is_expansion || false,
      expansion_proposal_id: data.expansion_proposal_id,
    });
  }

  /**
   * H-2/H-3: the on-chain windows outlive the DB phases and anyone can spend a contribution
   * UTxO to strip its receipt, while the backend only learns about spends it built itself.
   * Before a phase is closed (and periodically while it is open) check every counted Cardano
   * contribution/acquire UTxO on chain. If it was spent by a transaction the backend does not
   * know, it is no longer in the vault: stop counting it (tx -> refunded, assets -> released).
   */
  async reconcileCardanoContributionUtxos(
    vaultId: string
  ): Promise<{ released: Array<{ txId: string; txHash: string; spentBy: string }> }> {
    const released: Array<{ txId: string; txHash: string; spentBy: string }> = [];
    const vault = await this.vaultRepository.findOne({
      where: { id: vaultId },
      select: ['id', 'contract_address', 'script_hash', 'chain_type'],
    });
    if (!vault?.contract_address || !vault.script_hash || vault.chain_type === ChainType.robinhood) {
      return { released };
    }
    const receiptUnit = `${vault.script_hash}${Buffer.from('receipt').toString('hex')}`;

    const txs = await this.transactionRepository.find({
      where: {
        vault_id: vaultId,
        type: In([TransactionType.contribute, TransactionType.acquire]),
        status: In([TransactionStatus.submitted, TransactionStatus.confirmed]),
        tx_hash: Not(IsNull()),
      },
      select: ['id', 'tx_hash'],
    });

    for (const tx of txs) {
      let utxos: Awaited<ReturnType<BlockFrostAPI['txsUtxos']>>;
      try {
        utxos = await this.blockfrost.txsUtxos(tx.tx_hash);
      } catch (error) {
        // Not indexed yet (or Blockfrost hiccup): leave it, the next run re-checks
        this.logger.warn(`[reconcile] ${tx.tx_hash}: ${(error as Error).message}`);
        continue;
      }
      const output = utxos.outputs.find(
        o => o.address === vault.contract_address && o.amount.some(a => a.unit === receiptUnit)
      );
      // No receipt output at the contract: the tx on chain is not a contribution to this vault
      // (e.g. an unrelated tx whose hash got attached to the record), so it never counts.
      const spentBy = output ? (output as { consumed_by_tx?: string | null }).consumed_by_tx : 'no-contract-output';
      if (!spentBy) continue;

      if (output) {
        const knownSpend = await this.transactionRepository.exists({ where: { tx_hash: spentBy } });
        if (knownSpend) continue;
      }

      await this.transactionRepository.update({ id: tx.id }, { status: TransactionStatus.refunded });
      await this.assetRepository
        .createQueryBuilder()
        .update(Asset)
        .set({ status: AssetStatus.RELEASED })
        .where('transaction_id = :txId', { txId: tx.id })
        .andWhere('status IN (:...statuses)', { statuses: [AssetStatus.PENDING, AssetStatus.LOCKED] })
        .execute();
      released.push({ txId: tx.id, txHash: tx.tx_hash, spentBy });
      this.logger.warn(
        `[reconcile] vault ${vaultId}: contribution ${tx.tx_hash} ${output ? `was spent by unknown tx ${spentBy}` : 'has no receipt output at the contract'}; no longer counted`
      );
    }
    return { released };
  }

  async createAssets(txId: string): Promise<{ success: boolean }> {
    const transaction = await this.transactionRepository.findOne({
      where: { id: txId },
    });

    if (!transaction) {
      throw new NotFoundException('Transaction not found');
    }

    // Handle metadata structure:
    // - Contribute: array [...] OR { assets: [...], evmChildTxHashes: [...] }
    // - Acquire: { assets: [...], isExpansion: boolean } OR [...] (legacy)
    let pendingAssets = transaction.metadata || [];
    if (transaction.metadata && !Array.isArray(transaction.metadata)) {
      // Metadata is an object - extract the assets array
      pendingAssets = (transaction.metadata as any).assets || [];
    }

    // If everything is ok, create the actual assets and update transaction status
    const user = await this.usersRepository.findOne({
      where: { id: transaction.user_id },
    });

    if (!user) {
      throw new NotFoundException('User not found for the transaction');
    }

    const assetsToCreate: Partial<Asset>[] = [];

    if (transaction.type === TransactionType.acquire) {
      pendingAssets.forEach(assetItem => {
        const rawType = String(assetItem.type ?? assetItem.asset_type ?? '')
          .trim()
          .toLowerCase();
        const policyId = String(assetItem.policyId ?? assetItem.policy_id ?? '')
          .trim()
          .toLowerCase();
        const assetName = String(assetItem.assetName ?? assetItem.asset_id ?? '')
          .trim()
          .toLowerCase();
        const isNativeEthAddress = policyId === '0x0000000000000000000000000000000000000000';

        // Acquire flow supports only native assets: ADA (Cardano) or ETH (EVM).
        if (rawType && rawType !== AssetType.ADA && rawType !== AssetType.ETH) {
          throw new BadRequestException(
            `Invalid acquire asset type "${rawType}". Acquire supports only "${AssetType.ADA}" or "${AssetType.ETH}".`
          );
        }

        const resolvedType: AssetType =
          rawType === AssetType.ETH || isNativeEthAddress || assetName === 'eth' ? AssetType.ETH : AssetType.ADA;

        assetsToCreate.push({
          transaction,
          vault: { id: transaction.vault_id } as Vault,
          type: resolvedType,
          policy_id: policyId,
          asset_id: assetName || (resolvedType === AssetType.ETH ? 'eth' : ''),
          quantity: assetItem.quantity,
          status: AssetStatus.PENDING,
          origin_type: AssetOriginType.ACQUIRED,
          added_by: user,
        });
      });
    } else if (transaction.type === TransactionType.contribute) {
      // Fetch on-chain metadata for all NFT/FT assets in parallel
      const metadataPromises = pendingAssets.map(async assetItem => {
        if (assetItem.type === AssetType.ADA) {
          return { assetItem, blockfrostMetadata: null };
        }

        // If frontend already provided good metadata with name, use it
        if (assetItem.metadata?.onchainMetadata?.name || assetItem.metadata?.name) {
          return { assetItem, blockfrostMetadata: null };
        }

        // Skip Blockfrost for EVM assets (Blockfrost is Cardano-specific)
        if (assetItem.policyId?.startsWith('0x')) {
          return { assetItem, blockfrostMetadata: null };
        }

        // Otherwise fetch from Blockfrost for Cardano assets
        try {
          const unit = assetItem.policyId + assetItem.assetName;
          const assetInfo = await this.blockfrost.assetsById(unit);
          return { assetItem, blockfrostMetadata: assetInfo };
        } catch (error) {
          this.logger.warn(
            `Failed to fetch metadata for ${assetItem.policyId}${assetItem.assetName}: ${error.message}`
          );
          return { assetItem, blockfrostMetadata: null };
        }
      });

      const metadataResults = await Promise.all(metadataPromises);

      metadataResults.forEach(({ assetItem, blockfrostMetadata }) => {
        // Decode hex asset name to readable string as fallback
        let decodedName: string | null = null;
        try {
          decodedName = assetItem.assetName ? Buffer.from(assetItem.assetName, 'hex').toString('utf8') : null;
        } catch (error) {
          decodedName = assetItem.assetName || null;
        }

        // For FTs, prefer ticker over name. For NFTs, prefer name.
        let finalName: string | null = null;
        if (assetItem.type === AssetType.FT) {
          // FT Priority: ticker > displayName > name > decoded hex
          finalName =
            assetItem.metadata?.ticker ||
            (blockfrostMetadata?.metadata as any)?.ticker ||
            assetItem.displayName ||
            assetItem.metadata?.onchainMetadata?.name ||
            assetItem.metadata?.name ||
            (blockfrostMetadata?.onchain_metadata as any)?.name ||
            (blockfrostMetadata as any)?.asset_name ||
            decodedName ||
            null;
        } else {
          // NFT Priority: displayName > name > decoded hex
          finalName =
            assetItem.displayName ||
            assetItem.metadata?.onchainMetadata?.name ||
            assetItem.metadata?.name ||
            (blockfrostMetadata?.onchain_metadata as any)?.name ||
            (blockfrostMetadata as any)?.asset_name ||
            decodedName ||
            null;
        }

        const rawImage =
          assetItem.image ||
          assetItem.metadata?.image ||
          assetItem.metadata?.files?.[0]?.src ||
          (blockfrostMetadata?.onchain_metadata as any)?.image ||
          assetItem.metadata?.logo ||
          (blockfrostMetadata?.metadata as any)?.logo ||
          null;

        const cleanImage =
          typeof rawImage === 'string' || Array.isArray(rawImage) ? normalizeAssetImageSource(rawImage) : null;

        const finalDescription =
          assetItem.description ||
          assetItem.metadata?.onchainMetadata?.description ||
          assetItem.metadata?.description ||
          (blockfrostMetadata?.onchain_metadata as any)?.description ||
          null;

        // Use prices from frontend if provided, otherwise will be fetched later
        // Prices are stored in the chain's native unit: ADA for Cardano, ETH for EVM (Robinhood).
        const isEvmAsset = String(assetItem.policyId ?? '').startsWith('0x');
        const nativePrice = isEvmAsset ? (assetItem.priceEth ?? null) : assetItem.priceAda;
        const floorPrice = assetItem.type === AssetType.NFT ? nativePrice : null;
        const dexPrice = assetItem.type === AssetType.FT ? nativePrice : null;

        // Get decimals for FT metadata storage
        const decimals =
          assetItem.decimals ??
          assetItem.metadata?.decimals ??
          (blockfrostMetadata?.metadata as any)?.decimals ??
          (assetItem.type === AssetType.FT ? 6 : 0); // Default FTs to 6 decimals, NFTs to 0

        // Frontend already sends raw blockchain quantities (e.g., 3500000 for 3.5 tokens with 6 decimals)
        // No conversion needed - store as-is with decimals metadata for later display
        const rawQuantity = assetItem.quantity;

        assetsToCreate.push({
          transaction,
          vault: { id: transaction.vault_id } as Vault,
          type: assetItem.type,
          policy_id: assetItem.policyId || '',
          asset_id: assetItem.assetName || '', // Default to empty string for EVM ERC20 tokens
          quantity: rawQuantity, // Store raw blockchain quantity
          status: AssetStatus.PENDING,
          origin_type: AssetOriginType.CONTRIBUTED,
          added_by: user,
          image: cleanImage,
          decimals,
          name: finalName,
          description: finalDescription,
          floor_price: floorPrice,
          dex_price: dexPrice,
          last_valuation: floorPrice || dexPrice ? new Date() : null,
        });
      });
    }

    // Bulk insert all assets in a single transaction
    if (assetsToCreate.length > 0) {
      await Promise.allSettled(
        assetsToCreate.map(async asset => {
          // EVM NFTs contributed without an image: take the one OpenSea shows.
          if (!asset.image && asset.type === AssetType.NFT && asset.policy_id?.startsWith('0x') && asset.asset_id) {
            asset.image = await this.openSea.getNftImageUrl(asset.policy_id, asset.asset_id);
          }
          if (asset.image) {
            const fileKey = await this.gcsService.uploadAssetImage(asset.image);

            if (fileKey) {
              asset.image = fileKey;
            }
          }
        })
      );

      await this.assetRepository.save(assetsToCreate);

      // Preserve evmChildTxHashes so the reconciler can find parent transactions for child tx hashes.
      const evmChildTxHashes = (transaction.metadata as any)?.evmChildTxHashes;
      await this.transactionRepository.update(
        { id: transaction.id },
        { metadata: evmChildTxHashes ? { evmChildTxHashes } : null }
      );
    }

    return {
      success: true,
    };
  }

  async getTransaction(txHash: string): Promise<Transaction | null> {
    return this.transactionRepository.findOne({
      where: { tx_hash: txHash },
    });
  }

  async getTransactionById(id: string): Promise<Transaction | null> {
    return this.transactionRepository.findOne({ where: { id } });
  }

  async getContributionTransactions(vaultId?: string): Promise<Transaction[]> {
    const where: any = { type: TransactionType.contribute };
    if (vaultId) {
      where.vault_id = vaultId;
    }

    return this.transactionRepository.find({
      where,
      order: { id: 'DESC' },
      relations: ['assets'],
    });
  }

  async getAcquireTransactions(vaultId?: string): Promise<Transaction[]> {
    const where: any = { type: TransactionType.acquire };
    if (vaultId) {
      where.vault_id = vaultId;
    }

    return this.transactionRepository.find({
      where,
      order: { id: 'DESC' },
      relations: ['vault'],
    });
  }

  async getVaultTransactions(
    vaultId: string,
    status?: TransactionStatus,
    type?: TransactionType
  ): Promise<Transaction[]> {
    const where: any = { vault_id: vaultId };
    if (status) {
      where.status = status;
    }
    if (type) {
      where.type = type;
    }

    return this.transactionRepository.find({
      where,
      order: { id: 'DESC' },
      relations: ['vault', 'assets'],
    });
  }

  /**
   * Get the last update transaction for a vault
   * @param vaultId The ID of the vault
   * @returns The most recent update transaction or null if none found
   */
  async getLastVaultUpdate(vaultId: string): Promise<Transaction | null> {
    const transactions = await this.transactionRepository.find({
      where: {
        vault_id: vaultId,
      },
      order: { id: 'DESC' },
      take: 1,
    });

    return transactions.length > 0 ? transactions[0] : null;
  }

  async getTransactionsBySender(address: string): Promise<Transaction[]> {
    return this.transactionRepository.find({
      where: { utxo_input: address },
      order: { id: 'DESC' },
    });
  }

  /**
   * Wait for a transaction to reach a specific status by polling the database
   * Uses the webhook-updated transaction status instead of polling the blockchain
   *
   * @param transactionId - The internal transaction ID to monitor
   * @param targetStatus - The status to wait for (e.g., TransactionStatus.confirmed)
   * @param maxWaitTime - Maximum time to wait in milliseconds (default: 2 minutes)
   * @param checkInterval - Interval between checks in milliseconds (default: 5 seconds)
   * @returns Promise<boolean> - true if status reached, false if timeout
   */
  async waitForTransactionStatus(
    transactionId: string,
    targetStatus: TransactionStatus,
    maxWaitTime: number = 120000,
    checkInterval: number = 5000,
    shouldWaitPostConfirmation: boolean = false
  ): Promise<boolean> {
    const startTime = Date.now();
    this.logger.log(`Waiting for transaction ${transactionId} to reach status: ${targetStatus}`);

    while (Date.now() - startTime < maxWaitTime) {
      const transaction = await this.transactionRepository.findOne({
        where: { id: transactionId },
        select: ['id', 'status', 'tx_hash'],
      });

      if (!transaction) {
        this.logger.warn(`Transaction ${transactionId} not found in database`);
        return false;
      }

      if (transaction.status === targetStatus) {
        this.logger.log(`Transaction ${transactionId} reached status: ${targetStatus}`);
        if (shouldWaitPostConfirmation) {
          await new Promise(resolve => setTimeout(resolve, 65000)); // Wait additional time to ensure all post-confirmation processing is complete
        }
        return true;
      }

      if (transaction.status === TransactionStatus.failed) {
        this.logger.error(`Transaction ${transactionId} failed`);
        return false;
      }

      if (transaction.status === TransactionStatus.stuck) {
        this.logger.error(`Transaction ${transactionId} is stuck`);
        return false;
      }

      await new Promise(resolve => setTimeout(resolve, checkInterval));
    }

    this.logger.warn(`Transaction ${transactionId} status check timeout after ${maxWaitTime / 1000} seconds`);
    return false;
  }

  async validateTransactionExists(id: string): Promise<Transaction> {
    const transaction = await this.transactionRepository.findOne({
      where: { id },
    });

    if (!transaction) {
      throw new NotFoundException(`Outchain transaction with ID ${id} not found`);
    }

    return transaction;
  }

  async getTransactionsByStatus(status: TransactionStatus): Promise<Transaction[]> {
    return this.transactionRepository.find({
      where: { status },
      order: { id: 'DESC' },
      relations: ['vault'],
    });
  }

  async getTransactionsByReceiver(address: string): Promise<Transaction[]> {
    return this.transactionRepository.find({
      where: { utxo_output: address },
      order: { id: 'DESC' },
    });
  }

  async getByUserId(id: string, query: GetTransactionsDto): Promise<TransactionsResponseDto> {
    const { page, limit, status, period, filter = GetTransactionType.all, order = 'DESC', isExport = false } = query;

    const parsedPage = Number(page);
    const parsedLimit = Number(limit);
    const skip = (parsedPage - 1) * parsedLimit;

    const queryBuilder = this.transactionRepository
      .createQueryBuilder('transaction')
      .leftJoinAndSelect('transaction.vault', 'vault')
      .select([
        'transaction.id',
        'transaction.type',
        'transaction.status',
        'transaction.amount',
        'transaction.metadata',
        'transaction.tx_hash',
        'transaction.is_expansion',
        'transaction.updated_at',
        'transaction.created_at',
        'transaction.vault_id',
        'vault.id',
        'vault.name',
      ])
      .where('transaction.user_id = :id', { id })
      .skip(skip);

    if (!isExport) {
      queryBuilder.take(parsedLimit);
    }

    const baseStatuses = [TransactionStatus.confirmed, TransactionStatus.pending];

    queryBuilder.andWhere('transaction.status IN (:...statuses)', {
      statuses: status ?? baseStatuses,
    });

    switch (filter) {
      case GetTransactionType.all:
        queryBuilder.andWhere('transaction.type IN (:...types)', {
          types: [
            TransactionType.createVault,
            TransactionType.contribute,
            TransactionType.burn,
            TransactionType.acquire,
          ],
        });
        break;
      case GetTransactionType.contribute:
        queryBuilder.andWhere('transaction.type = (:type)', {
          type: TransactionType.contribute,
        });
        break;
      case GetTransactionType.burn:
        queryBuilder.andWhere('transaction.type = (:type)', {
          type: TransactionType.burn,
        });
        break;
      case GetTransactionType.acquire:
        queryBuilder.andWhere('transaction.type = (:type)', {
          type: TransactionType.acquire,
        });
        break;
      case GetTransactionType.createVault:
        queryBuilder.andWhere('transaction.type = (:type)', {
          type: TransactionType.createVault,
        });
        break;
    }

    if (period?.from && period?.to) {
      queryBuilder.andWhere('transaction.created_at BETWEEN :from AND :to', {
        from: new Date(period.from),
        to: new Date(period.to),
      });
    } else if (period?.from) {
      queryBuilder.andWhere('transaction.created_at >= :from', { from: new Date(period.from) });
    } else if (period?.to) {
      queryBuilder.andWhere('transaction.created_at <= :to', { to: new Date(period.to) });
    }

    if (order) {
      queryBuilder.orderBy('transaction.created_at', order);
    }

    const [transactions, total] = await queryBuilder.getManyAndCount();

    const items = plainToInstance(TransactionsResponseItemsDto, transactions, {
      excludeExtraneousValues: true,
    });

    return { items, total, page: parsedPage, limit: parsedLimit };
  }

  /**
   * A client-supplied record id must point at the record built for this action. Without this, any
   * signed tx could be attached to someone's unpaid contribute/acquire record and the webhook would
   * confirm it by hash, locking assets that were never sent.
   */
  async assertSubmittableTransaction(
    id: string,
    expected: { vaultId: string; type: TransactionType; userId?: string }
  ): Promise<void> {
    const tx = await this.transactionRepository.findOne({
      where: { id },
      select: ['id', 'vault_id', 'type', 'user_id', 'status', 'tx_hash'],
    });
    if (!tx || tx.vault_id !== expected.vaultId || tx.type !== expected.type) {
      throw new BadRequestException('Transaction record does not match this action');
    }
    if (expected.userId && tx.user_id && tx.user_id !== expected.userId) {
      throw new ForbiddenException('Transaction record belongs to another user');
    }
    if (tx.tx_hash || ![TransactionStatus.created, TransactionStatus.pending].includes(tx.status)) {
      throw new BadRequestException('Transaction record was already submitted');
    }
  }

  async updateTransactionHash(id: string, txHash: string, metadata?: Record<string, any>): Promise<void> {
    const result = await this.transactionRepository.update(
      { id },
      {
        tx_hash: txHash,
        status: TransactionStatus.submitted,
        metadata,
      }
    );

    if (result.affected === 0) {
      throw new NotFoundException(`Transaction with id ${id} not found`);
    }
  }

  async updateTransactionStatusById(id: string, status: TransactionStatus): Promise<void> {
    const result = await this.transactionRepository.update({ id }, { status });

    if (result.affected === 0) {
      this.logger.warn(`Transaction with id ${id} not found or status unchanged`);
    }
  }

  /**
   * Update transaction status by hash
   * @param txHash Transaction hash
   * @param txIndex Transaction index
   * @param status New transaction status
   * @returns Updated transaction or null if not found
   */
  async updateTransactionStatusByHash(
    txHash: string,
    txIndex: number,
    status: TransactionStatus
  ): Promise<Transaction | null> {
    const transaction = await this.transactionRepository.findOne({
      where: { tx_hash: txHash },
    });

    if (!transaction) {
      this.logger.warn(`Transaction with hash ${txHash} not found during status update`);
      return null;
    }

    // Update transaction status
    transaction.status = status;
    transaction.tx_index = txIndex.toString();

    return this.transactionRepository.save(transaction);
  }

  /**
   * Atomic status flip by hash: updates only when the status differs and returns the row only to the
   * caller that changed it, so concurrent confirmations (webhook + poller, several replicas) run the
   * post-confirmation side effects once. Returns null when not found or already in that status.
   */
  async transitionStatusByHash(
    txHash: string,
    txIndex: number,
    status: TransactionStatus
  ): Promise<Transaction | null> {
    const result = await this.transactionRepository
      .createQueryBuilder()
      .update(Transaction)
      .set({ status, tx_index: txIndex.toString() })
      .where('tx_hash = :txHash', { txHash })
      .andWhere('status <> :status', { status })
      .execute();
    if (!result.affected) return null;
    return this.transactionRepository.findOne({ where: { tx_hash: txHash } });
  }

  /**
   * Lock assets for a confirmed transaction and update vault values
   * Only locks assets that are still pending to prevent double locking
   * Invalidates user wallet cache to ensure they see updated asset list
   * @param transactionId Transaction ID
   * @param assetIds Only these Asset rows of the transaction. EVM passes the row of the on-chain
   *   contribution that just landed, so a row the user listed but never contributed stays PENDING.
   * @returns Number of assets locked
   */
  async lockAssetsForTransaction(transactionId: string, assetIds?: string[]): Promise<number> {
    const transaction = await this.transactionRepository.findOne({
      where: { id: transactionId },
      select: ['id', 'vault_id', 'tx_hash'],
      relations: ['user'],
    });

    if (!transaction) {
      this.logger.warn(`Transaction ${transactionId} not found`);
      return 0;
    }

    if (transaction.user?.address) {
      this.taptoolsService.invalidateWalletCache(transaction.user.address);
    }

    if (assetIds && assetIds.length === 0) return 0;
    const onlyIds = assetIds ? { id: In(assetIds) } : {};

    const assets = await this.assetRepository.find({
      where: {
        ...onlyIds,
        transaction: { id: transaction.id },
        status: AssetStatus.PENDING, // Only lock pending assets
        deleted: false,
      },
    });

    // No assets to lock
    if (assets.length === 0) {
      this.logger.log(`No pending assets found for transaction ${transaction.tx_hash}`);
      return 0;
    }

    const vault: Pick<
      Vault,
      | 'id'
      | 'chain_type'
      | 'acquire_reserve'
      | 'require_reserved_cost_ada'
      | 'require_reserved_cost_usd'
      | 'total_assets_cost_ada'
      | 'total_assets_cost_usd'
      | 'total_acquired_value_ada'
    > = await this.vaultRepository.findOne({
      where: { id: transaction.vault_id },
      select: [
        'id',
        'chain_type',
        'acquire_reserve',
        'require_reserved_cost_ada',
        'require_reserved_cost_usd',
        'total_assets_cost_ada',
        'total_assets_cost_usd',
        'total_acquired_value_ada',
      ],
    });

    if (!vault) {
      this.logger.warn(`Vault ${transaction.vault_id} not found for transaction ${transaction.tx_hash}`);
      return 0;
    }

    this.logger.log(`Locking ${assets.length} assets for transaction ${transaction.tx_hash}`);

    // Bulk update assets to LOCKED status
    const now = new Date();
    await this.assetRepository.update(
      {
        ...onlyIds,
        transaction: { id: transaction.id },
        status: AssetStatus.PENDING,
        deleted: false,
      },
      {
        status: AssetStatus.LOCKED,
        locked_at: now,
        updated_at: now,
      }
    );

    const assetsPrices = await this.taptoolsService.getVaultAssetsSummary(transaction.vault_id);

    await this.vaultRepository.update(vault.id, {
      require_reserved_cost_ada: assetsPrices.totalValueAda * (vault.acquire_reserve * 0.01),
      require_reserved_cost_usd: assetsPrices.totalValueUsd * (vault.acquire_reserve * 0.01),
      total_assets_cost_ada: assetsPrices.totalValueAda,
      total_assets_cost_usd: assetsPrices.totalValueUsd,
      total_assets_cost_eth: assetsPrices.totalValueEth,
      total_acquired_value_ada: assetsPrices.totalAcquiredAda,
    });

    // Update expansion proposal asset count if vault is in expansion
    await this.updateExpansionProposalAssetCount(transaction.vault_id);

    // Update acquire expansion proposal ADA raised if vault is in acquire_expansion
    await this.updateAcquireExpansionAdaRaised(transaction.vault_id);

    return assets.length;
  }

  /**
   * Batch lock assets for multiple transactions
   * More efficient than locking one by one
   * @param transactionIds Array of transaction IDs
   * @returns Total number of assets locked
   */
  async lockAssetsForTransactions(transactionIds: string[]): Promise<number> {
    if (transactionIds.length === 0) {
      return 0;
    }

    const transactions = await this.transactionRepository.find({
      where: { id: In(transactionIds) },
      select: ['id', 'vault_id', 'tx_hash', 'type'],
    });

    if (transactions.length === 0) {
      this.logger.warn(`No transactions found for IDs: ${transactionIds.join(', ')}`);
      return 0;
    }

    let totalLocked = 0;

    // Group transactions by vault for efficient processing
    const transactionsByVault = transactions.reduce(
      (acc, tx) => {
        if (!acc[tx.vault_id]) {
          acc[tx.vault_id] = [];
        }
        acc[tx.vault_id].push(tx);
        return acc;
      },
      {} as Record<string, typeof transactions>
    );

    // Process each vault's transactions
    for (const [vaultId, vaultTransactions] of Object.entries(transactionsByVault)) {
      const txIds = vaultTransactions.map(t => t.id);

      // Bulk lock all pending assets for these transactions
      const result = await this.assetRepository.update(
        {
          transaction: { id: In(txIds) },
          status: AssetStatus.PENDING,
          deleted: false,
        },
        {
          status: AssetStatus.LOCKED,
          locked_at: new Date(),
          updated_at: new Date(),
        }
      );

      const lockedCount = result.affected || 0;
      totalLocked += lockedCount;

      if (lockedCount > 0) {
        this.logger.log(
          `Locked ${lockedCount} assets for ${vaultTransactions.length} transactions in vault ${vaultId}`
        );

        // Update vault values once per vault
        const vault = await this.vaultRepository.findOne({
          where: { id: vaultId },
          select: ['id', 'acquire_reserve'],
        });

        if (vault) {
          const assetsPrices = await this.taptoolsService.getVaultAssetsSummary(vaultId);

          await this.vaultRepository.update(vault.id, {
            require_reserved_cost_ada: assetsPrices.totalValueAda * (vault.acquire_reserve * 0.01),
            require_reserved_cost_usd: assetsPrices.totalValueUsd * (vault.acquire_reserve * 0.01),
            total_assets_cost_ada: assetsPrices.totalValueAda,
            total_assets_cost_usd: assetsPrices.totalValueUsd,
            total_assets_cost_eth: assetsPrices.totalValueEth,
            total_acquired_value_ada: assetsPrices.totalAcquiredAda,
          });

          // Update expansion proposal asset count if vault is in expansion
          await this.updateExpansionProposalAssetCount(vaultId);

          // Update acquire expansion proposal ADA raised if vault is in acquire_expansion
          await this.updateAcquireExpansionAdaRaised(vaultId);
        }
      }
    }

    return totalLocked;
  }

  /**
   * Syncs contribution transactions for a vault by comparing on-chain transactions
   * with the transactions stored in the database
   *
   * @param vaultId The ID of the vault
   * @returns
   */
  async syncVaultTransactions(vaultId: string): Promise<void> {
    const vault = await this.vaultRepository.findOne({
      where: { id: vaultId },
      select: [
        'id',
        'policy_id',
        'contract_address',
        'asset_vault_name',
        'name',
        'script_hash',
        'description',
        'ft_token_img',
        'vault_token_ticker',
      ],
      relations: ['ft_token_img'],
    });

    if (!vault || !vault.contract_address) {
      throw new NotFoundException('Vault not found or missing contract address');
    }

    const vaultHasTxs = await this.transactionRepository.exists({
      where: {
        vault_id: vaultId,
        tx_hash: Not(IsNull()),
        status: Not(TransactionStatus.confirmed),
      },
    });

    if (!vaultHasTxs) {
      return;
    }

    const blockchainTxs = await this.blockfrost.addressesTransactionsAll(vault.contract_address, {
      order: 'asc',
    });

    const filteredTxs = blockchainTxs.filter(tx => tx.block_height != null);

    // If no transactions to process, return early
    if (filteredTxs.length === 0) {
      return;
    }
    const txHashes = filteredTxs.map(tx => tx.tx_hash);

    const dbTxs = await this.transactionRepository.find({
      where: { tx_hash: In(txHashes) },
    });

    // Create lookup map for faster access
    const dbTxMap = new Map(dbTxs.map(tx => [tx.tx_hash, tx]));
    // Collect transactions that need status updates
    const txsToUpdate: { tx_hash: string; tx_index: number }[] = [];

    filteredTxs.map(tx => {
      const dbTx = dbTxMap.get(tx.tx_hash) || null;
      let statusUpdated = false;

      // If transaction exists in DB and status is not confirmed, mark for update
      if (dbTx && dbTx.status !== TransactionStatus.confirmed) {
        // Mark for status update
        txsToUpdate.push({
          tx_hash: tx.tx_hash,
          tx_index: tx.tx_index,
        });

        statusUpdated = true;
      }

      return {
        tx,
        dbTx,
        statusUpdated,
      };
    });

    if (txsToUpdate.length > 0) {
      try {
        for (const tx of txsToUpdate) {
          const transaction = await this.updateTransactionStatusByHash(
            tx.tx_hash,
            tx.tx_index,
            TransactionStatus.confirmed
          );

          if (!transaction) {
            return null;
          }

          if (transaction.type === TransactionType.contribute || transaction.type === TransactionType.acquire) {
            const lockedCount = await this.lockAssetsForTransaction(transaction.id);
            this.logger.log(`Locked ${lockedCount} assets for transaction ${tx.tx_hash}`);
          }
        }
        this.logger.log(`Updated ${txsToUpdate.length} transactions to confirmed status`);
      } catch (error) {
        this.logger.error('Failed to update transaction statuses', error);
      }
    }
  }

  async countConfirmedContributions(vaultId: string): Promise<number> {
    return this.transactionRepository.count({
      where: {
        vault_id: vaultId,
        type: TransactionType.contribute,
        status: TransactionStatus.confirmed,
      },
    });
  }

  private async updateExpansionProposalAssetCount(vaultId: string): Promise<void> {
    try {
      // Check if vault is in expansion status
      const vault: Pick<Vault, 'id' | 'vault_status' | 'expansion_phase_start' | 'chain_type'> =
        await this.vaultRepository.findOne({
          where: { id: vaultId },
          select: ['id', 'vault_status', 'expansion_phase_start', 'chain_type'],
        });

      if (!vault || vault.vault_status !== VaultStatus.expansion) {
        // Not in expansion mode, nothing to update
        return;
      }

      // Find the active expansion proposal
      const expansionProposal = await this.proposalRepository.findOne({
        where: {
          vaultId,
          proposalType: ProposalType.EXPANSION,
          status: ProposalStatus.EXECUTED,
        },
        order: { executionDate: 'DESC' },
      });

      if (!expansionProposal || !expansionProposal.metadata?.expansion) {
        this.logger.warn(`No active expansion proposal found for vault ${vaultId}`);
        return;
      }

      // Count locked expansion assets (contributed during expansion)
      // NFTs counted by record count, FTs use normalized quantity (adjusted for decimals)
      const expansionAssetData = await this.assetRepository
        .createQueryBuilder('asset')
        .select('asset.type', 'assetType')
        .addSelect('COUNT(DISTINCT asset.id)', 'nftCount')
        .addSelect(
          `COALESCE(
            SUM(
              CASE 
                WHEN COALESCE(asset.decimals, 6) > 0 
                THEN asset.quantity / POWER(10, COALESCE(asset.decimals, 6))
                ELSE asset.quantity
              END
            ), 0
          )`,
          'ftQuantity'
        )
        .where('asset.vault_id = :vaultId', { vaultId })
        .andWhere('asset.status = :status', { status: AssetStatus.LOCKED })
        .andWhere('asset.origin_type = :originType', { originType: AssetOriginType.CONTRIBUTED })
        .andWhere('asset.locked_at >= :expansionStart', { expansionStart: vault.expansion_phase_start })
        .groupBy('asset.type')
        .getRawMany();

      const currentAssetCount = expansionAssetData.reduce((total, row) => {
        const quantity = row.assetType === AssetType.NFT ? Number(row.nftCount) : Number(row.ftQuantity);
        return total + quantity;
      }, 0);

      // Update proposal metadata
      expansionProposal.metadata.expansion.currentAssetCount = currentAssetCount;

      await this.proposalRepository.update({ id: expansionProposal.id }, { metadata: expansionProposal.metadata });

      this.logger.log(`Updated expansion asset count for vault ${vaultId}: ${currentAssetCount}`);

      // For EVM vaults: signal closeAssetWindow when asset max is hit so the on-chain
      // asset window closes immediately rather than waiting for the configured duration.
      const assetMax = expansionProposal.metadata.expansion.assetMax;
      if (
        vault.chain_type === ChainType.robinhood &&
        assetMax &&
        !expansionProposal.metadata.expansion.noMax &&
        currentAssetCount >= assetMax
      ) {
        this.logger.log(
          `EVM vault ${vaultId} hit expansion asset max (${currentAssetCount}/${assetMax}) — emitting closeAssetWindow`
        );
        this.eventEmitter.emit('vault.expansion.asset_max_reached', { vaultId });
      }
    } catch (error) {
      this.logger.error(`Failed to update expansion asset count for vault ${vaultId}:`, error);
      // Don't throw - this is a secondary operation that shouldn't fail the main transaction
    }
  }

  /**
   * Update the currentAdaRaised field in acquire expansion proposal metadata
   * Sums all confirmed acquire transactions with isExpansion flag during the expansion phase
   */
  private async updateAcquireExpansionAdaRaised(vaultId: string): Promise<void> {
    try {
      // Check if vault is in acquire_expansion status
      const vault: Pick<Vault, 'id' | 'vault_status' | 'expansion_phase_start' | 'chain_type'> =
        await this.vaultRepository.findOne({
          where: { id: vaultId },
          select: ['id', 'vault_status', 'expansion_phase_start', 'chain_type'],
        });

      // Cardano only: the sum below reads `amount` as Cardano ADA/lovelace. Robinhood amounts are wei, and the EVM
      // flow reads the raise from the contract (`nativeCollected`), so nothing is written for it.
      if (!vault || vault.vault_status !== VaultStatus.acquire_expansion || vault.chain_type === ChainType.robinhood) {
        // Not in acquire expansion mode, nothing to update
        return;
      }

      // Find the active acquire expansion proposal
      const acquireExpansionProposal = await this.proposalRepository.findOne({
        where: {
          vaultId,
          proposalType: ProposalType.ACQUIRE_EXPANSION,
          status: ProposalStatus.EXECUTED,
        },
        order: { executionDate: 'DESC' },
      });

      if (!acquireExpansionProposal || !acquireExpansionProposal.metadata?.acquireExpansion) {
        this.logger.warn(`No active acquire expansion proposal found for vault ${vaultId}`);
        return;
      }

      // Sum all confirmed acquire transactions with isExpansionAcquire flag during the expansion phase
      // Summed in lovelace, the unit of currentAdaRaised / maxAda
      const result = await this.transactionRepository
        .createQueryBuilder('tx')
        .select(`COALESCE(SUM(${acquireLovelaceSql('tx.amount')}), 0)`, 'totalLovelace')
        .where('tx.vault_id = :vaultId', { vaultId })
        .andWhere('tx.type = :type', { type: TransactionType.acquire })
        .andWhere('tx.status = :status', { status: TransactionStatus.confirmed })
        .andWhere('tx.created_at >= :expansionStart', { expansionStart: vault.expansion_phase_start })
        .andWhere('tx.is_expansion = :isExpansion', { isExpansion: true })
        .getRawOne();

      const currentAdaRaisedLovelace = Number(result?.totalLovelace || 0);

      // Update proposal metadata
      acquireExpansionProposal.metadata.acquireExpansion.currentAdaRaised = currentAdaRaisedLovelace;

      await this.proposalRepository.update(
        { id: acquireExpansionProposal.id },
        { metadata: acquireExpansionProposal.metadata }
      );

      this.logger.log(
        `Updated acquire expansion ADA raised for vault ${vaultId}: ${currentAdaRaisedLovelace} lovelace (${(currentAdaRaisedLovelace / 1_000_000).toFixed(2)} ADA)`
      );
    } catch (error) {
      this.logger.error(`Failed to update acquire expansion ADA raised for vault ${vaultId}:`, error);
      // Don't throw - this is a secondary operation that shouldn't fail the main transaction
    }
  }
}
