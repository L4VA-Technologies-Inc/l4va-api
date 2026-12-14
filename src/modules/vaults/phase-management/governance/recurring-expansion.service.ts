import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThanOrEqual, Repository } from 'typeorm';

import { EvmGovernanceExecutionService } from './evm-governance-execution.service';

import { Proposal } from '@/database/proposal.entity';
import { ExpansionScheduleStatus, VaultExpansionSchedule } from '@/database/vault-expansion-schedule.entity';
import { Vault } from '@/database/vault.entity';
import { IndexVaultService } from '@/modules/vaults/index-vault/index-vault.service';
import { ProposalStatus } from '@/types/proposal.types';
import { VaultStatus } from '@/types/vault.types';

/** Statuses after which a vault never returns to locked: the series ends. */
const ENDED_STATUSES = [VaultStatus.terminating, VaultStatus.burned, VaultStatus.failed];

/**
 * Opens the later rounds of recurring acquire expansions (the first opens when the approving
 * proposal executes). A round opens once `next_run_at` has passed and the vault is locked again
 * with its post-lock work done; until then the schedule waits, so rounds never overlap.
 * Closing a round needs nothing here: the lifecycle cron prices it at NAV and closes the cycle.
 */
@Injectable()
export class RecurringExpansionService {
  private readonly logger = new Logger(RecurringExpansionService.name);
  private running = false;

  constructor(
    @InjectRepository(VaultExpansionSchedule)
    private readonly scheduleRepository: Repository<VaultExpansionSchedule>,
    @InjectRepository(Vault)
    private readonly vaultRepository: Repository<Vault>,
    @InjectRepository(Proposal)
    private readonly proposalRepository: Repository<Proposal>,
    private readonly execution: EvmGovernanceExecutionService,
    private readonly indexVaultService: IndexVaultService
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async openDueRounds(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const due = await this.scheduleRepository.find({
        where: { status: ExpansionScheduleStatus.active, nextRunAt: LessThanOrEqual(new Date()) },
      });
      for (const schedule of due) {
        try {
          await this.openRound(schedule);
        } catch (err) {
          this.logger.error(`Recurring expansion ${schedule.id}: ${(err as Error).message}`);
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async openRound(schedule: VaultExpansionSchedule): Promise<void> {
    const vault = await this.vaultRepository.findOne({
      where: { id: schedule.vaultId },
      select: ['id', 'vault_status', 'deleted'],
    });
    if (!vault || vault.deleted || ENDED_STATUSES.includes(vault.vault_status)) {
      await this.finish(schedule, ExpansionScheduleStatus.cancelled, 'the vault is no longer active');
      return;
    }
    if (schedule.maxRounds !== null && schedule.roundsOpened >= schedule.maxRounds) {
      await this.finish(schedule, ExpansionScheduleStatus.finished, null);
      return;
    }
    if (vault.vault_status !== VaultStatus.locked) {
      return this.noteWait(schedule, 'the previous round is still closing');
    }
    // A passed proposal (termination, distribution, re-weight...) waiting for the vault goes
    // first; otherwise back-to-back rounds could keep it waiting for ever.
    const queued = await this.proposalRepository.exist({
      where: { vaultId: vault.id, status: ProposalStatus.PASSED },
    });
    if (queued) return this.noteWait(schedule, 'a passed proposal runs first');
    const wait = await this.execution.acquireExpansionWaitReason(vault.id);
    if (wait) return this.noteWait(schedule, wait);

    const proposal = await this.proposalRepository.findOne({ where: { id: schedule.proposalId } });
    const cfg = proposal?.metadata?.acquireExpansion;
    if (!cfg?.recurring) {
      await this.finish(schedule, ExpansionScheduleStatus.cancelled, 'the approving proposal has no recurring terms');
      return;
    }
    // The NAV can fall between rounds: a round whose maximum no longer fits the expansion cap
    // would be clamped at close and its buyers would overpay. Wait instead (and log it).
    const fullVault = await this.vaultRepository.findOneOrFail({ where: { id: vault.id } });
    const maxWei = cfg.maxAda ? BigInt(Math.round(Number(cfg.maxAda))) * 10n ** 12n : null;
    if (maxWei === null || maxWei > (await this.indexVaultService.maxNavRaiseWei(fullVault, 9_000))) {
      this.logger.warn(`Recurring expansion ${schedule.id}: round maximum is above the vault's current expansion cap`);
      return this.noteWait(schedule, 'the round maximum is above what the vault can issue at its current value');
    }

    // Claim the round first: only the instance whose update matches opens it, so two API
    // instances (or a slow tick overlapping the next) cannot open two cycles.
    const previousRunAt = schedule.nextRunAt;
    const nextRunAt = new Date(Date.now() + schedule.intervalHours * 3_600_000);
    const claimed = await this.scheduleRepository.update(
      { id: schedule.id, status: ExpansionScheduleStatus.active, roundsOpened: schedule.roundsOpened },
      { roundsOpened: schedule.roundsOpened + 1, nextRunAt }
    );
    if (!claimed.affected) return;

    try {
      const { cycleId, txHash } = await this.execution.openAcquireExpansionRound(vault.id, cfg);
      const roundsOpened = schedule.roundsOpened + 1;
      const last = schedule.maxRounds !== null && roundsOpened >= schedule.maxRounds;
      await this.scheduleRepository.update(
        { id: schedule.id },
        {
          lastCycleId: cycleId.toString(),
          lastError: null,
          ...(last ? { status: ExpansionScheduleStatus.finished, nextRunAt: null } : {}),
        }
      );
      this.logger.log(
        `Recurring expansion ${schedule.id}: round ${roundsOpened} opened for vault ${vault.id} cycle=${cycleId} tx=${txHash}`
      );
    } catch (err) {
      // Give the round back; the next tick tries again.
      await this.scheduleRepository.update(
        { id: schedule.id },
        { roundsOpened: schedule.roundsOpened, nextRunAt: previousRunAt, lastError: (err as Error).message }
      );
      throw err;
    }
  }

  private async noteWait(schedule: VaultExpansionSchedule, reason: string): Promise<void> {
    if (schedule.lastError === reason) return;
    await this.scheduleRepository.update({ id: schedule.id }, { lastError: reason });
  }

  private async finish(
    schedule: VaultExpansionSchedule,
    status: ExpansionScheduleStatus,
    reason: string | null
  ): Promise<void> {
    await this.scheduleRepository.update(
      { id: schedule.id, status: In([ExpansionScheduleStatus.active, ExpansionScheduleStatus.paused]) },
      { status, nextRunAt: null, lastError: reason }
    );
    this.logger.log(`Recurring expansion ${schedule.id} ${status}${reason ? `: ${reason}` : ''}`);
  }
}
