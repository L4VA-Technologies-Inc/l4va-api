import { BadRequestException, Injectable, NotFoundException, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import {
  bigintDecimalAdjustedToNumber,
  getContributionQuantityForLimits,
  normalizeContributionAssets,
  parseFtRawQuantity,
  resolveFtDecimals,
  sumContributionQuantitiesForLimits,
} from './contribution-asset.utils';
import { countAssetsForProtocolFee } from './contribution-fee.utils';
import { ContributeReq } from './dto/contribute.req';

import { Asset } from '@/database/asset.entity';
import { Proposal } from '@/database/proposal.entity';
import { User } from '@/database/user.entity';
import { Vault } from '@/database/vault.entity';
import { SystemSettingsService } from '@/modules/globals/system-settings';
import { TransactionsService } from '@/modules/vaults/processing-tx/offchain-tx/transactions.service';
import { EvmContributionCapsService } from '@/modules/vaults/processing-tx/onchain/evm-contribution-caps.service';
import { AssetStatus, AssetOriginType, AssetType } from '@/types/asset.types';
import { ProposalStatus, ProposalType } from '@/types/proposal.types';
import { TransactionType } from '@/types/transaction.types';
import { ChainType, VaultStatus } from '@/types/vault.types';

// Threshold for logging warnings about large token quantities (decimal-adjusted)
// Set to 1 trillion tokens to catch potentially suspicious contributions
const LARGE_QUANTITY_WARNING_THRESHOLD = 1000000000000; // 1 trillion tokens

@Injectable()
export class ContributionService {
  private readonly logger = new Logger(ContributionService.name);

  constructor(
    @InjectRepository(User)
    private readonly usersRepository: Repository<User>,
    @InjectRepository(Vault)
    private readonly vaultRepository: Repository<Vault>,
    @InjectRepository(Asset)
    private readonly assetRepository: Repository<Asset>,
    @InjectRepository(Proposal)
    private readonly proposalRepository: Repository<Proposal>,
    private readonly transactionsService: TransactionsService,
    private readonly systemSettingsService: SystemSettingsService,
    private readonly evmContributionCaps: EvmContributionCapsService
  ) {}

  async contribute(
    vaultId: string,
    contributeReq: ContributeReq,
    userId: string
  ): Promise<{
    success: boolean;
    message: string;
    vaultId: string;
    txId: string;
  }> {
    // Check contribution kill switch
    if (!this.systemSettingsService.contributionEnabled) {
      throw new BadRequestException(
        'Contributions are temporarily unavailable. Please try again later or contact support if this persists.'
      );
    }

    const normalizedAssets = normalizeContributionAssets(contributeReq.assets);

    const assetsByPolicy = normalizedAssets.reduce(
      (acc, asset) => {
        if (!acc[asset.policyId]) {
          acc[asset.policyId] = [];
        }
        acc[asset.policyId].push(asset);
        return acc;
      },
      {} as Record<string, any[]>
    );

    const requestedPolicyIds = Object.keys(assetsByPolicy);

    const vaultQuery = this.vaultRepository
      .createQueryBuilder('vault')
      .leftJoinAndSelect('vault.owner', 'owner')
      .leftJoinAndSelect('vault.assets_whitelist', 'assets_whitelist')
      .where('vault.id = :vaultId', { vaultId })
      .select([
        'vault.id',
        'vault.vault_status',
        'vault.max_contribute_assets',
        'vault.chain_type',
        'owner.id',
        'assets_whitelist.id',
        'assets_whitelist.policy_id',
        'assets_whitelist.asset_count_cap_max',
      ]);

    const vaultData = await vaultQuery.getOne();

    if (!vaultData) {
      throw new NotFoundException('Vault not found');
    }

    if (
      vaultData.chain_type === ChainType.robinhood &&
      !this.systemSettingsService.evmNftAssetsEnabled &&
      normalizedAssets.some(asset => asset.type === AssetType.NFT)
    ) {
      throw new BadRequestException('NFT contributions are temporarily disabled for this chain.');
    }

    let currentAssetCount = 0;
    let policyCountMap = new Map<string, number>();

    if (vaultData.chain_type === ChainType.robinhood) {
      // EVM: count what the vault holds on-chain plus signatures still usable, not Asset rows
      // (those exist without a contribution, and a cancelled one keeps its row). This is a
      // pre-check; the cap is enforced when the signatures are issued (prepareContribution).
      const usage = await this.evmContributionCaps.currentUsage(vaultId);
      currentAssetCount = usage.total;
      policyCountMap = new Map(
        requestedPolicyIds.map(policyId => [policyId, usage.perAsset.get(policyId.toLowerCase()) ?? 0])
      );
    } else if (requestedPolicyIds.length > 0) {
      // Fetch individual assets to properly convert raw quantities to decimal for FTs
      const existingAssets = await this.assetRepository
        .createQueryBuilder('asset')
        .select('asset.policy_id', 'policyId')
        .addSelect('asset.type', 'assetType')
        .addSelect('asset.quantity', 'rawQuantity')
        .addSelect('asset.decimals', 'decimals')
        .where('asset.vault_id = :vaultId', { vaultId })
        .andWhere('asset.status IN (:...statuses)', {
          statuses: [AssetStatus.PENDING, AssetStatus.LOCKED, AssetStatus.EXTRACTED],
        })
        .andWhere('asset.origin_type = :originType', {
          originType: AssetOriginType.CONTRIBUTED,
        })
        .getRawMany();

      // Calculate decimal-adjusted counts per policy.
      // `asset.rawQuantity` is a base-unit string (numeric(78,0) via
      // ColumnBigintStringTransformer) — parse as bigint so tokens with
      // 18 decimals do not silently overflow Number.MAX_SAFE_INTEGER.
      const policyCountsMap = new Map<string, number>();
      existingAssets.forEach(asset => {
        let decimalQuantity: number;

        if (asset.assetType === AssetType.NFT) {
          decimalQuantity = 1;
        } else {
          const rawStr = asset.rawQuantity != null ? String(asset.rawQuantity).trim() : '0';
          const rawBigInt = rawStr === '' || !/^\d+$/.test(rawStr) ? 0n : BigInt(rawStr);
          const decimals = Number.isInteger(Number(asset.decimals)) ? Number(asset.decimals) : 6;
          decimalQuantity = bigintDecimalAdjustedToNumber(rawBigInt, decimals);
        }

        const currentCount = policyCountsMap.get(asset.policyId) || 0;
        policyCountsMap.set(asset.policyId, currentCount + decimalQuantity);
      });

      // Calculate total asset count across all policies
      currentAssetCount = Array.from(policyCountsMap.values()).reduce((sum, count) => sum + count, 0);

      // Filter to only requested policies
      policyCountMap = new Map(requestedPolicyIds.map(policyId => [policyId, policyCountsMap.get(policyId) || 0]));
    }

    const user = await this.usersRepository.findOne({
      where: { id: userId },
      select: ['id', 'address'],
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // Check if vault is in contribution OR expansion phase
    if (vaultData.vault_status !== VaultStatus.contribution && vaultData.vault_status !== VaultStatus.expansion) {
      throw new BadRequestException('Vault is not accepting contributions');
    }

    // Handle expansion mode contributions
    if (vaultData.vault_status === VaultStatus.expansion) {
      return this.handleExpansionContribution(vaultId, contributeReq, userId);
    }

    const contributionAssetCount = sumContributionQuantitiesForLimits(normalizedAssets);

    // Normal contribution flow - compare decimal-adjusted quantities
    if (currentAssetCount + contributionAssetCount > vaultData.max_contribute_assets) {
      throw new BadRequestException(
        `Adding ${contributionAssetCount} assets would exceed the vault's maximum capacity of ${vaultData.max_contribute_assets}. ` +
          `The vault currently has ${currentAssetCount} assets.`
      );
    }

    // Check contributor whitelist
    if (vaultData.owner.id !== userId) {
      const vaultWithWhitelist = await this.vaultRepository
        .createQueryBuilder('vault')
        .leftJoinAndSelect('vault.contributor_whitelist', 'whitelist')
        .where('vault.id = :vaultId', { vaultId })
        .getOne();

      if (vaultWithWhitelist?.contributor_whitelist?.length > 0) {
        const isWhitelisted = vaultWithWhitelist.contributor_whitelist.some(
          entry => entry.wallet_address?.toLowerCase() === user.address?.toLowerCase()
        );
        if (!isWhitelisted) {
          throw new BadRequestException('User is not in contributor whitelist');
        }
      }
    }

    if (normalizedAssets.length > 0) {
      const invalidAssets: string[] = [];
      const policyExceedsLimit: Array<{
        policyId: string;
        existing: number;
        adding: number;
        max: number;
      }> = [];

      for (const policyId of requestedPolicyIds) {
        // Case-insensitive comparison for EVM addresses (0x...)
        const whitelistedAsset = vaultData.assets_whitelist?.find(
          wa => wa.policy_id.toLowerCase() === policyId.toLowerCase()
        );

        if (!whitelistedAsset) {
          invalidAssets.push(policyId);
          continue;
        }

        const existingPolicyCount = policyCountMap.get(policyId) || 0;
        // Calculate decimal-adjusted quantity for this contribution
        const policyAssetsQuantity = assetsByPolicy[policyId].reduce(
          (total, asset) => total + getContributionQuantityForLimits(asset),
          0
        );

        // Additional safety check: prevent unreasonably large FT quantities.
        // Perform threshold comparisons entirely in bigint base units so raw
        // wei values (up to uint256) are handled without floating-point loss.
        for (const asset of assetsByPolicy[policyId]) {
          if (asset.type === 'ft') {
            const rawQuantity = parseFtRawQuantity(asset);
            const decimals = resolveFtDecimals(asset);
            const warnRawThreshold = BigInt(LARGE_QUANTITY_WARNING_THRESHOLD) * 10n ** BigInt(decimals);
            const rejectRawThreshold = warnRawThreshold * 1000n;

            if (rawQuantity > warnRawThreshold) {
              this.logger.warn(
                `Large quantity contribution detected: raw=${rawQuantity.toString(10)} decimals=${decimals} for policy ${policyId} by user ${userId}`
              );
              if (rawQuantity > rejectRawThreshold) {
                throw new BadRequestException(
                  `Asset quantity ${rawQuantity.toString(10)} (base units) exceeds maximum reasonable value for policy ${policyId}`
                );
              }
            }
          }
        }

        if (
          whitelistedAsset.asset_count_cap_max !== null &&
          Number(whitelistedAsset.asset_count_cap_max) > 0 &&
          existingPolicyCount + policyAssetsQuantity > Number(whitelistedAsset.asset_count_cap_max)
        ) {
          policyExceedsLimit.push({
            policyId,
            existing: existingPolicyCount,
            adding: policyAssetsQuantity,
            max: Number(whitelistedAsset.asset_count_cap_max),
          });
        }
      }

      if (invalidAssets.length > 0) {
        throw new BadRequestException(`Some assets are not in the vault's whitelist: ${invalidAssets.join(', ')}`);
      }

      if (policyExceedsLimit.length > 0) {
        const errorMessages = policyExceedsLimit.map(
          policy =>
            `Policy ${policy.policyId}: has ${policy.existing}, adding ${policy.adding} would exceed max ${policy.max}`
        );
        throw new BadRequestException(`Policy limits exceeded: ${errorMessages.join('; ')}`);
      }
    }

    const feeAssetCount = countAssetsForProtocolFee(normalizedAssets);
    const contributionFee = Math.round(feeAssetCount * this.systemSettingsService.protocolFeePerAsset);

    const transaction = await this.transactionsService.createTransaction({
      vault_id: vaultId,
      type: TransactionType.contribute,
      assets: [],
      userId,
      fee: contributionFee,
      metadata: normalizedAssets,
    });

    return {
      success: true,
      message: 'Contribution request accepted, transaction created',
      vaultId,
      txId: transaction.id,
    };
  }

  /**
   * Handle contribution when vault is in expansion mode
   * Creates transaction only - claims will be created during expansion->locked transition
   */
  private async handleExpansionContribution(
    vaultId: string,
    contributeReq: any,
    userId: string
  ): Promise<{
    success: boolean;
    message: string;
    vaultId: string;
    txId: string;
  }> {
    this.logger.log(`Processing expansion contribution for vault ${vaultId}`);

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
      throw new BadRequestException('No active expansion configuration found');
    }

    const expansionConfig = expansionProposal.metadata.expansion;

    // Validate contributed assets are from whitelisted policies/contracts
    const contributedPolicyIds = [...new Set(contributeReq.assets.map(a => a.policyId))];

    // EVM expansions store allowed contracts in evmAssets; Cardano uses policyIds
    const allowedIds: string[] = expansionConfig.evmAssets?.length
      ? expansionConfig.evmAssets.map((a: { contractAddress: string }) => a.contractAddress.toLowerCase())
      : (expansionConfig.policyIds ?? []);

    const invalidPolicies = contributedPolicyIds.filter(
      policyId => !allowedIds.some(id => id.toLowerCase() === (policyId as string).toLowerCase())
    );

    if (invalidPolicies.length > 0) {
      throw new BadRequestException(
        `Assets from policies [${invalidPolicies.join(', ')}] are not whitelisted for this expansion. ` +
          `Allowed: [${allowedIds.join(', ')}]`
      );
    }

    const normalizedAssets = normalizeContributionAssets(contributeReq.assets);

    // Calculate total asset count for vault limit checks (quantity-based for FTs)
    const contributionAssetCount = sumContributionQuantitiesForLimits(normalizedAssets);

    // Check asset max if configured - count already CONFIRMED contributions
    if (!expansionConfig.noMax && expansionConfig.assetMax) {
      // Count currently locked expansion assets
      // For NFTs: count each as 1
      // For FTs: sum decimal-adjusted quantities (raw quantity / 10^decimals)
      const expansionAssets = await this.assetRepository
        .createQueryBuilder('asset')
        .select('asset.type', 'assetType')
        .addSelect('asset.quantity', 'rawQuantity')
        .addSelect('asset.decimals', 'decimals')
        .innerJoin('asset.transaction', 'tx')
        .where('asset.vault_id = :vaultId', { vaultId })
        .andWhere('asset.status IN (:...statuses)', {
          statuses: [AssetStatus.PENDING, AssetStatus.LOCKED, AssetStatus.EXTRACTED],
        })
        .andWhere('asset.origin_type = :originType', { originType: AssetOriginType.CONTRIBUTED })
        .andWhere('tx.created_at >= (SELECT expansion_phase_start FROM vaults WHERE id = :vaultId)', { vaultId })
        .getRawMany();

      const currentAssetCount = expansionAssets.reduce((total, asset) => {
        if (asset.assetType === AssetType.NFT) {
          return total + 1;
        }
        // FT raw quantities are stored as numeric(78,0) strings — parse as
        // bigint to preserve exact 18-decimal wei values before scaling down.
        const rawStr = asset.rawQuantity != null ? String(asset.rawQuantity).trim() : '0';
        const rawBigInt = rawStr === '' || !/^\d+$/.test(rawStr) ? 0n : BigInt(rawStr);
        const decimals = Number.isInteger(Number(asset.decimals)) ? Number(asset.decimals) : 6;
        return total + bigintDecimalAdjustedToNumber(rawBigInt, decimals);
      }, 0);

      const projectedCount = currentAssetCount + contributionAssetCount;

      if (projectedCount > expansionConfig.assetMax) {
        const availableSlots = Math.max(0, expansionConfig.assetMax - currentAssetCount);
        throw new BadRequestException(
          `This vault can only accept ${availableSlots} more asset${availableSlots !== 1 ? 's' : ''} during expansion. ` +
            `You're trying to contribute ${contributionAssetCount}, but the vault already has ${currentAssetCount} of ${expansionConfig.assetMax} total allowed.`
        );
      }

      this.logger.log(
        `Expansion asset check: ${currentAssetCount} (confirmed + pending) + ${contributionAssetCount} new = ${projectedCount}/${expansionConfig.assetMax}`
      );
    }

    const feeAssetCount = countAssetsForProtocolFee(normalizedAssets);
    const expansionFee = Math.round(feeAssetCount * this.systemSettingsService.protocolFeePerAsset);

    // Create transaction (claims will be created during expansion->locked transition)
    const transaction = await this.transactionsService.createTransaction({
      vault_id: vaultId,
      type: TransactionType.contribute,
      assets: [],
      userId,
      fee: expansionFee,
      metadata: normalizedAssets,
    });

    return {
      success: true,
      message:
        'Expansion contribution request accepted. VT tokens will be calculated and distributed when the expansion phase completes.',
      vaultId,
      txId: transaction.id,
    };
  }
}
