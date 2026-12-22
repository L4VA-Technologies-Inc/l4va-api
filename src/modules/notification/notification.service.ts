import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Novu } from '@novu/api';
import { EventsControllerTriggerResponse } from '@novu/api/models/operations';
import { In, Repository } from 'typeorm';

import { User } from '@/database/user.entity';

export interface INotificationBody {
  address?: string;
  title: string;
  description: string;
  vaultId?: string;
  /** Lets the in-app notification open the proposal itself instead of the vault page. */
  proposalId?: string;
  vaultName?: string;
  contributorIds?: string[];
  tokenHolderIds?: string[];
}

export interface IEmailNotificationBody {
  email: string;
  address: string;
  firstName: string;
  status: string;
  vaultTokenTicker: string;
  vaultUrl: string;
  failed_at: any;
  vaultName: string;
}

export interface IEmailVerificationBody {
  email: string;
  address: string;
  firstName: string;
  verificationUrl: string;
  expiresInHours: number;
}

export type GovernanceActionStatus = 'started' | 'executed' | 'rejected' | 'ending_soon';

export interface IGovernanceEmailBody {
  email: string;
  address: string;
  firstName: string;
  vaultName: string;
  vaultUrl: string;
  proposalName: string;
  actionStatus: GovernanceActionStatus;
  headline: string;
  statusPhrase: string;
  timeAt: string;
}

@Injectable()
export class NotificationService {
  private readonly novu: Novu;
  private readonly logger = new Logger(NotificationService.name);

  private getEmailFooterPayload(): { currentYear: number; footerCopyright: string; content: string } {
    const currentYear = new Date().getFullYear();
    const footerCopyright = `Copyright © ${currentYear}. All Rights Reserved by L4VA`;
    return {
      currentYear,
      footerCopyright,
      content: footerCopyright,
    };
  }

  constructor() {
    this.novu = new Novu({
      secretKey: process.env['NOVU_API_KEY'],
    });
  }

  @InjectRepository(User)
  private readonly userRepository: Repository<User>;

  async sendNotification(body: INotificationBody): Promise<any> {
    try {
      const res = await this.novu.trigger({
        workflowId: 'l4va',
        to: body.address,
        payload: { ...body },
      });
      return res;
    } catch (err) {
      this.logger.warn(`Notification to ${body.address} failed: ${(err as Error)?.message ?? err}`);
      return err;
    }
  }

  async sendBulkNotification(body: INotificationBody, bulkOptions: string[]): Promise<void> {
    if (!bulkOptions || !Array.isArray(bulkOptions)) {
      this.logger.warn('Bulk options are invalid. No notifications will be sent.');
      return;
    }

    const recipientIds = [...new Set(bulkOptions.filter(id => typeof id === 'string' && id.trim().length > 0))];
    if (recipientIds.length === 0) {
      this.logger.debug('Bulk notification skipped: recipient list is empty.');
      return;
    }

    const users = await this.userRepository.findBy({
      id: In(recipientIds),
    });

    if (users.length === 0) {
      this.logger.warn('No valid users found for bulk notification.');
      return;
    }

    const usersWithAddress = users.filter(user => !!user.address);
    if (usersWithAddress.length === 0) {
      this.logger.warn(
        `Bulk notification skipped: resolved ${users.length} user(s), but none have a wallet address on profile.`
      );
      return;
    }

    if (usersWithAddress.length < users.length) {
      this.logger.debug(
        `Bulk notification: ${users.length - usersWithAddress.length} user(s) skipped due to missing wallet address.`
      );
    }

    await Promise.all(
      usersWithAddress.map(async user => {
        await this.sendNotification({ ...body, address: user.address });
      })
    );
  }

  /**
   * Trigger an email workflow for a bare address (subscriberId = email). Unlike
   * the send* helpers this throws, so callers can tell a failed send apart.
   * `idempotencyKey` makes Novu drop a repeat of the same trigger.
   */
  async triggerEmailWorkflow(
    workflowId: string,
    email: string,
    payload: Record<string, unknown>,
    idempotencyKey?: string
  ): Promise<string | undefined> {
    const res = await this.novu.trigger(
      {
        workflowId,
        to: { subscriberId: email, email },
        payload,
      },
      idempotencyKey
    );
    return res.result?.transactionId;
  }

  async sendFailedEmailNotification(body: IEmailNotificationBody): Promise<EventsControllerTriggerResponse> {
    try {
      const footerPayload = this.getEmailFooterPayload();
      const res = await this.novu.trigger({
        workflowId: 'failed',
        to: {
          subscriberId: body.address,
          email: body.email,
        },
        payload: {
          email: body.email,
          firstName: body.firstName,
          status: body.status,
          vaultTokenTicker: body.vaultTokenTicker,
          vaultUrl: body.vaultUrl,
          failed_at: body.failed_at || new Date(),
          vaultName: body.vaultName,
          ...footerPayload,
        },
      });
      return res;
    } catch (err) {
      return err;
    }
  }

  async sendPhaseEmailNotification(body: any): Promise<EventsControllerTriggerResponse> {
    try {
      const footerPayload = this.getEmailFooterPayload();
      const res = await this.novu.trigger({
        workflowId: 'phase',
        to: {
          subscriberId: body.address,
          email: body.email,
        },
        payload: {
          firstName: body.firstName,
          vaultUrl: body.vaultUrl,
          vaultName: body.vaultName,
          phase: body.phase,
          phaseStatus: body.phaseStatus,
          timeAt: body.timeAt,
          ...footerPayload,
        },
      });
      return res;
    } catch (err) {
      return err;
    }
  }

  async sendLaunchEmailNotification(body: any): Promise<EventsControllerTriggerResponse> {
    try {
      const footerPayload = this.getEmailFooterPayload();
      const res = await this.novu.trigger({
        workflowId: 'created',
        to: {
          subscriberId: body.address,
          email: body.email,
        },
        payload: {
          firstName: body.firstName,
          vaultUrl: body.vaultUrl,
          vaultName: body.vaultName,
          timeAt: body.timeAt,
          ...footerPayload,
        },
      });
      return res;
    } catch (err) {
      return err;
    }
  }

  /**
   * Unlike the other senders this one throws, so callers can tell the user the email was not sent.
   */
  async sendEmailVerification(body: IEmailVerificationBody): Promise<EventsControllerTriggerResponse> {
    const footerPayload = this.getEmailFooterPayload();
    let res: EventsControllerTriggerResponse;
    try {
      res = await this.novu.trigger({
        workflowId: 'email-confrim',
        to: {
          subscriberId: body.address,
          email: body.email,
        },
        payload: {
          firstName: body.firstName,
          email: body.email,
          verificationUrl: body.verificationUrl,
          expiresInHours: body.expiresInHours,
          ...footerPayload,
        },
      });
    } catch (err) {
      // SDK wraps unexpected error bodies (e.g. "workflow not found") as "Response validation failed"; surface the raw body
      const raw = err?.rawValue ?? err?.body;
      throw new Error(`${err?.message || err}${raw ? `: ${typeof raw === 'string' ? raw : JSON.stringify(raw)}` : ''}`);
    }

    // Novu answers 201 even when nothing is sent (e.g. workflow missing/inactive), so check the status explicitly
    if (res.result?.status !== 'processed') {
      const details = res.result?.error?.join('; ');
      throw new Error(`Novu trigger status "${res.result?.status}"${details ? `: ${details}` : ''}`);
    }

    return res;
  }

  async sendGovernanceEmailNotification(body: IGovernanceEmailBody): Promise<EventsControllerTriggerResponse> {
    try {
      const footerPayload = this.getEmailFooterPayload();
      const res = await this.novu.trigger({
        workflowId: 'governance',
        to: {
          subscriberId: body.address,
          email: body.email,
        },
        payload: {
          firstName: body.firstName,
          vaultUrl: body.vaultUrl,
          vaultName: body.vaultName,
          proposalName: body.proposalName,
          actionStatus: body.actionStatus,
          headline: body.headline,
          statusPhrase: body.statusPhrase,
          timeAt: body.timeAt,
          ...footerPayload,
        },
      });
      return res;
    } catch (err) {
      this.logger.error(`Failed to send governance email to ${body.email}: ${err?.message || err}`);
      return err;
    }
  }

  async sendBulkGovernanceEmailNotification(
    body: Omit<IGovernanceEmailBody, 'email' | 'address' | 'firstName'>,
    recipientIds: string[]
  ): Promise<void> {
    if (!recipientIds || !Array.isArray(recipientIds)) {
      this.logger.warn('Governance email recipients are invalid. No emails will be sent.');
      return;
    }

    const uniqueIds = [...new Set(recipientIds.filter(id => typeof id === 'string' && id.trim().length > 0))];
    if (uniqueIds.length === 0) {
      this.logger.debug('Governance email skipped: recipient list is empty.');
      return;
    }

    const users = await this.userRepository.findBy({ id: In(uniqueIds) });
    const usersWithEmail = users.filter(user => !!user.email && !!user.address);

    if (usersWithEmail.length === 0) {
      this.logger.debug(
        `Governance email skipped: resolved ${users.length} user(s), but none have an email on profile.`
      );
      return;
    }

    await Promise.all(
      usersWithEmail.map(user =>
        this.sendGovernanceEmailNotification({
          ...body,
          email: user.email,
          address: user.address,
          firstName: user.name,
        })
      )
    );
  }
}
