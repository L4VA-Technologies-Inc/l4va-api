import { BlockFrostAPI } from '@blockfrost/blockfrost-js';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Between, DataSource, In, Not, Repository } from 'typeorm';

import { DistributionService, UNFINISHED_BATCH_STATUSES } from './distribution.service';
import { ExecType, MarketplaceActionDto } from './dto/create-proposal.req';
import { DistributionBatch } from './dto/distribution.dto';
import { EvmGovernanceExecutionService, PROPOSAL_WAIT_CODE } from './evm-governance-execution.service';
import { ExpansionService } from './expansion.service';
import { GovernanceRefundService } from './governance-refund.service';
import { ProposalConditionsChangedError } from './proposal-errors';
import { ProposalSchedulerService } from './proposal-scheduler.service';
import { SnapshotService } from './snapshot.service';
import { TerminationService } from './termination.service';
import { VoteCountingService } from './vote-counting.service';
import { totalVotingPower as snapshotVotingPower } from './voting-power.util';

import { createBlockfrostApi } from '@/common/cardano/blockfrost-api';
import { toWholeTokens } from '@/common/cardano/token-units';
import { Asset } from '@/database/asset.entity';
import { AssetsWhitelistEntity } from '@/database/assetsWhitelist.entity';
import { Proposal } from '@/database/proposal.entity';
import { REGULAR_PROPOSALS } from '@/database/proposal.filters';
import { Vault } from '@/database/vault.entity';
import { AlertsService } from '@/modules/alerts/alerts.service';
import { DexHunterService } from '@/modules/dexhunter/dexhunter.service';
import { LpMigrationService } from '@/modules/lp-migration/lp-migration.service';
import { RewardEventProducer } from '@/modules/rewards/services/reward-event-producer.service';
import { AssetsService } from '@/modules/vaults/assets/assets.service';
import { TransactionsService } from '@/modules/vaults/processing-tx/offchain-tx/transactions.service';
import { TreasuryWalletService } from '@/modules/vaults/treasure/treasure-wallet.service';
import { TreasuryExtractionService } from '@/modules/vaults/treasure/treasury-extraction.service';
import { WayUpPricingService } from '@/modules/wayup/wayup-pricing.service';
import { WayUpService } from '@/modules/wayup/wayup.service';
import { AssetOriginType, AssetStatus } from '@/types/asset.types';
import { ProposalStatus, ProposalType } from '@/types/proposal.types';
import { RewardActivityType } from '@/types/rewards.types';
import { TransactionStatus } from '@/types/transaction.types';
import { ChainType, VaultStatus } from '@/types/vault.types';

@Injectable()
export class GovernanceExecutionService {
  private readonly logger = new Logger(GovernanceExecutionService.name);
  private readonly isMainnet: boolean;
  private readonly blockfrost: BlockFrostAPI;
  private readonly BURN_WALLET_TESTNET =
    'addr_test1qzdv6pn0ltar7q3hhgrgts2yqvphxtptr4m3t4xf5lfyx7hc3v9amrnu0cp6zt3vkry03838n2mv9e69g8e70aqktgcsnvkule';
  private readonly BURN_WALLET_MAINNET =
    'addr1qxnk9w6e3azattu87ythnnjt2vmtlskzcld0ptwa924j0znz7v4zyqfqapmueh24l2r8v848mya68nndvjy783m656kq0cxjsn';

  // Retry configuration constants
  private readonly MAX_EXECUTION_RETRIES = 5;
  private readonly RETRY_BACKOFF_MINUTES = 5; // Base backoff time in minutes
  private readonly VOTE_REMINDER_WINDOW_MS: number;

  constructor(
    @InjectRepository(Proposal)
    private readonly proposalRepository: Repository<Proposal>,
    @InjectRepository(Asset)
    private readonly assetRepository: Repository<Asset>,
    @InjectRepository(Vault)
    private readonly vaultRepository: Repository<Vault>,
    @InjectRepository(AssetsWhitelistEntity)
    private readonly assetsWhitelistRepository: Repository<AssetsWhitelistEntity>,
    private readonly eventEmitter: EventEmitter2,
    private readonly assetsService: AssetsService,
    private readonly wayUpService: WayUpService,
    private readonly configService: ConfigService,
    private readonly schedulerService: ProposalSchedulerService,
    private readonly voteCountingService: VoteCountingService,
    private readonly treasuryExtractionService: TreasuryExtractionService,
    private readonly transactionsService: TransactionsService,
    private readonly terminationService: TerminationService,
    private readonly distributionService: DistributionService,
    private readonly dexHunterService: DexHunterService,
    private readonly expansionService: ExpansionService,
    private readonly wayUpPricingService: WayUpPricingService,
    private readonly treasuryWalletService: TreasuryWalletService,
    private readonly governanceRefundService: GovernanceRefundService,
    private readonly rewardEventProducer: RewardEventProducer,
    private readonly snapshotService: SnapshotService,
    private readonly alertsService: AlertsService,
    private readonly evmGovernanceExecutionService: EvmGovernanceExecutionService,
    private readonly lpMigrationService: LpMigrationService,
    private readonly dataSource: DataSource
  ) {
    this.isMainnet = this.configService.get<string>('CARDANO_NETWORK') === 'mainnet';
    this.VOTE_REMINDER_WINDOW_MS = this.isMainnet ? 6 * 60 * 60 * 1000 : 2 * 60 * 1000;
    this.blockfrost = createBlockfrostApi(this.configService);
  }

  async onModuleInit(): Promise<void> {
    // Process any proposals that should have been activated while server was down
    await this.schedulerService.processOverdueActivations(
      proposalId => this.activateProposal(proposalId),
      (proposalId, endDate) =>
        this.schedulerService.scheduleExecution(proposalId, endDate, () => this.processProposal(proposalId))
    );

    // Schedule existing upcoming and active proposals on startup
    await this.schedulerService.restoreSchedules(
      async (proposalId, endDate) => {
        await this.activateProposal(proposalId);
        this.schedulerService.scheduleExecution(proposalId, endDate, () => this.processProposal(proposalId));
        this.scheduleVoteReminderJob(proposalId, endDate);
      },
      proposalId => this.processProposal(proposalId)
    );

    const activeProposals = await this.proposalRepository.find({
      where: { ...REGULAR_PROPOSALS, status: ProposalStatus.ACTIVE },
      select: ['id', 'endDate', 'metadata'],
    });
    for (const proposal of activeProposals) {
      if (!proposal.metadata?.voteReminderSentAt && proposal.endDate) {
        this.scheduleVoteReminderJob(proposal.id, proposal.endDate);
      }
    }
  }

  @OnEvent('proposal.created')
  async handleProposalCreated(payload: {
    proposalId: string;
    startDate: Date;
    endDate: Date;
    status: ProposalStatus;
  }): Promise<void> {
    if (payload.status === ProposalStatus.UPCOMING) {
      this.schedulerService.scheduleActivation(
        payload.proposalId,
        payload.startDate,
        payload.endDate,
        () => this.activateProposal(payload.proposalId),
        () =>
          this.schedulerService.scheduleExecution(payload.proposalId, payload.endDate, () =>
            this.processProposal(payload.proposalId)
          )
      );
    } else if (payload.status === ProposalStatus.ACTIVE) {
      this.schedulerService.scheduleExecution(payload.proposalId, payload.endDate, () =>
        this.processProposal(payload.proposalId)
      );
      this.scheduleVoteReminderJob(payload.proposalId, payload.endDate);

      const activeProposal = await this.proposalRepository.findOne({
        where: { id: payload.proposalId },
        relations: ['vault', 'creator', 'snapshot'],
      });

      if (!activeProposal) {
        this.logger.warn(`Active proposal ${payload.proposalId} not found for start notification`);
        return;
      }

      await this.notifyProposalStarted(activeProposal);
    }
  }

  @OnEvent('proposal.activated')
  async handleProposalActivated(payload: { proposalId: string; endDate: Date }): Promise<void> {
    this.schedulerService.scheduleExecution(payload.proposalId, payload.endDate, () =>
      this.processProposal(payload.proposalId)
    );
    this.scheduleVoteReminderJob(payload.proposalId, payload.endDate);
  }

  /**
   * Handle termination completion event
   * Marks the termination proposal as EXECUTED after all steps are complete
   */
  @OnEvent('proposal.termination.completed')
  async handleTerminationCompleted(payload: { proposalId: string; vaultId: string }): Promise<void> {
    try {
      const proposal = await this.proposalRepository.findOne({
        where: { id: payload.proposalId },
        select: ['id', 'status', 'metadata'],
      });

      if (!proposal) {
        this.logger.warn(`Proposal ${payload.proposalId} not found for termination completion`);
        return;
      }

      // Clear executionError from metadata on successful execution
      const updatedMetadata = { ...proposal.metadata };
      delete updatedMetadata.executionError;

      // Mark proposal as EXECUTED now that all termination steps are complete
      await this.proposalRepository.update(
        { id: payload.proposalId },
        {
          status: ProposalStatus.EXECUTED,
          executionDate: new Date(),
          metadata: updatedMetadata,
        }
      );

      this.logger.log(
        `Proposal ${payload.proposalId}: EXECUTED successfully (termination complete for vault ${payload.vaultId})`
      );
    } catch (error) {
      this.logger.error(
        `Failed to mark termination proposal ${payload.proposalId} as executed: ${error.message}`,
        error.stack
      );
    }
  }

  /**
   * Remind snapshot holders who have not voted yet, shortly before voting ends.
   * Mainnet: last 6 hours. Testnet: last 2 minutes (votes can be as short as 5 minutes).
   * Cron is a fallback; the primary trigger is a one-shot job at window start.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async notifyVoteTimeRunningOut(): Promise<void> {
    const now = new Date();
    const windowEnd = new Date(now.getTime() + this.VOTE_REMINDER_WINDOW_MS);

    const proposals = await this.proposalRepository.find({
      where: {
        ...REGULAR_PROPOSALS,
        status: ProposalStatus.ACTIVE,
        endDate: Between(now, windowEnd),
      },
      relations: ['vault', 'snapshot', 'votes'],
    });

    for (const proposal of proposals) {
      if (proposal.metadata?.voteReminderSentAt) {
        continue;
      }

      try {
        await this.emitVoteTimeRunningOut(proposal);
      } catch (error) {
        this.logger.error(
          `Failed to send vote-running-out notifications for proposal ${proposal.id}: ${error.message}`,
          error.stack
        );
      }
    }
  }

  private async emitVoteTimeRunningOut(proposal: Proposal): Promise<void> {
    const holderIds = await this.snapshotService.getTokenHolderIdsFromSnapshot(proposal.snapshot);
    const votedIds = new Set((proposal.votes || []).map(vote => vote.voterId));
    const nonVoterIds = holderIds.filter(id => !votedIds.has(id));

    await this.proposalRepository.update(
      { id: proposal.id },
      {
        metadata: {
          ...proposal.metadata,
          voteReminderSentAt: new Date().toISOString(),
        },
      }
    );

    if (nonVoterIds.length === 0) {
      this.logger.debug(`Proposal ${proposal.id} vote reminder skipped: all snapshot holders have voted`);
      return;
    }

    this.eventEmitter.emit('governance.vote_time_running_out', {
      vaultId: proposal.vaultId,
      vaultName: proposal.vault?.name || null,
      proposalId: proposal.id,
      proposalName: proposal.title,
      nonVoterIds,
    });

    this.logger.log(
      `Sent vote-running-out notifications for proposal ${proposal.id} to ${nonVoterIds.length} non-voter(s)`
    );
  }

  private scheduleVoteReminderJob(proposalId: string, endDate?: Date): void {
    if (!endDate) {
      return;
    }

    const remindAt = new Date(endDate.getTime() - this.VOTE_REMINDER_WINDOW_MS);
    this.schedulerService.scheduleVoteReminder(proposalId, remindAt, endDate, () =>
      this.sendVoteReminderIfNeeded(proposalId)
    );
  }

  private async sendVoteReminderIfNeeded(proposalId: string): Promise<void> {
    const proposal = await this.proposalRepository.findOne({
      where: { ...REGULAR_PROPOSALS, id: proposalId, status: ProposalStatus.ACTIVE },
      relations: ['vault', 'snapshot', 'votes'],
    });

    if (!proposal || proposal.metadata?.voteReminderSentAt) {
      return;
    }

    await this.emitVoteTimeRunningOut(proposal);
  }

  /**
   * Retry execution of all PASSED proposals with exponential backoff
   * Runs periodically to retry proposals that are in PASSED status but not yet executed
   * Implements retry limits and exponential backoff to prevent indefinite retries
   * Also handles distribution batch retries for DISTRIBUTION proposals
   */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async retryPassedProposals(): Promise<void> {
    try {
      const passedProposals = await this.proposalRepository.find({
        where: { ...REGULAR_PROPOSALS, status: ProposalStatus.PASSED },
        select: ['id'],
      });

      for (const { id } of passedProposals) {
        try {
          // A proposal that is executing right now (first run after the vote, a
          // manual retry, or another replica's cron) is skipped, not run twice.
          const lock = await this.withExecutionLock(id, () => this.retryPassedProposalLocked(id));
          if (!lock.acquired) {
            this.logger.debug(`Proposal ${id} is being executed by another run, retry skipped`);
          }
        } catch (error) {
          this.logger.error(`Error retrying execution for proposal ${id}: ${error.message}`, error.stack);
          // Continue with next proposal - retry count already incremented
        }
      }
    } catch (error) {
      this.logger.error(`Error in retryPassedProposals: ${error.message}`, error.stack);
    }
  }

  /** One retry-cron pass over one proposal. Must only be called while holding its execution lock. */
  private async retryPassedProposalLocked(proposalId: string): Promise<void> {
    // Re-read under the lock: the run that held it may have just finished the
    // proposal or written batch state that the cron's list query predates.
    const proposal = await this.proposalRepository.findOne({
      where: { ...REGULAR_PROPOSALS, id: proposalId, status: ProposalStatus.PASSED },
      select: ['id', 'title', 'vaultId', 'metadata', 'proposalType'],
    });
    if (!proposal) return;

    // DISTRIBUTION proposals with unfinished batches (queued for retry, or sent
    // with an outcome still to be confirmed on chain) are resumed batch by batch.
    // This does not use the proposal retry budget below: in-flight batches must
    // keep being checked until the chain settles them.
    if (proposal.proposalType === ProposalType.DISTRIBUTION && proposal.metadata?.distribution?.batches) {
      const hasUnfinishedBatches = proposal.metadata.distribution.batches.some((b: DistributionBatch) =>
        UNFINISHED_BATCH_STATUSES.includes(b.status)
      );

      if (hasUnfinishedBatches) {
        this.logger.log(`Resuming unfinished distribution batches for proposal ${proposal.id}`);
        const result = await this.distributionService.retryFailedBatches(proposal.id);

        if (result.retriedCount > 0) {
          this.logger.log(
            `Retried ${result.retriedCount} batches for proposal ${proposal.id}: ` +
              `${result.successCount} succeeded, ${result.stillFailedCount} still failed`
          );

          // Check if all batches are now complete
          const status = await this.distributionService.getDistributionStatus(proposal.id);
          if (status.status === 'completed') {
            await this.proposalRepository.update(
              { id: proposal.id },
              { status: ProposalStatus.EXECUTED, executionDate: new Date() }
            );
            this.logger.log(`Distribution proposal ${proposal.id} fully completed, marked as EXECUTED`);
          }
        }
        return; // Skip normal retry logic for distribution proposals with unfinished batches
      }
    }

    // A passed proposal waiting for the vault (an expansion running, VT still to be claimed, …)
    // re-checks every tick without spending its retry budget (see EvmGovernanceExecutionService).
    if (proposal.metadata?.executionError?.errorCode === PROPOSAL_WAIT_CODE) {
      await this.alertIfWaitingTooLong(proposal);
      await this.executePassedProposalLocked(proposal.id);
      return;
    }

    const retryInfo = proposal.metadata?._executionRetry;
    const retryCount = retryInfo?.count || 0;
    const lastRetryAt = retryInfo?.lastAttempt ? new Date(retryInfo.lastAttempt) : null;

    // Check if max retries exceeded. Tell someone once: the proposal stays PASSED and nothing
    // retries it again on its own.
    if (retryCount >= this.MAX_EXECUTION_RETRIES) {
      if (!retryInfo?.alertedAt) {
        await this.proposalRepository.update(
          { id: proposal.id },
          { metadata: { ...proposal.metadata, _executionRetry: { ...retryInfo, alertedAt: new Date().toISOString() } } }
        );
        this.logger.error(
          `Proposal ${proposal.id} (${proposal.proposalType}) gave up after ${retryCount} attempts: ` +
            (proposal.metadata?.executionError?.message ?? 'no error recorded')
        );
        void this.alertsService.sendAlert('proposal_execution_gave_up', {
          proposalId: proposal.id,
          vaultId: proposal.vaultId,
          type: proposal.proposalType,
          title: proposal.title,
          attempts: retryCount,
          error: proposal.metadata?.executionError?.message ?? null,
        });
      }
      return;
    }

    // Calculate exponential backoff: base * 2^retryCount minutes
    const backoffMinutes = this.RETRY_BACKOFF_MINUTES * Math.pow(2, retryCount);
    const nextRetryTime = lastRetryAt ? new Date(lastRetryAt.getTime() + backoffMinutes * 60 * 1000) : new Date(); // First retry, execute immediately

    // Check if enough time has passed since last retry
    if (lastRetryAt && new Date() < nextRetryTime) {
      this.logger.debug(`Proposal ${proposal.id} is in backoff period. Next retry at ${nextRetryTime.toISOString()}`);
      return;
    }

    this.logger.log(
      `Retrying execution for PASSED proposal ${proposal.id} (${proposal.title}) - Attempt ${retryCount + 1}/${this.MAX_EXECUTION_RETRIES}`
    );

    // Update retry tracking in metadata before execution
    const updatedMetadata = {
      ...proposal.metadata,
      _executionRetry: {
        count: retryCount + 1,
        lastAttempt: new Date().toISOString(),
      },
    };

    await this.proposalRepository.update({ id: proposal.id }, { metadata: updatedMetadata });

    // Already holding the lock: call the locked body directly.
    await this.executePassedProposalLocked(proposal.id);
  }

  /** A passed proposal waiting for the vault longer than this gets one Slack alert. */
  private readonly WAITING_ALERT_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

  /**
   * Waiting has no time limit, so a condition that never clears (e.g. VT nobody claims) would
   * hold a proposal forever. Tell someone once when it has waited too long.
   */
  private async alertIfWaitingTooLong(proposal: Proposal): Promise<void> {
    const wait = proposal.metadata?.executionError;
    if (!wait?.waitingSince || wait.waitingAlertedAt) return;
    if (Date.now() - new Date(wait.waitingSince).getTime() < this.WAITING_ALERT_AFTER_MS) return;
    await this.proposalRepository.update(
      { id: proposal.id },
      {
        metadata: {
          ...proposal.metadata,
          executionError: { ...wait, waitingAlertedAt: new Date().toISOString() },
        },
      }
    );
    this.logger.warn(
      `Proposal ${proposal.id} (${proposal.proposalType}) has waited since ${wait.waitingSince}: ${wait.reason}`
    );
    void this.alertsService.sendAlert('proposal_waiting_too_long', {
      proposalId: proposal.id,
      vaultId: proposal.vaultId,
      type: proposal.proposalType,
      title: proposal.title,
      waitingSince: wait.waitingSince,
      reason: wait.reason ?? wait.message,
    });
  }

  async activateProposal(proposalId: string): Promise<void> {
    try {
      const proposal = await this.proposalRepository.findOne({
        where: { ...REGULAR_PROPOSALS, id: proposalId, status: ProposalStatus.UPCOMING },
        relations: ['vault', 'creator', 'snapshot'],
      });

      if (!proposal) {
        this.logger.warn(`Proposal ${proposalId} is not upcoming or doesn't exist`);
        return;
      }

      // Double-check the start time
      if (new Date() >= new Date(proposal.startDate)) {
        // Atomic UPCOMING -> ACTIVE transition: the scheduled job and the overdue
        // fallback can fire at the same moment; only the winner continues.
        const transition = await this.proposalRepository.update(
          { id: proposalId, status: ProposalStatus.UPCOMING },
          { status: ProposalStatus.ACTIVE }
        );
        if (!transition.affected) {
          this.logger.debug(`Proposal ${proposalId} already activated by a concurrent run`);
          return;
        }

        // Emit event for real-time UI updates
        this.eventEmitter.emit('proposal.status.changed', {
          proposalId: proposal.id,
          status: ProposalStatus.ACTIVE,
          previousStatus: ProposalStatus.UPCOMING,
          timestamp: new Date(),
        });

        await this.notifyProposalStarted(proposal);
        this.scheduleVoteReminderJob(proposal.id, proposal.endDate);

        // Index reward event for proposal activation
        // Only ACTIVE proposals count toward governance participation rewards
        // (UPCOMING proposals can still be deleted, so we don't reward them yet)
        // Await for durability, but don't fail the main operation
        try {
          await this.rewardEventProducer.indexEvent({
            walletAddress: proposal.creator.address,
            vaultId: proposal.vault.id,
            eventType: RewardActivityType.GOVERNANCE_PROPOSAL,
            txHash: (proposal.metadata as any)?.paymentTxHash,
            units: 1,
            metadata: {
              proposal_id: proposal.id,
              proposal_type: proposal.proposalType,
            },
            idempotencyKey: `governance_proposal:${proposal.id}`,
          });
        } catch (rewardEventError) {
          // Log but don't throw - main operation already succeeded
          const errorMsg = rewardEventError instanceof Error ? rewardEventError.message : String(rewardEventError);
          const errorStack = rewardEventError instanceof Error ? rewardEventError.stack : undefined;
          this.logger.error(
            `Proposal ${proposalId} activated successfully, but reward event indexing failed: ${errorMsg}`,
            errorStack
          );
        }

        this.logger.log(`Proposal ${proposalId} activated successfully`);
      }
    } catch (error) {
      this.logger.error(`Error activating proposal ${proposalId}: ${error.message}`, error.stack);
      throw error;
    }
  }

  private async notifyProposalStarted(proposal: Proposal): Promise<void> {
    const tokenHolderIds = await this.snapshotService.getTokenHolderIdsFromSnapshot(proposal.snapshot);
    if (tokenHolderIds.length === 0) {
      this.logger.debug(`Proposal ${proposal.id} activated but no token holders were found to notify`);
      return;
    }

    this.eventEmitter.emit('proposal.started', {
      address: proposal.creator?.address,
      vaultId: proposal.vaultId,
      vaultName: proposal.vault?.name,
      proposalId: proposal.id,
      proposalName: proposal.title,
      creatorId: proposal.creatorId,
      tokenHolderIds,
    });
  }

  async processProposal(proposalId: string): Promise<void> {
    try {
      const proposal = await this.proposalRepository
        .createQueryBuilder('proposal')
        .leftJoinAndSelect('proposal.vault', 'vault')
        .leftJoinAndSelect('vault.owner', 'owner')
        .leftJoinAndSelect('vault.treasury_wallet', 'treasury_wallet')
        .leftJoinAndSelect('proposal.votes', 'votes')
        .leftJoinAndSelect('proposal.snapshot', 'snapshot')
        .where('proposal.id = :proposalId', { proposalId })
        .andWhere('proposal.status = :status', { status: ProposalStatus.ACTIVE })
        .andWhere(REGULAR_PROPOSALS)
        .select([
          'proposal.id',
          'proposal.vaultId',
          'proposal.snapshotId',
          'proposal.status',
          'proposal.proposalType',
          'proposal.metadata',
          'proposal.title',
          'proposal.creatorId',
          'vault.id',
          'vault.name',
          'vault.execution_threshold',
          'vault.cosigning_threshold',
          'treasury_wallet.treasury_address',
          'owner.address',
          'votes.voteWeight',
          'votes.vote',
          'snapshot.addressBalances',
          'snapshot.lpBalances',
        ])
        .getOne();

      if (!proposal || !proposal.vault || !proposal.votes) {
        this.logger.warn(`Proposal ${proposalId} is not active or doesn't exist`);
        return;
      }

      const executionThreshold = proposal.vault.execution_threshold;
      const participationThreshold = proposal.vault.cosigning_threshold || 0;

      // Calculate total voting power from snapshot
      const totalVotingPower = proposal.snapshot ? snapshotVotingPower(proposal.snapshot) : BigInt(0);

      // Use vote counting service to calculate results with both thresholds
      const voteResult = this.voteCountingService.calculateResult(
        proposal.votes,
        executionThreshold,
        participationThreshold,
        totalVotingPower > BigInt(0) ? totalVotingPower : undefined
      );
      const isSuccessful = voteResult.isSuccessful;
      const isTied =
        !isSuccessful &&
        voteResult.yesVotes === BigInt(0) &&
        voteResult.noVotes === BigInt(0) &&
        voteResult.abstainVotes > BigInt(0);

      const tokenHolderIds = await this.snapshotService.getTokenHolderIdsFromSnapshot(proposal.snapshot);

      // If proposal is not successful, move to REJECTED
      if (!isSuccessful) {
        await this.proposalRepository.update({ id: proposalId }, { status: ProposalStatus.REJECTED });

        // Refund governance fee back to proposal owner if it was paid.
        await this.governanceRefundService.refundProposalCreationFeeIfNeeded(proposalId, {
          throwOnFailure: false,
        });

        this.eventEmitter.emit('proposal.rejected', {
          address: proposal.vault?.owner?.address || null,
          vaultId: proposal.vaultId,
          vaultName: proposal.vault?.name || null,
          proposalId: proposal.id,
          proposalName: proposal.title,
          creatorId: proposal.creatorId,
          tokenHolderIds,
        });

        const rejectionReason = isTied
          ? 'all votes abstained (tie)'
          : !voteResult.meetsParticipationThreshold
            ? `participation ${voteResult.participationPercent.toFixed(2)}% < required ${participationThreshold}%`
            : `yes votes ${voteResult.yesVotePercent.toFixed(2)}% < threshold ${executionThreshold}%`;

        this.logger.log(`Proposal ${proposal.id}: REJECTED (${rejectionReason})`);
        return;
      }

      // Proposal vote is successful, move to PASSED status (ready for execution)
      // Reset retry counter in metadata when first moving to PASSED status
      const updatedMetadata = {
        ...proposal.metadata,
        _executionRetry: {
          count: 0,
          lastAttempt: null,
        },
      };

      // Conditional on ACTIVE: two schedules can fire processProposal for the same
      // proposal, and only one of them may move it to PASSED and execute it.
      const transition = await this.proposalRepository.update(
        { id: proposalId, status: ProposalStatus.ACTIVE },
        { status: ProposalStatus.PASSED, metadata: updatedMetadata }
      );
      if (!transition.affected) {
        this.logger.warn(`Proposal ${proposal.id}: already moved out of ACTIVE by another run, not executing`);
        return;
      }

      this.logger.log(
        `Proposal ${proposal.id}: PASSED (participation: ${voteResult.participationPercent.toFixed(2)}%, yes votes: ${voteResult.yesVotePercent.toFixed(2)}%, thresholds: ${participationThreshold}%/${executionThreshold}%)`
      );

      if (proposal.proposalType === ProposalType.TERMINATION) {
        await this.closeOtherProposalsAfterTermination(proposal.vaultId, proposal.id);
      }

      // Immediately trigger execution
      await this.executePassedProposal(proposalId);
    } catch (error) {
      this.logger.error(`Error processing proposal ${proposalId}: ${error.message}`, error.stack);
      throw error;
    }
  }

  /**
   * A passed termination ends the vault, so nothing else can still be voted on or started:
   * every other UPCOMING / ACTIVE proposal of the vault is closed as REJECTED and its creation
   * fee refunded, the same as a normal rejection. PASSED proposals already being executed are left alone.
   */
  private async closeOtherProposalsAfterTermination(vaultId: string, terminationProposalId: string): Promise<void> {
    try {
      const open = await this.proposalRepository.find({
        where: {
          vaultId,
          id: Not(terminationProposalId),
          // PASSED too: a passed-but-unexecuted proposal (e.g. a distribution waiting for a retry)
          // would otherwise still run, and could reserve the funds termination needs.
          status: In([ProposalStatus.UPCOMING, ProposalStatus.ACTIVE, ProposalStatus.PASSED]),
        },
        select: ['id', 'metadata'],
      });

      for (const other of open) {
        const result = await this.proposalRepository
          .createQueryBuilder()
          .update(Proposal)
          .set({
            status: ProposalStatus.REJECTED,
            metadata: {
              ...other.metadata,
              // Shown in the proposal list, so holders see why the vote ended early.
              executionError: {
                message: `Closed: termination proposal ${terminationProposalId} passed.`,
                timestamp: new Date().toISOString(),
                errorCode: 'CLOSED_BY_TERMINATION',
                userFriendlyMessage: 'Closed because the vault termination proposal passed.',
              },
            },
          })
          .where('id = :id AND status IN (:...statuses)', {
            id: other.id,
            statuses: [ProposalStatus.UPCOMING, ProposalStatus.ACTIVE, ProposalStatus.PASSED],
          })
          .execute();
        if (!result.affected) continue;

        await this.governanceRefundService.refundProposalCreationFeeIfNeeded(other.id, { throwOnFailure: false });
        this.logger.log(`Proposal ${other.id}: REJECTED (vault terminated by proposal ${terminationProposalId})`);
      }
    } catch (error) {
      // The termination itself must still execute even if this cleanup fails.
      this.logger.error(
        `Failed to close other proposals after termination ${terminationProposalId}: ${error.message}`,
        error.stack
      );
    }
  }

  /**
   * Runs `fn` while holding a Postgres session advisory lock for this proposal,
   * or returns `{ acquired: false }` at once if another run holds it.
   *
   * Executing a proposal moves money (treasury payouts, swaps, LP exits), and it
   * is triggered from more than one place: right after the vote passes, from
   * the retry cron, and from manual retry endpoints. Without this lock two of
   * them could execute the same proposal at the same time. The lock lives in
   * Postgres, so it holds across API replicas and is released by the server if
   * the process dies mid-execution.
   */
  private async withExecutionLock<T>(
    proposalId: string,
    fn: () => Promise<T>
  ): Promise<{ acquired: false } | { acquired: true; result: T }> {
    const key = `proposal-execution:${proposalId}`;
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    try {
      const [{ locked }] = await runner.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [key]);
      if (!locked) return { acquired: false };
      try {
        return { acquired: true, result: await fn() };
      } finally {
        await runner.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]).catch(error => {
          this.logger.error(`Failed to release execution lock for proposal ${proposalId}: ${error.message}`);
        });
      }
    } finally {
      await runner.release();
    }
  }

  /**
   * Execute a PASSED proposal. Skips (does nothing) if another run is already
   * executing it; the status is re-read under the lock, so a proposal that
   * another run has just finished is not executed again.
   */
  async executePassedProposal(proposalId: string): Promise<void> {
    const lock = await this.withExecutionLock(proposalId, () => this.executePassedProposalLocked(proposalId));
    if (!lock.acquired) {
      this.logger.log(`Proposal ${proposalId} is already being executed by another run, skipping`);
    }
  }

  /** Must only be called while holding {@link withExecutionLock} for this proposal. */
  private async executePassedProposalLocked(proposalId: string): Promise<void> {
    let proposal: Proposal | null = null;

    try {
      proposal = await this.proposalRepository
        .createQueryBuilder('proposal')
        .leftJoinAndSelect('proposal.vault', 'vault')
        .leftJoinAndSelect('vault.owner', 'owner')
        .leftJoinAndSelect('vault.treasury_wallet', 'treasury_wallet')
        .leftJoinAndSelect('proposal.snapshot', 'snapshot')
        .where('proposal.id = :proposalId', { proposalId })
        .andWhere('proposal.status = :status', { status: ProposalStatus.PASSED })
        .andWhere(REGULAR_PROPOSALS)
        .select([
          'proposal.id',
          'proposal.vaultId',
          'proposal.snapshotId',
          'proposal.status',
          'proposal.proposalType',
          'proposal.metadata',
          'proposal.title',
          'proposal.creatorId',
          'vault.id',
          'vault.name',
          'treasury_wallet.treasury_address',
          'owner.address',
          'snapshot.addressBalances',
          'snapshot.lpBalances',
        ])
        .getOne();

      if (!proposal) {
        this.logger.warn(`Proposal ${proposalId} is not in PASSED status or doesn't exist`);
        return;
      }

      const tokenHolderIds = await this.snapshotService.getTokenHolderIdsFromSnapshot(proposal.snapshot);

      // Execute proposal actions
      const executed = await this.executeProposalActions(proposal);

      if (executed) {
        // Clear executionError from metadata on successful execution. Re-read the row first:
        // execution writes its own results into metadata (e.g. `evmDistribution` with the
        // openDistribution tx hash), and the in-memory copy predates them.
        const fresh = await this.proposalRepository.findOne({ where: { id: proposalId } });
        const updatedMetadata = { ...(fresh?.metadata ?? proposal.metadata) };
        delete updatedMetadata.executionError;

        await this.proposalRepository.update(
          { id: proposalId },
          {
            status: ProposalStatus.EXECUTED,
            executionDate: new Date(),
            metadata: updatedMetadata,
          }
        );

        this.eventEmitter.emit('proposal.executed', {
          address: proposal.vault?.owner?.address || null,
          vaultId: proposal.vaultId,
          vaultName: proposal.vault?.name || null,
          proposalId: proposal.id,
          proposalName: proposal.title,
          creatorId: proposal.creatorId,
          tokenHolderIds,
        });

        this.logger.log(`Proposal ${proposal.id}: EXECUTED successfully`);
      } else {
        this.logger.warn(`Proposal ${proposal.id} execution failed, status remains PASSED for automatic retry`);
      }
    } catch (error) {
      if (error.message === 'PROPOSAL_REJECTED_CONDITIONS_CHANGED') {
        this.logger.log(`Proposal ${proposalId}: REJECTED - the vault changed since the vote; it cannot run as voted`);
        return;
      }

      // Check if this is a handled rejection (e.g., listing not found - NFT was already bought)
      if (error.message === 'PROPOSAL_REJECTED_LISTING_NOT_FOUND') {
        this.logger.log(`Proposal ${proposalId}: REJECTED - Listing not found, NFT was likely already purchased`);
        return;
      }

      // Check if this is a handled rejection due to no valid operations (all assets already listed/not listed)
      if (error.message === 'PROPOSAL_REJECTED_NO_VALID_OPERATIONS') {
        this.logger.log(
          `Proposal ${proposalId}: REJECTED - No valid marketplace operations (assets already listed or not available)`
        );
        return;
      }

      // Check if this is a handled rejection due to asset already being listed
      if (error.message === 'PROPOSAL_REJECTED_ASSET_ALREADY_LISTED') {
        this.logger.log(`Proposal ${proposalId}: REJECTED - Asset is already listed on marketplace`);
        return;
      }

      // Check if this is a handled rejection due to assets not being in LOCKED status
      if (error.message === 'PROPOSAL_REJECTED_ASSETS_NOT_LOCKED') {
        this.logger.log(`Proposal ${proposalId}: REJECTED - One or more assets are not in LOCKED status`);
        return;
      }

      // Check if this is a handled rejection due to buy price being exceeded
      if (error.message === 'PROPOSAL_REJECTED_PRICE_EXCEEDED') {
        this.logger.log(`Proposal ${proposalId}: REJECTED - NFT listing price exceeds proposal max price`);
        return;
      }

      // Check if this is a handled rejection due to skipped buy operations (listing missing or other issues)
      if (error.message === 'PROPOSAL_REJECTED_BUY_OPERATION_SKIPPED') {
        this.logger.log(
          `Proposal ${proposalId}: REJECTED - One or more buy operations could not be executed (listing missing or invalid)`
        );
        return;
      }

      // Check if this is a handled rejection due to skipped offer operations
      if (error.message === 'PROPOSAL_REJECTED_OFFER_OPERATION_SKIPPED') {
        this.logger.log(
          `Proposal ${proposalId}: REJECTED - One or more offer operations could not be executed (NFT not found or invalid)`
        );
        return;
      }

      // Check if this is a handled rejection due to insufficient treasury ADA for buys
      if (error.message === 'PROPOSAL_REJECTED_INSUFFICIENT_TREASURY_ADA') {
        this.logger.log(
          `Proposal ${proposalId}: REJECTED - Treasury wallet has insufficient ADA to execute buy operations`
        );
        return;
      }

      // Store execution error in proposal metadata
      if (proposal) {
        await this.storeExecutionError(proposal, error);
      }

      this.logger.error(`Error executing proposal ${proposalId}: ${error.message}`, error.stack);
      throw error;
    }
  }

  private async executeProposalActions(proposal: Proposal): Promise<boolean> {
    // Get vault to check status for extraction-based proposals
    const vault: Pick<Vault, 'id' | 'vault_status' | 'chain_type'> = await this.vaultRepository.findOne({
      where: { id: proposal.vaultId },
      select: ['id', 'vault_status', 'chain_type'],
    });

    if (!vault) {
      this.logger.error(`Vault ${proposal.vaultId} not found`);
      return false;
    }

    // EVM vaults: delegate entirely to the EVM execution service.
    if (vault.chain_type === ChainType.robinhood) {
      try {
        return await this.evmGovernanceExecutionService.executeProposal(proposal, vault);
      } catch (err) {
        // The vault changed since the vote so the proposal cannot run as voted: reject it (and
        // refund its creation fee) instead of retrying something that cannot succeed.
        if (err instanceof ProposalConditionsChangedError) {
          await this.rejectMarketplaceProposal(proposal, err.message, 'PROPOSAL_REJECTED_CONDITIONS_CHANGED');
        }
        throw err;
      }
    }

    // Proposals that require vault to be LOCKED can only execute in that status
    // During EXPANSION, assets are being added and extraction would conflict with the expansion mechanics
    // Asset whitelist updates also require LOCKED status to ensure consistency with vault state
    const lockedOnlyProposalTypes = [
      ProposalType.MARKETPLACE_ACTION,
      ProposalType.BUY_SELL,
      ProposalType.BURNING,
      ProposalType.TERMINATION,
      ProposalType.ASSET_WHITELIST_UPDATE,
      ProposalType.LP_MIGRATION,
    ];

    if (lockedOnlyProposalTypes.includes(proposal.proposalType)) {
      if (vault.vault_status !== VaultStatus.locked) {
        this.logger.warn(
          `Cannot execute ${proposal.proposalType} proposal ${proposal.id}: Vault must be in LOCKED status. Current status: ${vault.vault_status}`
        );
        // Store error in metadata so it can be retried later
        await this.proposalRepository.update(
          { id: proposal.id },
          {
            metadata: {
              ...proposal.metadata,
              executionError: {
                message: `Vault must be in LOCKED status to execute this proposal. Current status: ${vault.vault_status}.`,
                timestamp: new Date().toISOString(),
                errorCode: 'VAULT_STATUS_NOT_LOCKED',
                userFriendlyMessage: 'This proposal will automatically retry when vault returns to LOCKED status.',
              },
            },
          }
        );
        return false;
      }
    }

    try {
      switch (proposal.proposalType) {
        case ProposalType.MARKETPLACE_ACTION:
          return await this.executeMarketplaceProposal(proposal);

        case ProposalType.BUY_SELL:
          return await this.executeMarketplaceProposal(proposal);

        case ProposalType.DISTRIBUTION:
          return await this.executeDistributionProposal(proposal);

        case ProposalType.STAKING:
          return await this.executeStakingProposal(proposal);

        case ProposalType.BURNING:
          return await this.executeBurningProposal(proposal);

        case ProposalType.TERMINATION:
          return await this.executeTerminationProposal(proposal);

        case ProposalType.EXPANSION:
          return await this.executeExpansionProposal(proposal);

        case ProposalType.ASSET_WHITELIST_UPDATE:
          return await this.executeAssetWhitelistUpdateProposal(proposal);

        case ProposalType.ACQUIRE_EXPANSION:
          return await this.executeAcquireExpansionProposal(proposal);

        case ProposalType.CANCEL_EXPANSION:
          return await this.executeCancelExpansionProposal(proposal);

        case ProposalType.LP_MIGRATION:
          return await this.lpMigrationService.execute(proposal);

        default:
          this.logger.warn(`Unknown proposal type: ${proposal.proposalType}`);
          return false;
      }
    } catch (error) {
      if (
        error.message === 'PROPOSAL_REJECTED_LISTING_NOT_FOUND' ||
        error.message === 'PROPOSAL_REJECTED_NO_VALID_OPERATIONS' ||
        error.message === 'PROPOSAL_REJECTED_ASSET_ALREADY_LISTED' ||
        error.message === 'PROPOSAL_REJECTED_ASSETS_NOT_LOCKED' ||
        error.message === 'PROPOSAL_REJECTED_PRICE_EXCEEDED' ||
        error.message === 'PROPOSAL_REJECTED_BUY_OPERATION_SKIPPED' ||
        error.message === 'PROPOSAL_REJECTED_OFFER_OPERATION_SKIPPED' ||
        error.message === 'PROPOSAL_REJECTED_INSUFFICIENT_TREASURY_ADA'
      ) {
        throw error;
      }

      // For other errors, store them and emit failure event
      const tokenHolderIds = await this.snapshotService.getTokenHolderIdsFromSnapshot(proposal.snapshot);
      this.eventEmitter.emit('proposal.failed', {
        address: proposal.vault?.owner?.address || null,
        vaultId: proposal.vaultId,
        vaultName: proposal.vault?.name || null,
        proposalName: proposal.title,
        creatorId: proposal.creatorId,
        tokenHolderIds,
      });
      this.logger.error(`Error executing actions for proposal ${proposal.id}: ${error.message}`, error.stack);
      return false;
    }
  }

  /**
   * Execute Marketplace proposal actions via WayUp marketplace or DexHunter swap
   * Executes all marketplace operations (list, unlist, update, buy) in a single atomic transaction for WayUp
   * Executes FT token swaps via DexHunter for token swaps
   * Only runs on mainnet - testnet just logs completion
   */
  private async executeMarketplaceProposal(proposal: Proposal): Promise<boolean> {
    if (!proposal.metadata.marketplaceActions || proposal.metadata.marketplaceActions.length === 0) {
      this.logger.warn(`Marketplace proposal ${proposal.id} has no marketplace options`);
      return false;
    }

    // Handle marketplace (existing logic)
    if (!this.isMainnet) {
      this.logger.log(
        `[TESTNET] BUY_SELL proposal ${proposal.id} marked as completed (no actual execution on testnet)`
      );
      return true;
    }

    // Check which market this proposal uses
    const market = proposal.metadata.marketplaceActions[0]?.market;

    // Handle DexHunter FT swaps
    if (market?.toLowerCase() === 'dexhunter') {
      return this.executeDexHunterSwapProposal(proposal);
    }

    const groupedOperations = this.groupBuySellOperations(proposal.metadata.marketplaceActions);

    const operations = groupedOperations['wayup'];
    if (!operations) {
      this.logger.warn(`No WayUp marketplace operations found for proposal ${proposal.id}`);
      return false;
    }

    const dbAssetIds = [
      ...(operations.sells?.map(opt => opt.assetId) || []),
      ...(operations.unlists?.map(opt => opt.assetId) || []),
      ...(operations.cancelOffers?.map(opt => opt.assetId) || []),
      ...(operations.updates?.map(opt => opt.assetId) || []),
    ];

    const uniqueDbAssetIds = [...new Set(dbAssetIds)];

    let assets: Pick<
      Asset,
      'id' | 'policy_id' | 'asset_id' | 'name' | 'metadata' | 'listing_tx_hash' | 'floor_price'
    >[] = [];

    if (uniqueDbAssetIds.length > 0) {
      assets = await this.assetRepository.find({
        where: uniqueDbAssetIds.map(id => ({ id })),
        select: ['id', 'policy_id', 'asset_id', 'name', 'metadata', 'listing_tx_hash', 'floor_price'],
      });
    }

    const assetMap = new Map(assets.map(asset => [asset.id, asset]));

    try {
      this.logger.log(
        `Processing ${operations.sells.length} sell(s), ${operations.buys.length} buy(s), ` +
          `${operations.offers.length} offer(s), ${operations.cancelOffers.length} cancel-offer(s), ${operations.unlists.length} unlist(s), ` +
          `and ${operations.updates.length} update(s) for WayUp`
      );

      // Prepare all action inputs
      const listings: { policyId: string; assetName: string; priceAda: number }[] = [];
      const listingAssetInfos: { assetId: string; price: number }[] = [];
      const assetsToExtract: string[] = [];
      const unlistings: { policyId: string; assetName: string; txHashIndex: string }[] = [];
      const unlistedAssetIds: string[] = [];
      const unlistOffers: { policyId: string; assetName: string; txHashIndex: string }[] = [];
      const cancelledOfferAssetIds: string[] = [];
      const updates: { policyId: string; assetName: string; txHashIndex: string; newPriceAda: number }[] = [];
      const updateAssetInfos: { assetId: string; newPrice: number }[] = [];
      const purchases: {
        policyId: string;
        txHashIndex: string;
        priceAda: number;
        assetName: string;
        name: string;
        image?: string;
        metadata?: any;
      }[] = [];

      const offers: {
        policyId: string;
        assetName: string;
        priceAda: number;
        name: string;
        image?: string;
        metadata?: any;
      }[] = [];

      const skipped: {
        sells: string[];
        buys: string[];
        offers: string[];
        cancelOffers: string[];
        unlists: string[];
        updates: string[];
      } = {
        sells: [],
        buys: [],
        offers: [],
        cancelOffers: [],
        unlists: [],
        updates: [],
      };

      // Process SELL operations
      for (const option of operations.sells) {
        const asset = assetMap.get(option.assetId);
        if (!asset) {
          this.logger.warn(`Asset not found for assetId: ${option.assetId}`);
          skipped.sells.push(option.assetId);
          continue;
        }

        // Check if asset is already listed (has listing_tx_hash) - reject entire proposal
        if (asset.listing_tx_hash) {
          const reason = `Asset "${asset.name || option.assetId}" is already listed on marketplace`;
          await this.rejectMarketplaceProposal(proposal, reason, 'PROPOSAL_REJECTED_ASSET_ALREADY_LISTED');
        }

        const policyId = asset.policy_id;
        const assetName = asset.asset_id;

        // Determine price based on sellType
        let priceAda: number;
        if (option.sellType === 'Market' && !option.price) {
          // Use floor price for Market sellType when no custom price provided
          priceAda = asset.floor_price || 5; // Fallback to 5 ADA minimum if no floor price
          this.logger.log(`Using floor price ${priceAda} ADA for Market listing of ${asset.name || option.assetId}`);
        } else {
          // Use provided price for List sellType or Market with custom price
          priceAda = parseFloat(option.price);
          if (isNaN(priceAda) || priceAda <= 0) {
            this.logger.warn(`Invalid price for ${asset.name || option.assetId}, skipping`);
            skipped.sells.push(asset.name || option.assetId);
            continue;
          }
        }

        listings.push({ policyId, assetName, priceAda });
        listingAssetInfos.push({ assetId: option.assetId, price: priceAda });
        assetsToExtract.push(option.assetId);
      }

      // Process UNLIST operations
      for (const option of operations.unlists) {
        const asset = assetMap.get(option.assetId);
        if (!asset) {
          this.logger.warn(`Asset not found for assetId: ${option.assetId}`);
          skipped.unlists.push(option.assetId);
          continue;
        }

        const txHashIndex = asset.listing_tx_hash;
        if (!txHashIndex) {
          this.logger.warn(`Cannot unlist NFT - missing listing_tx_hash for ${asset.name}`);
          skipped.unlists.push(asset.name || option.assetId);
          continue;
        }

        unlistings.push({ policyId: asset.policy_id, assetName: asset.asset_id, txHashIndex });
        unlistedAssetIds.push(option.assetId);
      }

      // Process CANCEL_OFFER operations (verify offer still exists on WayUp before on-chain cancel)
      const treasuryAddress = proposal.vault.treasury_wallet?.treasury_address;
      let cancelOfferMarketplaceKeys: { active: Set<string>; treasury: Set<string> } | null = null;
      let sentOffersMap: Map<string, { outputRef: string; policyId: string; assetName: string }> | null = null;

      if (operations.cancelOffers.length > 0 && treasuryAddress) {
        try {
          const [sentOffers, treasuryAssets] = await Promise.all([
            this.wayUpPricingService.getWalletSentOffers(treasuryAddress),
            this.wayUpPricingService.getWalletAssets(treasuryAddress),
          ]);
          cancelOfferMarketplaceKeys = {
            active: new Set(sentOffers.map(o => this.wayUpPricingService.offerAssetKey(o.policyId, o.assetName))),
            treasury: new Set(treasuryAssets.map(a => this.wayUpPricingService.offerAssetKey(a.policyId, a.assetName))),
          };
          // Store sent offers in a map for easy lookup by asset key
          sentOffersMap = new Map(
            sentOffers.map(o => [
              this.wayUpPricingService.offerAssetKey(o.policyId, o.assetName),
              { outputRef: o.outputRef, policyId: o.policyId, assetName: o.assetName },
            ])
          );
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          this.logger.error(
            `Failed to fetch WayUp offer state for cancel-offer execution in proposal ${proposal.id}: ${errorMessage}`,
            error instanceof Error ? error.stack : undefined
          );
          throw new Error(`Unable to verify offer status on WayUp before cancel-offer execution: ${errorMessage}`);
        }
      }

      const autoResolvedAcceptedOfferIds: string[] = [];
      const autoResolvedCancelledOfferIds: string[] = [];

      for (const option of operations.cancelOffers) {
        const asset = assetMap.get(option.assetId);
        if (!asset) {
          this.logger.warn(`Asset not found for cancel-offer assetId: ${option.assetId}`);
          skipped.cancelOffers.push(option.assetId);
          continue;
        }

        // Check WayUp state FIRST — the background offer-sync cron may have already resolved
        // this offer (accepted or cancelled) and cleared listing_tx_hash before this proposal
        // executes. Checking listing_tx_hash before WayUp state would incorrectly skip and
        // ultimately REJECT proposals whose offers were legitimately accepted/cancelled externally.
        if (cancelOfferMarketplaceKeys) {
          const offerState = this.wayUpPricingService.resolveOfferStatus(
            asset.policy_id,
            asset.asset_id,
            cancelOfferMarketplaceKeys.active,
            cancelOfferMarketplaceKeys.treasury
          );

          if (offerState === 'accepted') {
            autoResolvedAcceptedOfferIds.push(option.assetId);
            this.logger.log(
              `Cancel-offer skipped for "${asset.name}": offer already accepted on WayUp, marking asset as bought/extracted`
            );
            continue;
          }

          if (offerState === 'cancelled') {
            autoResolvedCancelledOfferIds.push(option.assetId);
            this.logger.log(
              `Cancel-offer skipped for "${asset.name}": offer no longer active on WayUp, marking as cancel_offer`
            );
            continue;
          }
        } else if (operations.cancelOffers.length > 0) {
          this.logger.warn(
            `Treasury wallet not configured for vault ${proposal.vaultId}; cancel-offer cannot be verified on WayUp`
          );
          skipped.cancelOffers.push(asset.name || option.assetId);
          continue;
        }

        // Offer is confirmed still 'active' on WayUp — get the offer output reference for on-chain cancel
        const assetKey = this.wayUpPricingService.offerAssetKey(asset.policy_id, asset.asset_id);
        const sentOffer = sentOffersMap?.get(assetKey);

        if (!sentOffer) {
          this.logger.warn(
            `Cannot find offer output reference for "${asset.name}" in sent offers. Asset key: ${assetKey}`
          );
          skipped.cancelOffers.push(asset.name || option.assetId);
          continue;
        }

        const txHashIndex = sentOffer.outputRef; // Already in format "txHash#outputIndex"
        this.logger.log(`Retrieved offer output reference from WayUp for "${asset.name}": ${txHashIndex}`);

        unlistOffers.push({ policyId: asset.policy_id, assetName: asset.asset_id, txHashIndex });
        cancelledOfferAssetIds.push(option.assetId);
      }

      if (autoResolvedAcceptedOfferIds.length > 0) {
        try {
          await this.assetsService.markOffersAsAccepted(autoResolvedAcceptedOfferIds);
        } catch (statusError) {
          this.logger.warn(`Failed to mark accepted offers after WayUp check: ${statusError.message}`);
        }
      }

      if (autoResolvedCancelledOfferIds.length > 0) {
        try {
          await this.assetsService.markOffersAsCancelled(autoResolvedCancelledOfferIds);
        } catch (statusError) {
          this.logger.warn(`Failed to mark cancelled offers after WayUp check: ${statusError.message}`);
        }
      }

      // Process UPDATE_LISTING operations
      for (const option of operations.updates) {
        const asset = assetMap.get(option.assetId);
        if (!asset) {
          this.logger.warn(`Asset not found for assetId: ${option.assetId}`);
          skipped.updates.push(option.assetId);
          continue;
        }

        const txHashIndex = asset.listing_tx_hash;
        if (!txHashIndex) {
          this.logger.warn(`Cannot update listing - missing listing_tx_hash for ${asset.name}`);
          skipped.updates.push(asset.name || option.assetId);
          continue;
        }

        if (!option.newPrice) {
          this.logger.warn(`Cannot update listing - missing new price for ${asset.name}`);
          skipped.updates.push(asset.name || option.assetId);
          continue;
        }

        const newPriceAda = parseFloat(option.newPrice);
        updates.push({ policyId: asset.policy_id, assetName: asset.asset_id, txHashIndex, newPriceAda });
        updateAssetInfos.push({ assetId: option.assetId, newPrice: newPriceAda });
      }

      // Process BUY operations (Step 1 from docs: find exact asset listing)
      for (const option of operations.buys) {
        const policyId = option.assetId.length >= 56 ? option.assetId.slice(0, 56) : option.assetId;

        const collectionResponse = await this.wayUpPricingService.getCollectionAssets({
          policyId,
          saleType: 'listedOnly' as const,
          orderBy: 'priceAsc' as const,
          term: option.assetName,
          limit: 1,
        });

        const exactAsset = collectionResponse.results?.[0];

        if (!exactAsset?.listing) {
          this.logger.warn(`Cannot buy NFT ${option.assetName} - no active listing found`);
          skipped.buys.push(option.assetId);
          continue;
        }

        const { txHashIndex, price: priceLovelace } = exactAsset.listing;
        const priceAda = priceLovelace / 1_000_000;
        const maxPriceAda = option.price ? parseFloat(option.price) : null;

        if (maxPriceAda != null && priceAda > maxPriceAda) {
          this.logger.warn(
            `Cannot buy NFT ${option.assetName} - listing price ${priceAda} ADA exceeds proposal max ${maxPriceAda} ADA`
          );
          skipped.buys.push(option.assetName);
          continue;
        }

        purchases.push({
          policyId: exactAsset.policyId,
          txHashIndex,
          priceAda,
          assetName: exactAsset.assetName,
          name: exactAsset.name,
          image: exactAsset.image,
          metadata: exactAsset.attributes ? { attributes: exactAsset.attributes } : undefined,
        });
      }

      // Process OFFER operations
      for (const option of operations.offers) {
        const policyId = option.assetId.length >= 56 ? option.assetId.slice(0, 56) : option.assetId;
        const priceAda = option.price ? parseFloat(option.price) : null;

        if (!priceAda || isNaN(priceAda) || priceAda <= 0) {
          this.logger.warn(`Cannot place offer for ${option.assetName} - missing or invalid offer price`);
          skipped.offers.push(option.assetName || option.assetId);
          continue;
        }

        // Resolve hex assetName and metadata from nftSnapshot (set at proposal creation) or WayUp query
        let hexAssetName: string | null = null;
        let nftName = option.assetName || 'Unknown NFT';
        let nftImage: string | undefined;
        let nftAttributes: any;

        if (option.nftSnapshot?.assetName) {
          hexAssetName = option.nftSnapshot.assetName;
          nftName = option.nftSnapshot.name || nftName;
          nftImage = option.nftSnapshot.image ?? undefined;

          // Verify NFT is still listed on WayUp
          try {
            const collectionResponse = await this.wayUpPricingService.getCollectionAssets({
              policyId,
              term: option.assetName,
              limit: 1,
            });

            const exactAsset = collectionResponse.results?.[0];

            if (!exactAsset?.listing) {
              this.logger.warn(
                `Cannot place offer for ${option.assetName} - NFT is not currently listed on WayUp marketplace`
              );
              skipped.offers.push(option.assetName || option.assetId);
              continue;
            }
          } catch (lookupError) {
            this.logger.warn(
              `Cannot place offer for ${option.assetName} - WayUp lookup failed: ${lookupError.message}`
            );
            skipped.offers.push(option.assetName || option.assetId);
            continue;
          }
        } else {
          // Fallback: query WayUp to resolve hex assetName and verify listing
          try {
            const collectionResponse = await this.wayUpPricingService.getCollectionAssets({
              policyId,
              term: option.assetName,
              limit: 1,
            });

            const exactAsset = collectionResponse.results?.[0];

            if (!exactAsset) {
              this.logger.warn(`Cannot place offer for ${option.assetName} - NFT not found on WayUp`);
              skipped.offers.push(option.assetName || option.assetId);
              continue;
            }

            if (!exactAsset.listing) {
              this.logger.warn(
                `Cannot place offer for ${option.assetName} - NFT is not currently listed on WayUp marketplace`
              );
              skipped.offers.push(option.assetName || option.assetId);
              continue;
            }

            hexAssetName = exactAsset.assetName;
            nftName = exactAsset.name || nftName;
            nftImage = exactAsset.image;
            nftAttributes = exactAsset.attributes;
          } catch (lookupError) {
            this.logger.warn(
              `Cannot place offer for ${option.assetName} - WayUp lookup failed: ${lookupError.message}`
            );
            skipped.offers.push(option.assetName || option.assetId);
            continue;
          }
        }

        offers.push({
          policyId,
          assetName: hexAssetName,
          priceAda,
          name: nftName,
          image: nftImage,
          metadata: nftAttributes ? { attributes: nftAttributes } : undefined,
        });
      }

      // If there are BUY or OFFER operations, ensure treasury has enough ADA to cover total cost
      const totalPurchasesAda = purchases.reduce((sum, p) => sum + p.priceAda, 0);
      const totalOffersAda = offers.reduce((sum, o) => sum + o.priceAda, 0);
      const totalRequiredAda = totalPurchasesAda + totalOffersAda;

      if (totalRequiredAda > 0) {
        try {
          const balance = await this.treasuryWalletService.getTreasuryWalletBalance(proposal.vaultId);
          const adaBalance = balance.lovelace / 1_000_000;

          if (adaBalance < totalRequiredAda) {
            const reason =
              `Treasury wallet has insufficient ADA to execute buy/offer operations. ` +
              `Required ${totalRequiredAda} ADA, available: ${adaBalance.toFixed(2)} ADA.`;
            await this.rejectMarketplaceProposal(proposal, reason, 'PROPOSAL_REJECTED_INSUFFICIENT_TREASURY_ADA');
          }
        } catch (error) {
          if (error?.message === 'PROPOSAL_REJECTED_INSUFFICIENT_TREASURY_ADA') {
            throw error;
          }

          this.logger.error(
            `Failed to validate treasury balance for buy/offer operations in proposal ${proposal.id}: ${error.message}`,
            error.stack
          );

          await this.storeExecutionError(proposal, error);
          throw error;
        }
      }

      // If any buy was requested but skipped — reject entire proposal
      if (operations.buys.length > 0 && skipped.buys.length > 0) {
        const reason = `Cannot execute all buy operations: ${skipped.buys.join(', ')}`;
        await this.rejectMarketplaceProposal(proposal, reason, 'PROPOSAL_REJECTED_BUY_OPERATION_SKIPPED');
      }

      // If any offer was requested but skipped — reject entire proposal
      if (operations.offers.length > 0 && skipped.offers.length > 0) {
        const reason = `Cannot execute all offer operations: ${skipped.offers.join(', ')}`;
        await this.rejectMarketplaceProposal(proposal, reason, 'PROPOSAL_REJECTED_OFFER_OPERATION_SKIPPED');
      }

      // If any cancel-offer was requested but skipped — reject entire proposal
      if (operations.cancelOffers.length > 0 && skipped.cancelOffers.length > 0) {
        const reason = `Cannot execute all cancel-offer operations: ${skipped.cancelOffers.join(', ')}`;
        await this.rejectMarketplaceProposal(proposal, reason, 'PROPOSAL_REJECTED_OFFER_OPERATION_SKIPPED');
      }

      // Log skipped operations
      if (skipped.sells.length > 0) {
        this.logger.warn(`Skipped ${skipped.sells.length} sell(s): ${skipped.sells.join(', ')}`);
      }
      if (skipped.buys.length > 0) {
        this.logger.warn(`Skipped ${skipped.buys.length} buy(s): ${skipped.buys.join(', ')}`);
      }
      if (skipped.offers.length > 0) {
        this.logger.warn(`Skipped ${skipped.offers.length} offer(s): ${skipped.offers.join(', ')}`);
      }
      if (skipped.cancelOffers.length > 0) {
        this.logger.warn(`Skipped ${skipped.cancelOffers.length} cancel-offer(s): ${skipped.cancelOffers.join(', ')}`);
      }
      if (skipped.unlists.length > 0) {
        this.logger.warn(`Skipped ${skipped.unlists.length} unlist(s): ${skipped.unlists.join(', ')}`);
      }
      if (skipped.updates.length > 0) {
        this.logger.warn(`Skipped ${skipped.updates.length} update(s): ${skipped.updates.join(', ')}`);
      }

      // Check if there are any valid operations
      const hasOperations =
        listings.length > 0 ||
        unlistings.length > 0 ||
        unlistOffers.length > 0 ||
        updates.length > 0 ||
        purchases.length > 0 ||
        offers.length > 0;

      const allCancelOffersResolvedOnWayUp =
        operations.cancelOffers.length > 0 &&
        unlistOffers.length === 0 &&
        skipped.cancelOffers.length === 0 &&
        autoResolvedAcceptedOfferIds.length + autoResolvedCancelledOfferIds.length === operations.cancelOffers.length;

      if (!hasOperations && allCancelOffersResolvedOnWayUp) {
        this.logger.log(
          `Proposal ${proposal.id}: all ${operations.cancelOffers.length} cancel-offer(s) resolved from WayUp state (no on-chain tx needed)`
        );
        return true;
      }

      if (!hasOperations) {
        const totalSkipped =
          skipped.sells.length +
          skipped.buys.length +
          skipped.offers.length +
          skipped.cancelOffers.length +
          skipped.unlists.length +
          skipped.updates.length;
        let reason = 'No valid marketplace operations to execute';

        if (totalSkipped > 0) {
          const reasons: string[] = [];
          if (skipped.sells.length > 0) {
            reasons.push(`${skipped.sells.length} asset(s) already listed`);
          }
          if (skipped.unlists.length > 0) {
            reasons.push(`${skipped.unlists.length} asset(s) not listed`);
          }
          if (skipped.updates.length > 0) {
            reasons.push(`${skipped.updates.length} asset(s) not listed for update`);
          }
          if (skipped.buys.length > 0) {
            reasons.push(`${skipped.buys.length} asset(s) not available for purchase`);
          }
          if (skipped.offers.length > 0) {
            reasons.push(`${skipped.offers.length} asset(s) could not be offered on`);
          }
          if (skipped.cancelOffers.length > 0) {
            reasons.push(`${skipped.cancelOffers.length} offer(s) could not be cancelled`);
          }
          reason = `All operations skipped: ${reasons.join(', ')}`;
        }

        await this.rejectMarketplaceProposal(proposal, reason, 'PROPOSAL_REJECTED_NO_VALID_OPERATIONS');
      }

      // STEP 1: Extract assets to treasury if there are listings (only for assets not already in treasury)
      if (listings.length > 0) {
        if (!proposal.vault.treasury_wallet?.treasury_address) {
          throw new Error(`Treasury wallet not configured for vault ${proposal.vaultId}`);
        }
        const treasuryAddress = proposal.vault.treasury_wallet.treasury_address;

        // Check which assets are already in the treasury wallet by directly querying UTXOs
        const assetsInTreasury = new Set<string>();
        try {
          const treasuryUtxos = await this.blockfrost.addressesUtxosAll(treasuryAddress);
          for (const utxo of treasuryUtxos) {
            for (const amount of utxo.amount) {
              if (amount.unit !== 'lovelace') {
                assetsInTreasury.add(amount.unit);
              }
            }
          }
          this.logger.log(`Found ${assetsInTreasury.size} unique asset(s) in treasury wallet`);
        } catch (error) {
          // If treasury wallet has never received transactions, Blockfrost returns 404
          if (error.status_code === 404 || error.message?.includes('not been found')) {
            this.logger.log(`Treasury wallet ${treasuryAddress} is empty (no transactions yet)`);
          } else {
            this.logger.log(`Treasury wallet query failed: ${error.message}`);
          }
        }

        // Filter out assets that are already in treasury
        const assetsNeedingExtraction = assetsToExtract.filter(assetId => {
          const asset = assetMap.get(assetId);
          if (!asset) return false;
          const fullAssetUnit = asset.policy_id + asset.asset_id;
          return !assetsInTreasury.has(fullAssetUnit);
        });

        if (assetsNeedingExtraction.length > 0) {
          this.logger.log(
            `Extracting ${assetsNeedingExtraction.length} asset(s) from vault to treasury wallet before listing ` +
              `(${assetsToExtract.length - assetsNeedingExtraction.length} already in treasury)`
          );

          const extractionResult = await this.treasuryExtractionService.extractAssetsFromVault({
            vaultId: proposal.vaultId,
            assetIds: assetsNeedingExtraction,
            treasuryAddress,
            isBurn: false,
            skipOnchain: false, // Listing is not supported on testnet
          });

          this.logger.log(
            `Successfully submitted extraction for ${extractionResult.extractedAssets.length} asset(s) to treasury. TxId: ${extractionResult.transactionId}`
          );

          const confirmed = await this.transactionsService.waitForTransactionStatus(
            extractionResult.transactionId,
            TransactionStatus.confirmed,
            120000
          );

          if (!confirmed) {
            throw new Error(`Extraction transaction ${extractionResult.txHash} not confirmed within timeout`);
          }

          await new Promise(resolve => setTimeout(resolve, 5000));
        } else {
          this.logger.log(
            `All ${assetsToExtract.length} asset(s) for listing are already in treasury wallet, skipping extraction`
          );
        }
      }

      // STEP 2: Execute all marketplace actions in a single atomic transaction
      this.logger.log(
        `Executing combined marketplace actions: ${listings.length} listings, ${unlistings.length} unlistings, ` +
          `${unlistOffers.length} cancel-offers, ${updates.length} updates, ${purchases.length} purchases, ${offers.length} offers`
      );

      const result = await this.wayUpService.executeCombinedMarketplaceActions(proposal.vaultId, {
        listings: listings.length > 0 ? listings : undefined,
        unlistings: unlistings.length > 0 ? unlistings : undefined,
        unlistOffers: unlistOffers.length > 0 ? unlistOffers : undefined,
        updates: updates.length > 0 ? updates : undefined,
        purchases: purchases.length > 0 ? purchases : undefined,
        offers: offers.length > 0 ? offers : undefined,
      });

      this.logger.log(`Combined marketplace transaction completed. TxHash: ${result.txHash}`);
      this.logger.log(`Summary: ${JSON.stringify(result.summary)}`);

      // STEP 3: Update database records
      // Update listings
      if (listings.length > 0) {
        try {
          await this.assetsService.markAssetsAsListedWithPrices(
            listingAssetInfos.map(info => ({
              assetId: info.assetId,
              price: info.price,
              market: 'wayup',
              txHash: result.txHash,
            }))
          );
          this.logger.log(`Marked ${listingAssetInfos.length} asset(s) as LISTED`);
        } catch (statusError) {
          this.logger.warn(`Failed to update asset statuses to LISTED: ${statusError.message}`);
        }
      }

      // Update unlistings
      if (unlistings.length > 0) {
        try {
          await this.assetsService.markAssetsAsUnlisted(unlistedAssetIds);
          this.logger.log(`Marked ${unlistedAssetIds.length} asset(s) as EXTRACTED (unlisted)`);
        } catch (statusError) {
          this.logger.warn(`Failed to update asset statuses to EXTRACTED: ${statusError.message}`);
        }
      }

      // Update canceled offers
      if (unlistOffers.length > 0) {
        try {
          await this.assetsService.markOffersAsCancelled(cancelledOfferAssetIds);
          this.logger.log(`Marked ${cancelledOfferAssetIds.length} asset(s) as CANCEL_OFFER`);
        } catch (statusError) {
          this.logger.warn(`Failed to update cancelled offer asset statuses: ${statusError.message}`);
        }
      }

      // Update listing prices
      if (updates.length > 0) {
        try {
          await this.assetsService.updateListingPrices(
            updateAssetInfos.map(info => ({
              assetId: info.assetId,
              newPrice: info.newPrice,
              txHash: result.txHash,
            }))
          );
          this.logger.log(`Updated listing prices for ${updateAssetInfos.length} asset(s)`);
        } catch (statusError) {
          this.logger.warn(`Failed to update listing prices: ${statusError.message}`);
        }
      }

      // Record bought assets: origin BOUGHT, status EXTRACTED
      if (purchases.length > 0) {
        for (const purchase of purchases) {
          try {
            await this.assetsService.recordBoughtAsset({
              vaultId: proposal.vaultId,
              policyId: purchase.policyId,
              assetId: purchase.assetName,
              name: purchase.name,
              image: purchase.image,
              floorPrice: purchase.priceAda,
              metadata: purchase.metadata,
              originType: AssetOriginType.BOUGHT,
              status: AssetStatus.EXTRACTED,
            });
            this.logger.log(
              `Recorded bought asset "${purchase.name}" (${purchase.policyId}) to vault ${proposal.vaultId}`
            );
          } catch (recordError) {
            this.logger.warn(`Failed to record bought asset "${purchase.name}": ${recordError.message}`);
          }
        }
      }

      // Record offered assets: origin OFFERED, status OFFERED
      if (offers.length > 0) {
        for (const offer of offers) {
          try {
            const offeredAsset = await this.assetsService.recordBoughtAsset({
              vaultId: proposal.vaultId,
              policyId: offer.policyId,
              assetId: offer.assetName,
              name: offer.name,
              image: offer.image,
              floorPrice: offer.priceAda,
              metadata: offer.metadata,
              originType: AssetOriginType.OFFERED,
              status: AssetStatus.OFFERED,
            });

            // Note: listing_tx_hash stores the offer transaction hash, NOT the listing transaction hash
            // This is because the WayUp API requires the offer output reference to cancel offers
            // The offer output reference will be retrieved from WayUp when canceling
            await this.assetRepository.update(
              { id: offeredAsset.id },
              {
                listing_market: 'wayup',
                listing_price: offer.priceAda,
                // Store the offer transaction hash for reference (actual outputRef retrieved from WayUp when canceling)
                listing_tx_hash: result.txHash,
                listed_at: new Date(),
              }
            );
            this.logger.log(
              `Recorded offered asset "${offer.name}" (${offer.policyId}) to vault ${proposal.vaultId} with offer tx: ${result.txHash}`
            );
          } catch (recordError) {
            this.logger.warn(`Failed to record offered asset "${offer.name}": ${recordError.message}`);
          }
        }
      }

      // Emit combined event for tracking
      this.eventEmitter.emit('proposal.wayup.combined.completed', {
        proposalId: proposal.id,
        vaultId: proposal.vaultId,
        txHash: result.txHash,
        summary: result.summary,
      });

      return true;
    } catch (error) {
      this.logger.error(`Error executing marketplace proposal ${proposal.id}: ${error.message}`, error.stack);

      const errorMessage = error.message || '';

      // Check for insufficient treasury funds - this needs immediate attention via Slack alert
      if (errorMessage.includes('No utxo with at least') && errorMessage.includes('lovelace')) {
        const requiredLovelaceMatch = errorMessage.match(/at least (\d+) lovelace/);
        const requiredAda = requiredLovelaceMatch
          ? (parseInt(requiredLovelaceMatch[1]) / 1_000_000).toFixed(2)
          : 'unknown';

        this.logger.error(
          `Treasury wallet has insufficient funds for proposal ${proposal.id} (${proposal.title}) - needs at least ${requiredAda} ADA`
        );

        // Send Slack alert for insufficient treasury funds
        await this.alertsService.sendAlert('treasury_insufficient_funds_marketplace', {
          proposalId: proposal.id,
          proposalTitle: proposal.title,
          proposalType: proposal.proposalType,
          vaultId: proposal.vaultId,
          vaultName: proposal.vault?.name || 'Unknown Vault',
          treasuryAddress: proposal.vault?.treasury_wallet?.treasury_address || 'Unknown',
          requiredAda,
          errorMessage,
          timestamp: new Date().toISOString(),
        });
      }

      // Check if the error is "Listing not found" - this happens when NFT was already bought
      // In this case, we should reject the proposal instead of leaving it for retry
      if (errorMessage.includes('Listing not found') || errorMessage.includes('"code":"NOT_FOUND"')) {
        this.logger.warn(
          `Marketplace proposal ${proposal.id} rejected: Listing not found - NFT was likely already purchased`
        );

        // Store execution error before rejecting so users can see the reason
        await this.storeExecutionError(
          proposal,
          new Error('Listing not found - NFT was likely already purchased or unlisted')
        );

        await this.proposalRepository.update({ id: proposal.id }, { status: ProposalStatus.REJECTED });

        // Refund governance fee back to proposal owner if it was paid.
        await this.governanceRefundService.refundProposalCreationFeeIfNeeded(proposal.id, {
          throwOnFailure: false,
        });

        this.eventEmitter.emit('proposal.rejected', {
          address: proposal.vault?.owner?.address || null,
          vaultId: proposal.vaultId,
          vaultName: proposal.vault?.name || null,
          proposalId: proposal.id,
          proposalName: proposal.title,
          creatorId: proposal.creatorId,
          tokenHolderIds: [],
          reason: 'Listing not found - NFT was likely already purchased or unlisted',
        });

        // Throw a specific error so processProposal knows the proposal was already handled
        throw new Error('PROPOSAL_REJECTED_LISTING_NOT_FOUND');
      }

      // Store execution error in proposal metadata
      await this.storeExecutionError(proposal, error);

      return false;
    }
  }

  /**
   * Execute DexHunter FT swap proposal
   * Swaps fungible tokens to ADA via DexHunter DEX aggregator
   * Only runs on mainnet - testnet bypasses execution
   * Handles idempotency and assets already in treasury wallet
   */
  private async executeDexHunterSwapProposal(proposal: Proposal): Promise<boolean> {
    // Testnet bypass - DexHunter doesn't support testnet
    if (!this.isMainnet) {
      this.logger.log(
        `[TESTNET] DexHunter swap proposal ${proposal.id} marked as completed (no actual execution on testnet)`
      );
      return true;
    }

    const actions = proposal.metadata.marketplaceActions || [];

    try {
      // Collect all asset IDs from resolved assets (new format) or fallback to single assetId (old format)
      const allAssetIds = new Set<string>();
      for (const action of actions) {
        if (action.resolvedAssets && Array.isArray(action.resolvedAssets)) {
          // New format: array of {assetId, quantity}
          action.resolvedAssets.forEach(resolved => allAssetIds.add(resolved.assetId));
        } else if (action.assetId) {
          // Old format (backwards compatibility): single assetId
          allAssetIds.add(action.assetId);
        }
      }

      // Fetch all FT assets from database (including EXTRACTED ones for reference)
      const assets = await this.assetRepository.find({
        where: Array.from(allAssetIds).map(id => ({ id })),
        select: ['id', 'policy_id', 'asset_id', 'name', 'quantity', 'decimals', 'type', 'status'],
      });

      const assetMap = new Map(assets.map(asset => [asset.id, asset]));

      // Verify treasury wallet exists
      if (!proposal.vault.treasury_wallet?.treasury_address) {
        throw new Error(`Treasury wallet not configured for vault ${proposal.vaultId}`);
      }

      const treasuryAddress = proposal.vault.treasury_wallet.treasury_address;

      // Check token quantities in treasury wallet
      this.logger.log(`Checking treasury wallet ${treasuryAddress} for existing assets`);
      const treasuryBalances = new Map<string, number>(); // tokenUnit -> quantity

      try {
        const treasuryAddressInfo = await this.blockfrost.addresses(treasuryAddress);

        for (const amount of treasuryAddressInfo.amount) {
          if (amount.unit !== 'lovelace') {
            treasuryBalances.set(amount.unit, parseInt(amount.quantity));
          }
        }
      } catch (error) {
        // If treasury wallet has never received transactions, Blockfrost returns 404
        // Treat this as an empty wallet
        if (error.status_code === 404 || error.message?.includes('not been found')) {
          this.logger.log(`Treasury wallet ${treasuryAddress} is empty (no transactions yet)`);
        } else {
          // Re-throw unexpected errors
          throw error;
        }
      }

      // Calculate required quantities from resolvedAssets (new format) or fallback to action.quantity (old format)
      const requiredQuantities = new Map<string, { amount: number; name: string }>(); // tokenUnit -> {amount, name}

      for (const action of actions) {
        if (action.resolvedAssets && Array.isArray(action.resolvedAssets)) {
          // New format: use resolvedAssets array
          for (const resolved of action.resolvedAssets) {
            const asset = assetMap.get(resolved.assetId);
            if (asset) {
              const tokenUnit = asset.policy_id + asset.asset_id;
              const existing = requiredQuantities.get(tokenUnit);
              if (existing) {
                existing.amount += resolved.quantity;
              } else {
                requiredQuantities.set(tokenUnit, {
                  amount: resolved.quantity,
                  name: asset.name || 'Unknown Token',
                });
              }
            }
          }
        } else if (action.assetId) {
          // Old format (backwards compatibility): use action.assetId and action.quantity
          const asset = assetMap.get(action.assetId);
          if (asset) {
            const tokenUnit = asset.policy_id + asset.asset_id;
            const requestedAmount = parseFloat(action.quantity || asset.quantity.toString());
            const existing = requiredQuantities.get(tokenUnit);
            if (existing) {
              existing.amount += requestedAmount;
            } else {
              requiredQuantities.set(tokenUnit, {
                amount: requestedAmount,
                name: asset.name || 'Unknown Token',
              });
            }
          }
        }
      }

      // Calculate deficit quantities - only extract what's missing from treasury
      const deficitQuantities = new Map<string, number>(); // tokenUnit -> quantity to extract

      for (const [tokenUnit, required] of requiredQuantities) {
        const treasuryQty = treasuryBalances.get(tokenUnit) || 0;
        const deficit = Math.max(0, required.amount - treasuryQty);

        if (deficit > 0) {
          deficitQuantities.set(tokenUnit, deficit);
          this.logger.log(
            `Token ${tokenUnit}: Required ${required.amount}, In Treasury ${treasuryQty}, Need to Extract: ${deficit}`
          );
        } else {
          this.logger.log(
            `Token ${tokenUnit}: Required ${required.amount}, In Treasury ${treasuryQty}, Sufficient in treasury (no extraction needed)`
          );
        }
      }

      // Select specific assets to extract based on deficit amounts
      const assetsNeedingExtraction = [];

      for (const [tokenUnit, deficitQty] of deficitQuantities) {
        // Check how many are already EXTRACTED (from previous attempts)
        const alreadyExtracted = assets
          .filter(asset => asset.policy_id + asset.asset_id === tokenUnit && asset.status === AssetStatus.EXTRACTED)
          .reduce((sum, asset) => sum + asset.quantity, 0);

        // Adjust deficit by subtracting what's already extracted
        const adjustedDeficit = Math.max(0, deficitQty - alreadyExtracted);

        if (adjustedDeficit === 0) {
          this.logger.log(
            `Token ${tokenUnit}: Deficit of ${deficitQty} already covered by ${alreadyExtracted} EXTRACTED assets, skipping extraction`
          );
          continue;
        }

        // Get all LOCKED assets for this token type, sorted by quantity descending
        const lockedAssets = assets
          .filter(asset => asset.policy_id + asset.asset_id === tokenUnit && asset.status === AssetStatus.LOCKED)
          .sort((a, b) => b.quantity - a.quantity);

        // Greedy selection: pick LOCKED assets to cover the adjusted deficit
        let remaining = adjustedDeficit;
        for (const asset of lockedAssets) {
          if (remaining <= 0) break;

          assetsNeedingExtraction.push(asset);
          this.logger.log(`  → Selecting asset ${asset.id} (${asset.quantity} tokens) to cover adjusted deficit`);
          remaining -= asset.quantity;
        }

        // Verify we have enough LOCKED assets to cover the adjusted deficit
        if (remaining > 0) {
          const totalExtracted = alreadyExtracted;
          const totalLocked = adjustedDeficit - remaining;
          const totalAvailable = totalLocked + totalExtracted;

          throw new Error(
            `Insufficient assets for token ${tokenUnit}. ` +
              `Need ${deficitQty}, Found LOCKED: ${totalLocked}, EXTRACTED: ${totalExtracted}, Total: ${totalAvailable}. ` +
              `Still missing: ${remaining}. Assets may have been consumed or are unavailable.`
          );
        }

        if (alreadyExtracted > 0) {
          this.logger.log(
            `Token ${tokenUnit}: Using ${alreadyExtracted} already EXTRACTED + ${adjustedDeficit} newly LOCKED to cover deficit of ${deficitQty}`
          );
        }
      }

      // Extract assets that are not yet in treasury wallet (or insufficient quantity)
      if (assetsNeedingExtraction.length > 0) {
        this.logger.log(`Extracting ${assetsNeedingExtraction.length} assets to treasury to meet required quantities`);

        const extractionResult = await this.treasuryExtractionService.extractAssetsFromVault({
          vaultId: proposal.vaultId,
          assetIds: assetsNeedingExtraction.map(a => a.id),
          treasuryAddress,
          isBurn: false,
          skipOnchain: false,
        });

        // Wait for extraction confirmation
        const confirmed = await this.transactionsService.waitForTransactionStatus(
          extractionResult.transactionId,
          TransactionStatus.confirmed
        );

        if (!confirmed) {
          throw new Error(`Extraction transaction ${extractionResult.txHash} not confirmed within timeout`);
        }

        await new Promise(resolve => setTimeout(resolve, 5000)); // Wait for blockchain sync
      } else {
        this.logger.log('Treasury wallet has sufficient token quantities, skipping extraction');
      }

      // Validate treasury wallet has the required FTs before executing swaps
      // Re-query treasury wallet to verify current balances (after any extraction)
      this.logger.log('Validating treasury wallet has required FT amounts...');
      const treasuryAddressInfo = await this.blockfrost.addresses(treasuryAddress);
      const currentTreasuryTokens = new Map<string, number>();

      for (const asset of treasuryAddressInfo.amount) {
        if (asset.unit !== 'lovelace') {
          currentTreasuryTokens.set(asset.unit, parseFloat(asset.quantity));
        }
      }

      // Use the already-calculated requiredQuantities for validation (consistent with extraction logic)
      for (const [tokenUnit, required] of requiredQuantities.entries()) {
        const actualAmount = currentTreasuryTokens.get(tokenUnit) || 0;

        if (actualAmount < required.amount) {
          throw new Error(
            `Treasury wallet validation failed: ${required.name} (${tokenUnit}) has ${actualAmount} but needs ${required.amount}. ` +
              `Deficit: ${required.amount - actualAmount}. Extraction may have failed or is still pending.`
          );
        }

        this.logger.log(`✓ Treasury validated: ${required.name} has ${actualAmount} (needs ${required.amount})`);
      }

      // Initialize swap results array if not exists
      if (!proposal.metadata.swapResults) {
        proposal.metadata.swapResults = [];
      }

      // Execute swaps sequentially for each token
      const swapResults: Array<{
        actionIndex?: number;
        assetId?: string;
        tokenName?: string;
        tokenUnit?: string;
        totalSwapped?: number;
        txHash: string;
        estimatedOutput: number;
        actualSlippage?: number;
        affectedAssets?: Array<{
          id: string;
          name: string;
          swappedQuantity: number;
          remainingQuantity: number;
        }>;
      }> = [...proposal.metadata.swapResults];

      for (const action of actions) {
        // Check if this swap was already completed (idempotency)
        const alreadySwapped = swapResults.some(r => r.actionIndex === actions.indexOf(action));
        if (alreadySwapped) {
          this.logger.log(`Swap action ${actions.indexOf(action)} already completed, skipping`);
          continue;
        }

        // Determine token info and amount based on format
        let tokenIn: string;
        let requestedAmount: number;
        let tokenName: string;
        let primaryAssetId: string;

        if (action.resolvedAssets && Array.isArray(action.resolvedAssets) && action.resolvedAssets.length > 0) {
          // New format: use resolvedAssets - aggregate quantities for the same token
          const firstResolved = action.resolvedAssets[0];
          const firstAsset = assetMap.get(firstResolved.assetId);
          if (!firstAsset) {
            this.logger.warn(`Asset ${firstResolved.assetId} not found, skipping swap`);
            continue;
          }
          tokenIn = firstAsset.policy_id + firstAsset.asset_id;
          requestedAmount = action.resolvedAssets.reduce((sum, r) => sum + r.quantity, 0);
          tokenName = firstAsset.name || 'Unknown Token';
          primaryAssetId = firstResolved.assetId;
        } else if (action.assetId) {
          // Old format: use action.assetId and action.quantity
          const asset = assetMap.get(action.assetId);
          if (!asset) {
            this.logger.warn(`Asset ${action.assetId} not found, skipping swap`);
            continue;
          }
          tokenIn = asset.policy_id + asset.asset_id;
          requestedAmount = parseFloat(action.quantity || asset.quantity.toString());
          tokenName = asset.name || 'Unknown Token';
          primaryAssetId = action.assetId;
        } else {
          this.logger.warn(`Action has no valid asset reference, skipping`);
          continue;
        }

        const slippage = action.slippage || 0.5;

        // Find all assets of this token to handle multi-asset swaps
        const sameTokenAssets = assets
          .filter(a => a.policy_id + a.asset_id === tokenIn)
          .sort((a, b) => a.quantity - b.quantity); // Start with smaller quantities (FIFO-ish)

        let remainingToSwap = requestedAmount;
        const affectedAssets: Array<{
          id: string;
          name: string;
          swappedQuantity: number;
          remainingQuantity: number;
        }> = [];

        // Calculate how much to take from each asset
        for (const assetInstance of sameTokenAssets) {
          if (remainingToSwap <= 0) break;

          const takeFromThis = Math.min(remainingToSwap, assetInstance.quantity);
          const newQuantity = assetInstance.quantity - takeFromThis;

          affectedAssets.push({
            id: assetInstance.id,
            name: assetInstance.name || 'Unknown Token',
            swappedQuantity: takeFromThis,
            remainingQuantity: newQuantity,
          });

          remainingToSwap -= takeFromThis;
        }

        this.logger.log(
          `Swapping ${requestedAmount} of ${tokenName} (${tokenIn}) across ${affectedAssets.length} asset(s) with ${slippage}% slippage`
        );

        const swapResult = await this.dexHunterService.executeSwap(proposal.vaultId, {
          tokenIn,
          // Quantities above are raw units; DexHunter takes whole tokens
          amountIn: toWholeTokens(requestedAmount, assetMap.get(primaryAssetId)?.decimals),
          slippage,
        });

        this.logger.log(`Swap completed: ${swapResult.txHash}, output: ${swapResult.estimatedOutput} ADA`);

        // Update each affected asset in the database
        for (const affected of affectedAssets) {
          // After swap:
          // - If fully consumed (remaining = 0): mark as SOLD
          // - If partially consumed (remaining > 0): keep as EXTRACTED (still in treasury)
          const newStatus = affected.remainingQuantity === 0 ? AssetStatus.SOLD : AssetStatus.EXTRACTED;

          await this.assetRepository.update(
            { id: affected.id },
            {
              quantity: affected.remainingQuantity,
              status: newStatus,
            }
          );
          this.logger.log(
            `Updated asset ${affected.id}: swapped ${affected.swappedQuantity}, remaining ${affected.remainingQuantity}, status: ${newStatus}`
          );
        }

        // Store detailed swap result (keeping backward compatibility with assetId field)
        swapResults.push({
          assetId: primaryAssetId, // Keep for backward compatibility
          actionIndex: actions.indexOf(action),
          tokenName,
          tokenUnit: tokenIn,
          totalSwapped: requestedAmount,
          txHash: swapResult.txHash,
          estimatedOutput: swapResult.estimatedOutput,
          actualSlippage: swapResult.actualSlippage,
          affectedAssets: affectedAssets,
        } as any);

        // Save progress after each swap for idempotency
        proposal.metadata.swapResults = swapResults as any;
        await this.proposalRepository.save(proposal);
      }

      this.logger.log(`DexHunter swap proposal ${proposal.id} completed successfully with ${swapResults.length} swaps`);

      return true;
    } catch (error) {
      this.logger.error(`Error executing DexHunter swap proposal ${proposal.id}: ${error.message}`, error.stack);

      // Handle pool_not_found error on retry - this means token has no liquidity
      const isRetry = proposal.metadata._executionRetry && proposal.metadata._executionRetry.count > 0;
      const isPoolNotFound =
        error.message?.toLowerCase().includes('pool_not_found') ||
        error.message?.toLowerCase().includes('pool not found') ||
        error.message?.toLowerCase().includes('no liquidity');

      if (isRetry && isPoolNotFound) {
        this.logger.warn(
          `Proposal ${proposal.id} retry failed with pool_not_found - marking as REJECTED. ` +
            `Token no longer has sufficient liquidity for swap.`
        );

        proposal.status = ProposalStatus.REJECTED;
        proposal.metadata.executionError = {
          message: error.message,
          timestamp: new Date().toISOString(),
          errorCode: 'POOL_NOT_FOUND',
          userFriendlyMessage:
            'This swap proposal was rejected because the token no longer has sufficient ' +
            'liquidity on any DEX. The token may have been delisted or the liquidity pool removed.',
        };

        await this.proposalRepository.save(proposal);

        // Refund governance fee back to proposal owner if it was paid.
        await this.governanceRefundService.refundProposalCreationFeeIfNeeded(proposal.id, {
          throwOnFailure: false,
        });

        this.logger.log(`Proposal ${proposal.id} marked as REJECTED due to insufficient liquidity`);
        return false;
      }

      await this.storeExecutionError(proposal, error);
      return false;
    }
  }

  /**
   * Group market operations by market and action type for batched execution
   */
  private groupBuySellOperations(options: MarketplaceActionDto[]): Record<
    string,
    {
      sells: MarketplaceActionDto[];
      buys: MarketplaceActionDto[];
      offers: MarketplaceActionDto[];
      cancelOffers: MarketplaceActionDto[];
      unlists: MarketplaceActionDto[];
      updates: MarketplaceActionDto[];
    }
  > {
    const grouped: Record<
      string,
      {
        sells: MarketplaceActionDto[];
        buys: MarketplaceActionDto[];
        offers: MarketplaceActionDto[];
        cancelOffers: MarketplaceActionDto[];
        unlists: MarketplaceActionDto[];
        updates: MarketplaceActionDto[];
      }
    > = {};

    for (const option of options) {
      const market = (option.market || 'wayup').toLowerCase(); // Normalize to lowercase
      if (!grouped[market]) {
        grouped[market] = { sells: [], buys: [], offers: [], cancelOffers: [], unlists: [], updates: [] };
      }

      if (option.exec === ExecType.SELL) {
        grouped[market].sells.push(option);
      } else if (option.exec === ExecType.BUY) {
        grouped[market].buys.push(option);
      } else if (option.exec === ExecType.OFFER) {
        grouped[market].offers.push(option);
      } else if (option.exec === ExecType.CANCEL_OFFER) {
        grouped[market].cancelOffers.push(option);
      } else if (option.exec === ExecType.UNLIST) {
        grouped[market].unlists.push(option);
      } else if (option.exec === ExecType.UPDATE_LISTING) {
        grouped[market].updates.push(option);
      }
    }

    return grouped;
  }

  /**
   * Execute STAKING proposal actions
   * Only runs on mainnet - testnet just logs completion
   */
  private async executeStakingProposal(proposal: Proposal): Promise<boolean> {
    if (!this.isMainnet) {
      this.logger.log(`[TESTNET] Staking proposal ${proposal.id} marked as completed (no actual execution on testnet)`);
      this.eventEmitter.emit('proposal.staking.testnet.completed', {
        proposalId: proposal.id,
        vaultId: proposal.vaultId,
        network: 'testnet',
      });
      return true;
    }

    this.logger.log(`[MAINNET] Executing staking proposal ${proposal.id}`);

    if (!proposal.metadata.fungibleTokens || proposal.metadata.fungibleTokens.length === 0) {
      this.logger.warn(`Staking proposal ${proposal.id} has no fungible tokens to stake`);
      return false;
    }

    try {
      // TODO: Implement actual staking logic
      // This would involve:
      // 1. Getting the treasury wallet
      // 2. Building staking transaction
      // 3. Signing and submitting to blockchain

      this.logger.log(`Staking ${proposal.metadata.fungibleTokens.length} token(s) for vault ${proposal.vaultId}`);

      for (const token of proposal.metadata.fungibleTokens) {
        this.logger.log(`Staking ${token.amount} of token ${token.id}`);
        // Actual staking implementation here
      }

      // Emit event for tracking
      this.eventEmitter.emit('proposal.staking.executed', {
        proposalId: proposal.id,
        vaultId: proposal.vaultId,
        tokens: proposal.metadata.fungibleTokens,
        network: 'mainnet',
      });

      this.logger.log(`Successfully executed staking proposal ${proposal.id}`);
      return true;
    } catch (error) {
      this.logger.error(`Error executing staking proposal ${proposal.id}: ${error.message}`, error.stack);
      await this.storeExecutionError(proposal, error);
      throw error;
    }
  }

  /**
   * Execute DISTRIBUTION proposal actions
   * Distributes ADA from treasury wallet to VT holders proportionally
   * Uses batched transactions to handle large numbers of recipients
   */
  private async executeDistributionProposal(proposal: Proposal): Promise<boolean> {
    const networkLabel = this.isMainnet ? 'MAINNET' : 'TESTNET';
    this.logger.log(`[${networkLabel}] Executing distribution proposal ${proposal.id}`);

    if (!proposal.metadata.distributionLovelaceAmount) {
      this.logger.warn(`Distribution proposal ${proposal.id} has no lovelace amount to distribute`);
      return false;
    }

    try {
      // Execute the distribution via DistributionService
      const success = await this.distributionService.executeDistribution(proposal);

      if (success) {
        this.logger.log(`Successfully executed distribution proposal ${proposal.id}`);
      } else {
        // Check if there are pending retries
        const status = await this.distributionService.getDistributionStatus(proposal.id);

        // Batches still to be sent or whose submission is not yet confirmed keep the
        // proposal PASSED, so the retry cron resumes them (under the execution lock).
        // Marking it EXECUTED here would strand those holders: the cron only looks
        // at PASSED proposals.
        if (status.unresolvedBatches > 0) {
          this.logger.warn(
            `Distribution proposal ${proposal.id} has ${status.unresolvedBatches} unfinished batch(es) ` +
              `(${status.pendingRetry} pending retry). Will be resumed automatically.`
          );
          return false;
        }

        if (status.failedBatches > 0 && status.completedBatches > 0) {
          // Partial success - some batches completed
          this.logger.warn(
            `Distribution proposal ${proposal.id} partially completed: ` +
              `${status.completedBatches}/${status.totalBatches} batches succeeded, ` +
              `${status.failedBatches} failed after max retries`
          );

          // Emit partial completion event
          this.eventEmitter.emit('proposal.distribution.partial', {
            proposalId: proposal.id,
            vaultId: proposal.vaultId,
            completedBatches: status.completedBatches,
            failedBatches: status.failedBatches,
            totalDistributed: status.totalDistributed,
            network: networkLabel.toLowerCase(),
          });

          // Consider partial success as overall success
          return true;
        }
      }

      return success;
    } catch (error) {
      this.logger.error(`Error executing distribution proposal ${proposal.id}: ${error.message}`, error.stack);
      await this.storeExecutionError(proposal, error);
      throw error;
    }
  }

  /**
   * Execute BURNING proposal actions
   * Extracts selected assets directly to burn wallet
   */
  private async executeBurningProposal(proposal: Proposal): Promise<boolean> {
    const burnWallet = this.isMainnet ? this.BURN_WALLET_MAINNET : this.BURN_WALLET_TESTNET;
    const networkLabel = this.isMainnet ? 'MAINNET' : 'TESTNET';

    this.logger.log(
      `[${networkLabel}] Executing burning proposal ${proposal.id} - extracting assets to burn wallet ${burnWallet}`
    );

    if (!proposal.metadata.burnAssets || proposal.metadata.burnAssets.length === 0) {
      this.logger.warn(`Burning proposal ${proposal.id} has no assets to burn`);
      return false;
    }

    const assetIds = proposal.metadata.burnAssets;
    this.logger.log(`Burning ${assetIds.length} asset(s) from vault ${proposal.vaultId}`);

    try {
      // Validate that all assets are in LOCKED status
      const assets = await this.assetRepository.find({
        where: { id: In(assetIds) },
        select: ['id', 'status', 'name'],
      });

      const notLockedAssets = assets.filter(asset => asset.status !== AssetStatus.LOCKED);

      if (notLockedAssets.length > 0) {
        const rejectionReason = `Assets not in LOCKED status: ${notLockedAssets.map(a => a.name || a.id).join(', ')}`;
        this.logger.warn(
          `Burning proposal ${proposal.id} rejected: ${notLockedAssets.length} asset(s) are not in LOCKED status`
        );

        // Store execution error before rejecting so users can see the reason
        await this.storeExecutionError(proposal, new Error(rejectionReason));

        // Move proposal to REJECTED status
        await this.proposalRepository.update({ id: proposal.id }, { status: ProposalStatus.REJECTED });

        // Refund governance fee back to proposal owner if it was paid.
        await this.governanceRefundService.refundProposalCreationFeeIfNeeded(proposal.id, {
          throwOnFailure: false,
        });

        const tokenHolderIds = await this.snapshotService.getTokenHolderIdsFromSnapshot(proposal.snapshot);
        this.eventEmitter.emit('proposal.rejected', {
          address: proposal.vault?.owner?.address || null,
          vaultId: proposal.vaultId,
          vaultName: proposal.vault?.name || null,
          proposalId: proposal.id,
          proposalName: proposal.title,
          creatorId: proposal.creatorId,
          tokenHolderIds,
          reason: rejectionReason,
        });

        throw new Error('PROPOSAL_REJECTED_ASSETS_NOT_LOCKED');
      }

      const extractionResult = await this.treasuryExtractionService.extractAssetsFromVault({
        vaultId: proposal.vaultId,
        assetIds: assetIds,
        treasuryAddress: burnWallet,
        skipOnchain: true, // Allow Burning on testnet
        isBurn: true,
      });

      this.logger.log(
        `Successfully extracted ${extractionResult.extractedAssets.length} assets to burn wallet in transaction ${extractionResult.txHash}`
      );

      // Update assets status to BURNED
      await this.assetRepository.update({ id: In(assetIds) }, { status: AssetStatus.BURNED });

      // Emit event for tracking
      this.eventEmitter.emit('proposal.burning.executed', {
        proposalId: proposal.id,
        vaultId: proposal.vaultId,
        assetIds: assetIds,
        burnWallet: burnWallet,
        txHash: extractionResult.txHash,
        network: networkLabel.toLowerCase(),
      });

      this.logger.log(`Successfully executed burning proposal ${proposal.id}`);
      return true;
    } catch (error) {
      this.logger.error(`Error executing burning proposal ${proposal.id}: ${error.message}`, error.stack);
      await this.storeExecutionError(proposal, error);
      throw error;
    }
  }

  /**
   * Execute TERMINATION proposal actions
   * Initiates the vault termination flow:
   * 1. NFTs burn
   * 2. LP removal (VyFi)
   * 3. VT burn (from LP return)
   * 4. ADA to treasury
   * 5. Create termination claims for VT holders
   * 6. Users claim VT -> ADA
   * 7. Vault NFT burn
   * 8. Treasury cleanup
   *
   * Note: Returns false to keep proposal in PASSED status during the multi-step process.
   * Proposal will be marked as EXECUTED only after step 9 completes via event listener.
   */
  private async executeTerminationProposal(proposal: Proposal): Promise<boolean> {
    const networkLabel = this.isMainnet ? 'MAINNET' : 'TESTNET';

    this.logger.log(`[${networkLabel}] Executing termination proposal ${proposal.id} for vault ${proposal.vaultId}`);

    try {
      // Initiate the termination flow via TerminationService
      await this.terminationService.initiateTermination(proposal.vaultId, proposal.id);

      // Emit event for tracking
      this.eventEmitter.emit('proposal.termination.initiated', {
        proposalId: proposal.id,
        vaultId: proposal.vaultId,
        network: networkLabel.toLowerCase(),
      });

      this.logger.log(`Successfully initiated termination for vault ${proposal.vaultId}`);

      // Return false to keep proposal in PASSED status during the multi-step termination process
      // It will be marked as EXECUTED after treasury cleanup completes
      return false;
    } catch (error) {
      this.logger.error(`Error executing termination proposal ${proposal.id}: ${error.message}`, error.stack);
      throw error;
    }
  }

  /**
   * Execute EXPANSION proposal actions
   * Delegates to ExpansionService for all expansion logic
   */
  async executeExpansionProposal(proposal: Proposal): Promise<boolean> {
    try {
      return await this.expansionService.executeExpansion(proposal);
    } catch (error) {
      await this.storeExecutionError(proposal, error);
      throw error;
    }
  }

  /**
   * Execute CANCEL_EXPANSION proposal actions (Cardano).
   * Shortens the running expansion so its window ends now. The lifecycle cron
   * (handleExpansionToLocked) then closes it the normal way on its next tick:
   * expansion claims, datum -> SUCCESSFUL, vault -> locked, distribution.
   * If the targeted expansion already ended while the vote ran, there is nothing to do.
   */
  async executeCancelExpansionProposal(proposal: Proposal): Promise<boolean> {
    try {
      const vault: Pick<Vault, 'id' | 'vault_status' | 'expansion_phase_start' | 'expansion_duration'> =
        await this.vaultRepository.findOne({
          where: { id: proposal.vaultId },
          select: ['id', 'vault_status', 'expansion_phase_start', 'expansion_duration'],
        });

      if (!vault) {
        throw new Error(`Vault ${proposal.vaultId} not found`);
      }

      if (vault.vault_status !== VaultStatus.expansion || !vault.expansion_phase_start) {
        this.logger.log(
          `Cancel expansion proposal ${proposal.id}: vault ${vault.id} is no longer in expansion ` +
            `(status ${vault.vault_status}); nothing to cancel`
        );
        return true;
      }

      const targetExpansionId = proposal.metadata?.cancelExpansion?.expansionProposalId;
      const runningExpansion: Pick<Proposal, 'id' | 'executionDate'> | null = await this.proposalRepository.findOne({
        where: { vaultId: vault.id, proposalType: ProposalType.EXPANSION, status: ProposalStatus.EXECUTED },
        order: { executionDate: 'DESC' },
        select: ['id', 'executionDate'],
      });
      if (targetExpansionId && runningExpansion?.id !== targetExpansionId) {
        this.logger.log(
          `Cancel expansion proposal ${proposal.id}: the targeted expansion ${targetExpansionId} already ended ` +
            `(running expansion is ${runningExpansion?.id ?? 'none'}); nothing to cancel`
        );
        return true;
      }

      const start = new Date(vault.expansion_phase_start).getTime();
      const newDuration = Math.max(1, Date.now() - start);
      const currentDuration = Number(vault.expansion_duration ?? 0);
      if (currentDuration > 0 && currentDuration <= newDuration) {
        this.logger.log(`Cancel expansion proposal ${proposal.id}: expansion of vault ${vault.id} has already ended`);
        return true;
      }

      await this.vaultRepository.update({ id: vault.id }, { expansion_duration: newDuration });
      this.logger.log(
        `Cancel expansion proposal ${proposal.id}: vault ${vault.id} expansion window now ends ` +
          `${new Date(start + newDuration).toISOString()} (was ${new Date(start + currentDuration).toISOString()}); ` +
          `lifecycle will close it on its next run`
      );
      return true;
    } catch (error) {
      await this.storeExecutionError(proposal, error);
      throw error;
    }
  }

  /**
   * Execute ASSET_WHITELIST_UPDATE proposal actions
   * Inserts new policy IDs into the assets_whitelist table for the vault
   * This is an off-chain only operation - no blockchain transaction is submitted
   */
  async executeAssetWhitelistUpdateProposal(proposal: Proposal): Promise<boolean> {
    const whitelistItems = proposal.metadata?.assetsWhitelist;

    if (!whitelistItems || whitelistItems.length === 0) {
      const err = new Error(
        'This proposal has no assetsWhitelist payload in metadata; it cannot be executed as an asset whitelist update.'
      );
      this.logger.warn(`Asset whitelist update proposal ${proposal.id} has no whitelist entries in metadata`);
      await this.storeExecutionError(proposal, err);
      throw err;
    }

    const vault: Pick<Vault, 'id' | 'is_expandable_asset_whitelist'> = await this.vaultRepository.findOne({
      where: { id: proposal.vaultId },
      select: ['id', 'is_expandable_asset_whitelist'],
    });

    if (!vault) {
      const err = new Error(`Vault ${proposal.vaultId} not found`);
      await this.storeExecutionError(proposal, err);
      throw err;
    }

    if (!vault.is_expandable_asset_whitelist) {
      const err = new Error(
        'This vault is not marked as expandable; asset whitelist update proposals cannot be executed.'
      );
      await this.storeExecutionError(proposal, err);
      throw err;
    }

    let insertedCount = 0;

    try {
      for (const item of whitelistItems) {
        const result = await this.assetsWhitelistRepository
          .createQueryBuilder()
          .insert()
          .values({
            vault: { id: vault.id },
            policy_id: item.policyId,
            collection_name: item.collectionName ?? null,
            valuation_method: item.valuationMethod || 'market',
            custom_price_ada: item.customPriceAda ?? null,
            custom_price_native_wei: item.customPriceNativeWei ?? null,
            lp_pool_onchain_id: item.lpPoolOnchainId ?? null,
          })
          .orIgnore()
          .execute();

        if (result.identifiers.length > 0) {
          insertedCount += 1;
        }
      }
    } catch (error) {
      await this.storeExecutionError(proposal, error);
      throw error;
    }

    if (insertedCount === 0) {
      this.logger.warn(
        `Asset whitelist update proposal ${proposal.id} did not insert any new whitelist entries (policies may already exist in whitelist)`
      );
    } else {
      this.logger.log(
        `Asset whitelist update proposal ${proposal.id} successfully inserted ${insertedCount} new policy ID(s) into whitelist`
      );
    }

    return true;
  }

  async executeAcquireExpansionProposal(proposal: Proposal): Promise<boolean> {
    try {
      return await this.expansionService.executeAcquireExpansion(proposal);
    } catch (error) {
      await this.storeExecutionError(proposal, error);
      throw error;
    }
  }

  /**
   * Store execution error in proposal metadata
   * Tracks error details including message, timestamp, error code, user-friendly message, and attempt count
   */
  async storeExecutionError(proposal: Proposal, error: Error): Promise<void> {
    try {
      const metadata = proposal.metadata || {};

      // Categorize error and assign error code
      const errorCode = this.categorizeError(error);

      // Get user-friendly error message
      const userFriendlyMessage = this.getUserFriendlyErrorMessage(errorCode);

      // Create execution error object
      const executionError = {
        message: error.message || 'Unknown error',
        userFriendlyMessage,
        timestamp: new Date().toISOString(),
        errorCode,
      };

      // Update proposal metadata
      await this.proposalRepository.update(
        { id: proposal.id },
        {
          metadata: {
            ...metadata,
            executionError,
          },
        }
      );

      this.logger.log(`Stored execution error for proposal ${proposal.id}: [${errorCode}] ${userFriendlyMessage}`);
    } catch (metadataError) {
      this.logger.error(
        `Failed to store execution error for proposal ${proposal.id}: ${metadataError.message}`,
        metadataError.stack
      );
    }
  }

  /**
   * Get user-friendly error message for error codes
   */
  private getUserFriendlyErrorMessage(errorCode: string): string {
    const errorMessages: Record<string, string> = {
      VAULT_NOT_EXPANDABLE:
        'This vault does not allow whitelist expansion. Asset whitelist update proposals cannot run on this vault.',
      WHITELIST_METADATA_MISSING:
        'This proposal is missing whitelist data in metadata, so it cannot be executed. Recreate the proposal if needed.',
      WHITELIST_NO_NEW_ENTRIES:
        'Every policy in this proposal was already on the vault whitelist, so nothing was left to apply.',
      WHITELIST_DUPLICATE_KEY:
        'A database constraint blocked a whitelist row (duplicate policy for this vault). Contact support if this persists.',
      INSUFFICIENT_FUNDS: 'Insufficient ADA in treasury to cover transaction fees.',
      ASSET_NOT_AVAILABLE: 'Assets no longer available or already sold.',
      ASSET_ALREADY_LISTED: 'Assets already listed on marketplace. Unlist them first.',
      POOL_NOT_FOUND: 'Token has no liquidity pool on any DEX. Token may be delisted or liquidity removed.',
      NETWORK_ERROR: 'Network error. Will retry automatically.',
      API_ERROR: 'External API error. Will retry automatically.',
      TRANSACTION_ERROR: 'Transaction failed to submit. Will retry automatically.',
      WALLET_ERROR: 'Error accessing treasury wallet. Check configuration.',
      INVALID_ASSET_STATUS: 'Assets must be locked in vault first.',
      NO_VALID_OPERATIONS:
        'This marketplace proposal cannot be executed because all requested operations became invalid (assets already listed/unlisted or not available).',
      PRICE_EXCEEDED:
        'One or more NFTs now have a listing price higher than the maximum price specified in the proposal.',
      OFFER_OPERATION_SKIPPED:
        'One or more offer or cancel-offer operations could not be executed (NFT not found on WayUp, offer not active, or invalid offer price).',
      CONTRACT_ERROR: 'Smart contract validation error.',
      EXECUTION_ERROR: 'Unexpected error. Review details or contact support.',
    };

    return errorMessages[errorCode] || errorMessages.EXECUTION_ERROR;
  }

  /**
   * Categorize error and assign appropriate error code
   */
  private categorizeError(error: Error): string {
    const errorMessage = error.message || '';
    const errorStack = error.stack || '';

    // Asset whitelist update (execution-time validation)
    if (errorMessage.includes('has no assetsWhitelist payload')) {
      return 'WHITELIST_METADATA_MISSING';
    }

    if (
      errorMessage.includes('not marked as expandable') ||
      errorMessage.toLowerCase().includes('whitelist update proposals cannot be executed')
    ) {
      return 'VAULT_NOT_EXPANDABLE';
    }

    if (
      errorMessage.includes('No new whitelist rows were inserted') ||
      errorMessage.includes('already exists for this vault')
    ) {
      return 'WHITELIST_NO_NEW_ENTRIES';
    }

    if (errorMessage.includes('23505') || errorMessage.toLowerCase().includes('duplicate key')) {
      return 'WHITELIST_DUPLICATE_KEY';
    }

    // Insufficient funds errors
    if (
      errorMessage.toLowerCase().includes('insufficient') ||
      errorMessage.toLowerCase().includes('not enough ada') ||
      errorMessage.toLowerCase().includes('utxo balance insufficient') ||
      errorMessage.includes('MIN_UTXO')
    ) {
      return 'INSUFFICIENT_FUNDS';
    }

    // Asset already sold/not found errors
    if (
      errorMessage.includes('Listing not found') ||
      errorMessage.includes('"code":"NOT_FOUND"') ||
      errorMessage.toLowerCase().includes('already sold') ||
      errorMessage.toLowerCase().includes('asset not found')
    ) {
      return 'ASSET_NOT_AVAILABLE';
    }

    // DexHunter pool not found errors (no liquidity)
    if (
      errorMessage.toLowerCase().includes('pool_not_found') ||
      errorMessage.toLowerCase().includes('pool not found') ||
      errorMessage.toLowerCase().includes('no liquidity')
    ) {
      return 'POOL_NOT_FOUND';
    }

    // Asset already listed
    if (errorMessage.includes('already listed') || errorMessage.includes('ALREADY_LISTED')) {
      return 'ASSET_ALREADY_LISTED';
    }

    // Network/API errors
    if (
      errorMessage.toLowerCase().includes('network') ||
      errorMessage.toLowerCase().includes('timeout') ||
      errorMessage.toLowerCase().includes('fetch failed') ||
      errorMessage.toLowerCase().includes('econnrefused') ||
      errorMessage.toLowerCase().includes('enotfound') ||
      errorStack.toLowerCase().includes('fetch')
    ) {
      return 'NETWORK_ERROR';
    }

    // Blockfrost API errors
    if (
      errorMessage.toLowerCase().includes('blockfrost') ||
      errorMessage.toLowerCase().includes('api error') ||
      errorMessage.includes('rate limit')
    ) {
      return 'API_ERROR';
    }

    // Transaction errors
    if (
      errorMessage.toLowerCase().includes('transaction') ||
      errorMessage.toLowerCase().includes('tx ') ||
      errorMessage.toLowerCase().includes('not confirmed') ||
      errorMessage.toLowerCase().includes('failed to submit')
    ) {
      return 'TRANSACTION_ERROR';
    }

    // Treasury/Wallet errors
    if (
      errorMessage.toLowerCase().includes('treasury') ||
      errorMessage.toLowerCase().includes('wallet') ||
      errorMessage.toLowerCase().includes('address')
    ) {
      return 'WALLET_ERROR';
    }

    // Asset status errors
    if (
      errorMessage.toLowerCase().includes('not locked') ||
      errorMessage.toLowerCase().includes('invalid status') ||
      errorMessage.includes('ASSETS_NOT_LOCKED')
    ) {
      return 'INVALID_ASSET_STATUS';
    }

    // No valid marketplace operations (all skipped)
    if (
      errorMessage.toLowerCase().includes('no valid marketplace operations') ||
      errorMessage.toLowerCase().includes('all operations skipped')
    ) {
      return 'NO_VALID_OPERATIONS';
    }

    // Buy price exceeded max from proposal
    if (
      errorMessage.toLowerCase().includes('exceeds proposal max') ||
      errorMessage.toLowerCase().includes('price exceeded')
    ) {
      return 'PRICE_EXCEEDED';
    }

    // Offer operations skipped at execution
    if (
      errorMessage.toLowerCase().includes('cannot execute all offer operations') ||
      errorMessage.includes('PROPOSAL_REJECTED_OFFER_OPERATION_SKIPPED')
    ) {
      return 'OFFER_OPERATION_SKIPPED';
    }

    // Contract/Smart contract errors
    if (
      errorMessage.toLowerCase().includes('script') ||
      errorMessage.toLowerCase().includes('contract') ||
      errorMessage.toLowerCase().includes('datum')
    ) {
      return 'CONTRACT_ERROR';
    }

    // Default to generic execution error
    return 'EXECUTION_ERROR';
  }

  onModuleDestroy(): void {
    // Clean up all proposal-related cron jobs
    this.schedulerService.cleanupAllJobs();
  }

  private async rejectMarketplaceProposal(proposal: Proposal, reason: string, errorCode: string): Promise<never> {
    this.logger.warn(`Marketplace proposal ${proposal.id} rejected: ${reason}`);

    await this.storeExecutionError(proposal, new Error(reason));
    await this.proposalRepository.update({ id: proposal.id }, { status: ProposalStatus.REJECTED });

    // Refund governance fee back to proposal owner if it was paid.
    await this.governanceRefundService.refundProposalCreationFeeIfNeeded(proposal.id, {
      throwOnFailure: false,
    });

    this.eventEmitter.emit('proposal.rejected', {
      address: proposal.vault?.owner?.address || null,
      vaultId: proposal.vaultId,
      vaultName: proposal.vault?.name || null,
      proposalId: proposal.id,
      proposalName: proposal.title,
      creatorId: proposal.creatorId,
      tokenHolderIds: [],
      reason,
    });

    throw new Error(errorCode);
  }
}
