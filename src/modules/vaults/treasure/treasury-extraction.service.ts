import { BlockFrostAPI } from '@blockfrost/blockfrost-js';
import { Address, FixedTransaction, PrivateKey } from '@emurgo/cardano-serialization-lib-nodejs';
import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';

import { TransactionsService } from '../processing-tx/offchain-tx/transactions.service';
import { BlockchainService } from '../processing-tx/onchain/blockchain.service';
import { getUtxosExtract } from '../processing-tx/onchain/utils/lib';

import { createBlockfrostApi } from '@/common/cardano/blockfrost-api';
import { Asset } from '@/database/asset.entity';
import { Transaction } from '@/database/transaction.entity';
import { Vault } from '@/database/vault.entity';
import { AssetStatus } from '@/types/asset.types';
import { TransactionStatus, TransactionType } from '@/types/transaction.types';

export interface TreasuryExtractionConfig {
  vaultId: string;
  assetIds: string[];
  treasuryAddress: string;
  /** Flag indicating if the extraction is for burning assets
   * If true, no extra ADA output is created for fees
   */
  isBurn: boolean;
  /** Manual flag whether to skip on-chain extraction (for testing) */
  skipOnchain: boolean; // Temprorary flag to skip on-chain extraction (for testing)
}

export interface ExtractionResult {
  success: boolean;
  transactionId: string;
  extractedAssets: Array<{
    assetId: string;
    policyId: string;
    assetName: string;
    contributionTxHash: string;
  }>;
  treasuryAddress: string;
  txHash: string;
}

interface UtxoGroup {
  txHash: string;
  outputIndex: number;
  assets: Asset[];
  lovelace: string;
  assetsToExtract: Array<{
    policyId: string;
    assetName: { name: string; format: 'hex' };
    quantity: number;
  }>;
  /** Everything left in the script UTXO after the selected assets are taken out.
   * Spending the UTXO takes all of its value, so this MUST be paid out explicitly —
   * otherwise it silently ends up in the admin change output. It goes to the treasury too.
   */
  remainderAssets: Array<{
    policyId: string;
    assetName: { name: string; format: 'hex' };
    quantity: number;
  }>;
}

/**
 * Service for extracting assets from vault contributions to treasury wallets
 * Supports both single asset extraction and batch operations
 */
@Injectable()
export class TreasuryExtractionService {
  private readonly logger = new Logger(TreasuryExtractionService.name);
  private readonly adminAddress: string;
  private readonly adminSKey: string;
  private readonly adminHash: string;
  private readonly blockfrost: BlockFrostAPI;
  private readonly isMainnet: boolean;

  constructor(
    @InjectRepository(Asset)
    private readonly assetsRepository: Repository<Asset>,
    @InjectRepository(Vault)
    private readonly vaultRepository: Repository<Vault>,
    @InjectRepository(Transaction)
    private readonly transactionRepository: Repository<Transaction>,
    private readonly configService: ConfigService,
    private readonly transactionsService: TransactionsService,
    private readonly blockchainService: BlockchainService
  ) {
    this.adminAddress = this.configService.get<string>('ADMIN_ADDRESS');
    this.adminSKey = this.configService.get<string>('ADMIN_S_KEY');
    this.adminHash = this.configService.get<string>('ADMIN_KEY_HASH');
    this.isMainnet = this.configService.get<string>('CARDANO_NETWORK') === 'mainnet';

    this.blockfrost = createBlockfrostApi(this.configService);
  }

  async extractAssetsFromVault(config: TreasuryExtractionConfig): Promise<ExtractionResult> {
    // Skip extraction for non-mainnet environments
    if (!this.isMainnet && !config.skipOnchain) {
      this.logger.log(`Skipping asset extraction for vault ${config.vaultId} (non-mainnet environment)`);
      throw new BadRequestException('Treasury extraction is only available on mainnet');
    }

    this.logger.log(`Extracting ${config.assetIds.length} assets from vault ${config.vaultId} to treasury`);

    // 1. Validate vault
    const vault = await this.vaultRepository.findOne({
      where: { id: config.vaultId },
    });

    if (!vault) {
      throw new NotFoundException(`Vault ${config.vaultId} not found`);
    }

    // 2. Get assets to extract
    const assets = await this.assetsRepository.find({
      where:
        config.assetIds.length > 0
          ? {
              id: In(config.assetIds),
              vault: { id: config.vaultId },
              status: AssetStatus.LOCKED,
            }
          : {
              vault: { id: config.vaultId },
              status: AssetStatus.LOCKED,
            },
      relations: ['transaction'],
    });

    if (assets.length === 0) {
      throw new BadRequestException(`No locked assets found for vault ${config.vaultId}`);
    }

    // 3. Get all claim transactions for this vault
    const claimTxs = await this.transactionRepository.find({
      where: {
        vault_id: config.vaultId,
        type: TransactionType.claim,
        status: TransactionStatus.confirmed,
      },
      order: {
        created_at: 'DESC',
      },
    });

    this.logger.log(`Found ${claimTxs.length} claim transactions to check`);

    // 4. Check each claim transaction to see which assets are in which UTXO
    const assetsByTxHash = new Map<string, Asset[]>();

    for (const asset of assets) {
      const assetUnit = `${asset.policy_id}${asset.asset_id}`;
      let foundInClaim = false;

      // Check claim transactions (most recent first)
      for (const claimTx of claimTxs) {
        if (!claimTx.tx_hash) continue;

        try {
          const txUtxos = await this.blockfrost.txsUtxos(claimTx.tx_hash);

          // Check if this asset exists in any output of this claim tx
          const hasAssetInOutput = txUtxos.outputs.some(output => {
            const isAtScript = output.address === vault.contract_address;
            const hasThisAsset = output.amount.some((a: any) => a.unit === assetUnit);
            const notConsumed = !output.consumed_by_tx;

            return isAtScript && hasThisAsset && notConsumed;
          });

          if (hasAssetInOutput) {
            if (!assetsByTxHash.has(claimTx.tx_hash)) {
              assetsByTxHash.set(claimTx.tx_hash, []);
            }
            assetsByTxHash.get(claimTx.tx_hash)!.push(asset);
            foundInClaim = true;
            this.logger.debug(`Asset ${asset.asset_id} found in claim tx ${claimTx.tx_hash}`);
            break; // Found the asset, no need to check other claim txs
          }
        } catch (error) {
          this.logger.warn(`Failed to fetch UTXO for claim tx ${claimTx.tx_hash}: ${error.message}`);
          continue;
        }
      }

      // If not found in any claim tx, check the original contribution tx
      if (!foundInClaim && asset.transaction?.tx_hash) {
        try {
          const contributionTxHash = asset.transaction.tx_hash;
          const txUtxos = await this.blockfrost.txsUtxos(contributionTxHash);

          const hasAssetInOutput = txUtxos.outputs.some(output => {
            const isAtScript = output.address === vault.contract_address;
            const hasThisAsset = output.amount.some((a: any) => a.unit === assetUnit);
            const notConsumed = !output.consumed_by_tx;

            return isAtScript && hasThisAsset && notConsumed;
          });

          if (hasAssetInOutput) {
            if (!assetsByTxHash.has(contributionTxHash)) {
              assetsByTxHash.set(contributionTxHash, []);
            }
            assetsByTxHash.get(contributionTxHash)!.push(asset);
            this.logger.debug(`Asset ${asset.asset_id} found in contribution tx ${contributionTxHash}`);
          } else {
            this.logger.error(`Asset ${asset.asset_id} not found in any UTXO (contribution tx: ${contributionTxHash})`);
          }
        } catch (error) {
          this.logger.warn(`Failed to fetch UTXO for contribution tx: ${error.message}`);
        }
      }
    }

    if (assetsByTxHash.size === 0) {
      throw new NotFoundException('No assets found in any UTXOs');
    }

    // 5. Find each UTXO and prepare extraction data
    const utxoGroups: UtxoGroup[] = [];
    const allExtractedAssets: ExtractionResult['extractedAssets'] = [];

    for (const [txHash, groupAssets] of assetsByTxHash.entries()) {
      this.logger.log(`Processing transaction ${txHash} with ${groupAssets.length} assets`);

      // Get UTXO details from Blockfrost
      const txUtxos = await this.blockfrost.txsUtxos(txHash);

      // A single tx can place the selected assets in SEVERAL script outputs (e.g. one NFT per output).
      // Take every unconsumed script output that holds any of them, not just the first one; otherwise
      // the assets in the other outputs stay in the vault while still being marked EXTRACTED.
      const contributionOutputs = txUtxos.outputs.filter(output => {
        const isAtScript = output.address === vault.contract_address;
        const hasAssets = output.amount.some(a =>
          groupAssets.some(asset => a.unit === `${asset.policy_id}${asset.asset_id}`)
        );
        const notConsumed = !output.consumed_by_tx;

        return isAtScript && hasAssets && notConsumed;
      });

      if (contributionOutputs.length === 0) {
        this.logger.error(
          `UTXO not found for tx ${txHash}. Available outputs:`,
          txUtxos.outputs.map((o, idx) => ({
            index: idx,
            address: o.address.slice(0, 20) + '...',
            assetCount: o.amount.length - 1,
            consumed: !!o.consumed_by_tx,
          }))
        );
        throw new NotFoundException(`Contribution UTXO not found or already consumed in tx ${txHash}`);
      }

      // Assign each selected asset to the first output that actually holds its token unit.
      const unassignedAssets = new Set(groupAssets);

      for (const contributionOutput of contributionOutputs) {
        const outputAssets = groupAssets.filter(
          asset =>
            unassignedAssets.has(asset) &&
            contributionOutput.amount.some((a: any) => a.unit === `${asset.policy_id}${asset.asset_id}`)
        );
        if (outputAssets.length === 0) continue;
        outputAssets.forEach(asset => unassignedAssets.delete(asset));

        // Calculate total quantities we want to extract for each token type FROM OUR SELECTED ASSETS
        const quantitiesToExtract = new Map<string, number>(); // tokenUnit -> total quantity to extract

        for (const asset of outputAssets) {
          const tokenUnit = `${asset.policy_id}${asset.asset_id}`;
          const current = quantitiesToExtract.get(tokenUnit) || 0;
          // IMPORTANT: Parse quantity as number - database stores as decimal/string
          const assetQuantity =
            typeof asset.quantity === 'string' ? parseFloat(asset.quantity) : Number(asset.quantity);
          quantitiesToExtract.set(tokenUnit, current + assetQuantity);
        }

        // Log the aggregated quantities for debugging
        for (const [tokenUnit, totalQty] of quantitiesToExtract) {
          this.logger.log(`Token ${tokenUnit}: Aggregated quantity to extract = ${totalQty}`);
        }

        // Extract only the assets and quantities we want (blockchain aggregates FTs by token unit)
        const assetsToExtract = contributionOutput.amount
          .filter((a: any) => {
            if (a.unit === 'lovelace') return false;
            if (a.unit.endsWith('72656365697074')) return false; // "receipt" in hex
            // Only extract if this token unit is in our selection
            return quantitiesToExtract.has(a.unit);
          })
          .map((a: any) => {
            const quantityInUtxo = parseInt(a.quantity);
            const quantityWeWant = quantitiesToExtract.get(a.unit) || 0;

            // Extract the minimum of what's in UTXO and what we want
            // (usually they should match, but this handles edge cases)
            const quantityToExtract = Math.min(quantityInUtxo, quantityWeWant);

            this.logger.log(
              `Token ${a.unit}: In UTXO ${quantityInUtxo}, We want ${quantityWeWant}, Extracting ${quantityToExtract}`
            );

            return {
              policyId: a.unit.slice(0, 56),
              assetName: {
                name: a.unit.slice(56),
                format: 'hex' as const,
              },
              quantity: quantityToExtract,
            };
          });

        const lovelace = contributionOutput.amount.find((a: any) => a.unit === 'lovelace')?.quantity || '0';

        if (assetsToExtract.length === 0) {
          this.logger.warn(`No extractable assets in UTXO ${txHash}#${contributionOutput.output_index}`);
          continue;
        }

        // Spending the script UTXO takes ALL of its value. Whatever is not in the selection still
        // has to be paid out explicitly, or it leaks into the admin change address.
        const extractedByUnit = new Map<string, number>(
          assetsToExtract.map(a => [`${a.policyId}${a.assetName.name}`, a.quantity])
        );

        const remainderAssets = contributionOutput.amount
          .filter((a: any) => a.unit !== 'lovelace')
          .map((a: any) => ({
            unit: a.unit,
            quantity: parseInt(a.quantity) - (extractedByUnit.get(a.unit) || 0),
          }))
          .filter(a => a.quantity > 0)
          .map(a => ({
            policyId: a.unit.slice(0, 56),
            assetName: {
              name: a.unit.slice(56),
              format: 'hex' as const,
            },
            quantity: a.quantity,
          }));

        if (remainderAssets.length > 0) {
          this.logger.warn(
            `UTXO ${txHash}#${contributionOutput.output_index}: ${remainderAssets.length} token unit(s) were not part of the ` +
              `selection but live in the same UTXO. Spending it takes them too, so they are sent to the treasury ` +
              `instead of leaking into the admin change output: ${remainderAssets
                .map(a => `${a.policyId}${a.assetName.name} x${a.quantity}`)
                .join(', ')}`
          );
        }

        utxoGroups.push({
          txHash,
          outputIndex: contributionOutput.output_index,
          assets: outputAssets,
          lovelace,
          assetsToExtract,
          remainderAssets,
        });

        // Track only the assets whose output is actually spent by this extraction
        outputAssets.forEach(asset => {
          allExtractedAssets.push({
            assetId: asset.id,
            policyId: asset.policy_id,
            assetName: asset.asset_id,
            contributionTxHash: txHash,
          });
        });
      }

      if (unassignedAssets.size > 0) {
        this.logger.error(
          `Tx ${txHash}: ${unassignedAssets.size} selected asset(s) not found in any unconsumed script output, ` +
            `NOT extracted: ${[...unassignedAssets].map(a => a.id).join(', ')}`
        );
      }
    }

    if (utxoGroups.length === 0) {
      throw new BadRequestException('No extractable UTXOs found');
    }

    // 5b. Resolve co-located remainder tokens back to their DB Asset rows.
    // Spending the UTXO moves them to the treasury on-chain even though they weren't
    // explicitly selected, so their DB status must be updated too or DB and chain diverge.
    const remainderUnits = new Set(
      utxoGroups.flatMap(group => group.remainderAssets.map(a => `${a.policyId}${a.assetName.name}`))
    );

    const remainderUnitToAsset = new Map<string, Asset>();
    if (remainderUnits.size > 0) {
      const vaultLockedAssets = await this.assetsRepository.find({
        where: { vault: { id: config.vaultId }, status: AssetStatus.LOCKED },
      });
      for (const asset of vaultLockedAssets) {
        const unit = `${asset.policy_id}${asset.asset_id}`;
        if (remainderUnits.has(unit)) {
          remainderUnitToAsset.set(unit, asset);
        }
      }

      const unmatchedUnits = [...remainderUnits].filter(unit => !remainderUnitToAsset.has(unit));
      if (unmatchedUnits.length > 0) {
        this.logger.warn(
          `Remainder token unit(s) with no matching DB asset row (likely receipt/dust, not tracked): ${unmatchedUnits.join(', ')}`
        );
      }
    }

    const remainderDbAssets = [...remainderUnitToAsset.values()];
    if (remainderDbAssets.length > 0) {
      this.logger.warn(
        `${remainderDbAssets.length} co-located asset(s) not explicitly selected will also move to treasury ` +
          `and be marked EXTRACTED: ${remainderDbAssets.map(a => a.id).join(', ')}`
      );
    }

    for (const group of utxoGroups) {
      for (const remainder of group.remainderAssets) {
        const unit = `${remainder.policyId}${remainder.assetName.name}`;
        const asset = remainderUnitToAsset.get(unit);
        if (asset) {
          allExtractedAssets.push({
            assetId: asset.id,
            policyId: asset.policy_id,
            assetName: asset.asset_id,
            contributionTxHash: group.txHash,
          });
        }
      }
    }

    // 6. Build transaction with multiple script interactions
    const treasuryAddress = config.treasuryAddress || this.adminAddress;

    // Prepare detailed extraction metadata for audit/debugging
    // Build aggregated quantities per token type
    const aggregatedQuantities: Record<string, { tokenUnit: string; quantity: number; tokenName: string }> = {};
    for (const group of utxoGroups) {
      for (const assetToExtract of [...group.assetsToExtract, ...group.remainderAssets]) {
        const tokenUnit = `${assetToExtract.policyId}${assetToExtract.assetName.name}`;
        if (!aggregatedQuantities[tokenUnit]) {
          aggregatedQuantities[tokenUnit] = {
            tokenUnit,
            quantity: 0,
            tokenName: assetToExtract.assetName.name,
          };
        }
        aggregatedQuantities[tokenUnit].quantity += assetToExtract.quantity;
      }
    }

    // Build per-asset extraction details
    const assetExtractionDetails = [
      ...utxoGroups.flatMap(group =>
        group.assets.map(asset => ({
          assetId: asset.id,
          policyId: asset.policy_id,
          assetName: asset.asset_id,
          quantity: parseFloat(String(asset.quantity)),
          sourceUtxo: group.txHash,
        }))
      ),
      ...remainderDbAssets.map(asset => ({
        assetId: asset.id,
        policyId: asset.policy_id,
        assetName: asset.asset_id,
        quantity: parseFloat(String(asset.quantity)),
        sourceUtxo:
          utxoGroups.find(g =>
            g.remainderAssets.some(r => `${r.policyId}${r.assetName.name}` === `${asset.policy_id}${asset.asset_id}`)
          )?.txHash || '',
      })),
    ];

    this.logger.log('=== EXTRACTION SUMMARY ===');
    this.logger.log(`Total assets to extract: ${assetExtractionDetails.length}`);
    for (const [tokenUnit, data] of Object.entries(aggregatedQuantities)) {
      this.logger.log(`Token ${tokenUnit}: Total quantity = ${data.quantity}`);
    }
    this.logger.log('Per-asset breakdown:');
    for (const detail of assetExtractionDetails) {
      this.logger.log(`  Asset ${detail.assetId}: ${detail.quantity} of ${detail.assetName}`);
    }
    this.logger.log('=========================');

    const transaction = await this.transactionsService.createTransaction({
      vault_id: vault.id,
      type: TransactionType.extract,
      assets: [],
      metadata: {
        extractionType: 'treasury',
        utxoCount: utxoGroups.length,
        sourceTransactions: utxoGroups.map(g => g.txHash),
        assetCount: allExtractedAssets.length,
        assetIds: allExtractedAssets.map(a => a.assetId),
        // NEW: Detailed extraction tracking for audit
        aggregatedQuantities: Object.values(aggregatedQuantities),
        assetExtractionDetails,
      },
    });

    // Build script interactions for each UTXO
    const scriptInteractions = utxoGroups.map(group => ({
      purpose: 'spend' as const,
      hash: vault.script_hash,
      outputRef: {
        txHash: group.txHash,
        index: group.outputIndex,
      },
      redeemer: {
        type: 'json' as const,
        value: {
          __variant: 'ExtractAsset',
          __data: {
            vault_token_output_index: null,
          },
        },
      },
    }));

    // The whole content of every spent script UTXO goes to the treasury: the selected assets plus
    // anything else that shared the UTXO. Nothing may fall through to the admin change address.
    const allTokensByUnit = new Map<
      string,
      {
        policyId: string;
        assetName: { name: string; format: 'hex' };
        quantity: number;
      }
    >();
    for (const group of utxoGroups) {
      for (const a of [...group.assetsToExtract, ...group.remainderAssets]) {
        const unit = `${a.policyId}${a.assetName.name}`;
        const existing = allTokensByUnit.get(unit);
        if (existing) {
          existing.quantity += a.quantity;
        } else {
          allTokensByUnit.set(unit, { ...a });
        }
      }
    }
    const allAssetsToExtract = Array.from(allTokensByUnit.values());
    const totalLovelace = utxoGroups.reduce((sum, g) => sum + BigInt(g.lovelace), BigInt(0)).toString();

    const selectedCount = utxoGroups.flatMap(g => g.assetsToExtract).length;
    const remainderCount = utxoGroups.flatMap(g => g.remainderAssets).length;
    this.logger.log(
      `Sending ${allAssetsToExtract.length} token unit(s) to treasury ` +
        `(${selectedCount} selected + ${remainderCount} co-located in the same UTXOs)`
    );

    // Get admin UTXOs for transaction fees
    const { utxos: adminUtxos } = await getUtxosExtract(Address.from_bech32(this.adminAddress), this.blockfrost, {
      minAda: 2_000_000,
    });

    const input = {
      changeAddress: this.adminAddress,
      utxos: adminUtxos,
      message: `Admin extract ${allAssetsToExtract.length} assets from ${utxoGroups.length} UTXOs to treasury`,
      scriptInteractions,
      outputs: [
        {
          address: treasuryAddress,
          lovelace: totalLovelace,
          assets: allAssetsToExtract,
        },
      ],
      requiredSigners: [this.adminHash],
      referenceInputs: [
        {
          txHash: vault.last_update_tx_hash,
          index: 0,
        },
      ],
      validityInterval: {
        start: true,
        end: true,
      },
      network: this.configService.get<string>('CARDANO_NETWORK'),
    };

    if (!config.isBurn) {
      input.outputs.push({
        address: treasuryAddress,
        lovelace: 5_000_000,
      } as any);
    }

    const buildResponse = await this.blockchainService.buildTransaction(input);

    const txToSubmitOnChain = FixedTransaction.from_bytes(Buffer.from(buildResponse.complete, 'hex'));
    txToSubmitOnChain.sign_and_add_vkey_signature(PrivateKey.from_bech32(this.adminSKey));

    const response = await this.blockchainService.submitTransaction({
      transaction: txToSubmitOnChain.to_hex(),
    });

    await this.transactionsService.updateTransactionHash(transaction.id, response.txHash);

    // Update all assets to EXTRACTED status, including co-located remainder assets that
    // were moved to the treasury along with the explicitly selected ones.
    const allAssetIds = [
      ...new Set([...utxoGroups.flatMap(g => g.assets.map(a => a.id)), ...remainderDbAssets.map(a => a.id)]),
    ];
    await this.assetsRepository.update({ id: In(allAssetIds) }, { status: AssetStatus.EXTRACTED });

    this.logger.log(`Successfully extracted ${allAssetIds.length} assets in transaction ${response.txHash}`);

    return {
      success: true,
      transactionId: transaction.id,
      extractedAssets: allExtractedAssets,
      treasuryAddress,
      txHash: response.txHash,
    };
  }
}
