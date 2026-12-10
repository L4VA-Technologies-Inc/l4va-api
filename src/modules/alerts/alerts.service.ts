import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import NodeCache from 'node-cache';

export interface SlackAlertData {
  [key: string]: any;
}

export type SlackAlertType =
  | 'catalyst_pilot_daily'
  | 'proposal_execution_gave_up'
  | 'proposal_waiting_too_long'
  | 'asset_price_fetch_failed'
  | 'asset_price_deviation_batch_exceeded'
  | 'wallet_fetch_failed'
  | 'general_error'
  | 'admin_utxos_exhausted'
  | 'expansion_invalid_vtprice'
  | 'multiplier_underflow_detected'
  | 'stake_reward_insufficient_funds'
  | 'redis_unavailable'
  | 'redis_recovered'
  | string;

/** RPC rate-limit failures within this window count towards one alert. */
const RATE_LIMIT_WINDOW_S = 60 * 60;
/** Rate-limited failures of the same alert type within the window before Slack hears about it. */
const RATE_LIMIT_ALERT_AFTER = 3;
const RATE_LIMIT_PATTERN =
  /too many (concurrent )?requests|rate limit|request exceeds defined limit|\bHTTP 429\b|\b429\b/i;

/** True when the alert is about an RPC rate limit: any string value (e.g. `error`) says so. */
function looksRateLimited(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  return Object.values(data as Record<string, unknown>).some(v =>
    typeof v === 'string'
      ? RATE_LIMIT_PATTERN.test(v)
      : Array.isArray(v) && v.some(x => typeof x === 'string' && RATE_LIMIT_PATTERN.test(x))
  );
}

@Injectable()
export class AlertsService {
  private readonly logger = new Logger(AlertsService.name);
  private readonly slackToken: string;
  private readonly slackChannel: string;
  private readonly nodeEnv: string;

  private readonly SLACK_ALERT_COOLDOWN = 60 * 60 * 1000; // 1 hour in milliseconds
  private lastSlackAlert = new Map<string, number>();
  private readonly rateLimitedCounts = new NodeCache({ checkperiod: 120 });

  constructor(private readonly configService: ConfigService) {
    this.slackToken = this.configService.get<string>('SLACK_BOT_TOKEN');
    this.slackChannel = `#${this.configService.get<string>('SLACK_CHANNEL')}`;
    this.nodeEnv = this.configService.get<string>('NODE_ENV');
  }

  /**
   * Send Slack alert with rate limiting to prevent spam
   * @param alertType Type of alert (used for cooldown tracking)
   * @param data Alert data to include in the message
   */
  private remainingTtl(key: string): number {
    const expires = this.rateLimitedCounts.getTtl(key);
    return expires ? Math.max(1, Math.ceil((expires - Date.now()) / 1000)) : RATE_LIMIT_WINDOW_S;
  }

  async sendAlert(alertType: SlackAlertType, data: SlackAlertData): Promise<void> {
    try {
      if (!this.slackToken) {
        this.logger.debug('Slack token not configured, skipping alert');
        return;
      }

      if (this.nodeEnv === 'development' || this.nodeEnv === 'dev') {
        this.logger.debug(`Development environment detected, skipping Slack alert for ${alertType}`);
        return;
      }

      // A single RPC rate limit (HTTP 429 / "too many requests") clears on its own and is not
      // worth a Slack message: log it, and alert only when the same alert keeps hitting it.
      if (looksRateLimited(data)) {
        const key = `rate-limited:${alertType}`;
        const count = (this.rateLimitedCounts.get<number>(key) ?? 0) + 1;
        // The window starts at the first hit; later hits keep its remaining TTL.
        this.rateLimitedCounts.set(key, count, count === 1 ? RATE_LIMIT_WINDOW_S : this.remainingTtl(key));
        if (count < RATE_LIMIT_ALERT_AFTER) {
          this.logger.warn(
            `Alert ${alertType} not sent: RPC rate limit (${count}/${RATE_LIMIT_ALERT_AFTER} this hour)`
          );
          return;
        }
        this.rateLimitedCounts.del(key);
        data = { ...data, note: `RPC rate-limited ${count} times within the last hour` };
      }

      // Check cooldown
      const lastAlertTime = this.lastSlackAlert.get(alertType) || 0;
      const now = Date.now();

      if (now - lastAlertTime < this.SLACK_ALERT_COOLDOWN) {
        this.logger.debug(`Slack alert for ${alertType} is on cooldown`);
        return;
      }

      // Format and send message
      const message = this.formatSlackMessage(alertType, data);

      const response = await axios.post(
        'https://slack.com/api/chat.postMessage',
        {
          channel: this.slackChannel,
          text: message.text,
          blocks: message.blocks,
        },
        {
          headers: {
            Authorization: `Bearer ${this.slackToken}`,
            'Content-Type': 'application/json',
          },
          timeout: 5000, // 5 second timeout for Slack API
        }
      );

      if (response.data.ok) {
        this.lastSlackAlert.set(alertType, now);
        this.logger.log(`Slack alert sent successfully for ${alertType}`);
      } else {
        this.logger.error(`Failed to send Slack alert: ${response.data.error}`);
        return;
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.logger.error(`Failed to send Slack alert: ${errorMessage}`);
    }
  }

  /**
   * Format Slack message with rich formatting
   * @param alertType Type of alert
   * @param data Alert data
   * @returns Formatted Slack message object
   */
  private formatSlackMessage(
    alertType: SlackAlertType,
    data: SlackAlertData
  ): {
    text: string;
    blocks: any[];
  } {
    const timestamp = new Date().toLocaleString();

    switch (alertType) {
      case 'asset_price_fetch_failed':
        return {
          text: `⚠️ Asset Price Fetch Failed`,
          blocks: [
            {
              type: 'header',
              text: {
                type: 'plain_text',
                text: '⚠️ Asset Price Fetch Failed',
                emoji: true,
              },
            },
            {
              type: 'section',
              fields: [
                {
                  type: 'mrkdwn',
                  text: `*Policy ID:*\n${data.policyId}`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Asset Name:*\n${data.assetName}`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Error:*\n${data.error}`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Timestamp:*\n${timestamp}`,
                },
              ],
            },
          ],
        };

      case 'asset_price_deviation_batch_exceeded': {
        const rejectedAssets = data.rejectedAssets || [];
        const assetListText = rejectedAssets
          .slice(0, 10)
          .map(
            (asset: any) =>
              `• ${asset.assetClass} ${asset.policyId}.${asset.assetId}: ` +
              `${asset.previousPrice}→${asset.nextPrice} ADA (${asset.direction} ${asset.deviationPercent}%, threshold ±${asset.thresholdPercent}%)`
          )
          .join('\n');
        const hasMore = rejectedAssets.length > 10;

        return {
          text: `🚨 Multiple Asset Price Deviations Detected - Manual Review Required`,
          blocks: [
            {
              type: 'header',
              text: {
                type: 'plain_text',
                text: `🚨 ${data.totalRejected} Asset Price Deviations Detected`,
                emoji: true,
              },
            },
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text:
                  `*⚠️ Automatic Action Taken:*\n` +
                  `${data.totalRejected} asset price updates exceeded deviation thresholds and were rejected to prevent potentially manipulated valuations from affecting TVL calculations.\n\n` +
                  `*Action:* ${data.action || 'price_updates_rejected_manual_review_required'}`,
              },
            },
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `*Rejected Assets${hasMore ? ` (showing 10 of ${data.totalRejected})` : ''}:*\n${assetListText}`,
              },
            },
            {
              type: 'context',
              elements: [
                {
                  type: 'mrkdwn',
                  text: `*Timestamp:* ${timestamp}`,
                },
              ],
            },
          ],
        };
      }

      case 'wallet_fetch_failed':
        return {
          text: `⚠️ Wallet Data Fetch Failed`,
          blocks: [
            {
              type: 'header',
              text: {
                type: 'plain_text',
                text: '⚠️ Wallet Data Fetch Failed',
                emoji: true,
              },
            },
            {
              type: 'section',
              fields: [
                {
                  type: 'mrkdwn',
                  text: `*Wallet Address:*\n${data.walletAddress}`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Error:*\n${data.error}`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Timestamp:*\n${timestamp}`,
                },
              ],
            },
          ],
        };

      case 'admin_utxos_exhausted':
        return {
          text: `🚨 Admin UTXOs Exhausted - Distribution Blocked`,
          blocks: [
            {
              type: 'header',
              text: {
                type: 'plain_text',
                text: '🚨 Admin UTXOs Exhausted',
                emoji: true,
              },
            },
            {
              type: 'section',
              fields: [
                {
                  type: 'mrkdwn',
                  text: `*Vault ID:*\n\`${data.vaultId}\``,
                },
                {
                  type: 'mrkdwn',
                  text: `*Excluded UTXOs:*\n${data.excludedUtxosCount}`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Claims Pending:*\n${data.claimCount}`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Retry Attempt:*\n${data.retryAttempt + 1}/3`,
                },
              ],
            },
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text:
                  `*⚠️ Action Required:*\n` +
                  `No valid admin UTXOs available after filtering spent UTXOs. ` +
                  `The distribution system cannot process contributor payments.\n\n` +
                  `*Next Steps:*\n` +
                  `• Check admin wallet for sufficient UTXOs\n` +
                  `• Wait for pending transactions to confirm\n` +
                  `• System will retry in next cron cycle (10 minutes)`,
              },
            },
            {
              type: 'context',
              elements: [
                {
                  type: 'mrkdwn',
                  text: `*Timestamp:* ${timestamp}`,
                },
              ],
            },
          ],
        };

      case 'general_error':
        return {
          text: `🚨 General Error`,
          blocks: [
            {
              type: 'header',
              text: {
                type: 'plain_text',
                text: '🚨 General Error',
                emoji: true,
              },
            },
            {
              type: 'section',
              fields: [
                {
                  type: 'mrkdwn',
                  text: `*Service:*\n${data.service || 'Unknown'}`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Error:*\n${data.error}`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Details:*\n${data.details || 'N/A'}`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Timestamp:*\n${timestamp}`,
                },
              ],
            },
          ],
        };

      case 'expansion_invalid_vtprice':
        return {
          text: `🚨 Expansion Invalid VT Price - Manual Review Required`,
          blocks: [
            {
              type: 'header',
              text: {
                type: 'plain_text',
                text: '🚨 Expansion Invalid VT Price',
                emoji: true,
              },
            },
            {
              type: 'section',
              fields: [
                {
                  type: 'mrkdwn',
                  text: `*Vault ID:*\n\`${data.vaultId}\``,
                },
                {
                  type: 'mrkdwn',
                  text: `*Proposal ID:*\n\`${data.proposalId}\``,
                },
                {
                  type: 'mrkdwn',
                  text: `*Invalid VT Price:*\n${data.vtPrice}`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Price Type:*\n${data.priceType}`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Limit Price:*\n${data.limitPrice || 'N/A'}`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Vault VT Price:*\n${data.vaultVtPrice || 'N/A'}`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Claims Created:*\n${data.claimCount}`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Assets Contributed:*\n${data.contributedAssetsCount}`,
                },
              ],
            },
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text:
                  `*⚠️ Critical Data Integrity Issue:*\n` +
                  `Expansion closing failed due to invalid VT price. Cannot calculate multipliers with price Infinity.\n\n` +
                  `*Automatic Actions Taken:*\n` +
                  `• Vault set to manual distribution mode\n` +
                  `• Expansion closed without multipliers\n` +
                  `• Claims saved but amounts may need recalculation\n\n` +
                  `*Required Manual Actions:*\n` +
                  `1. Investigate why VT price is invalid (${data.priceType === 'limit' ? 'limit price' : 'vault VT price'})\n` +
                  `2. Review expansion claims for vault ${data.vaultId}\n` +
                  `3. Manually calculate and update vault multipliers\n` +
                  `4. Update claim amounts if necessary\n` +
                  `5. Disable manual distribution mode when resolved`,
              },
            },
            {
              type: 'context',
              elements: [
                {
                  type: 'mrkdwn',
                  text: `*Close Reason:* ${data.closeReason} | *Timestamp:* ${timestamp}`,
                },
              ],
            },
          ],
        };

      case 'multiplier_underflow_detected':
        return {
          text: `🚨 Multiplier Underflow Detected - Manual Review Required`,
          blocks: [
            {
              type: 'header',
              text: {
                type: 'plain_text',
                text: '🚨 Multiplier Underflow Detected',
                emoji: true,
              },
            },
            {
              type: 'section',
              fields: [
                {
                  type: 'mrkdwn',
                  text: `*Vault ID:*\n\`${data.vaultId}\``,
                },
                {
                  type: 'mrkdwn',
                  text: `*Vault Name:*\n${data.vaultName}`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Total Claim Amount:*\n${data.totalClaimAmount.toLocaleString()} base units`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Expected Supply:*\n${data.totalSupplyWithDecimals.toLocaleString()} base units`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Claim Percentage:*\n${data.claimPercentage}%`,
                },
                {
                  type: 'mrkdwn',
                  text: `*VT Decimals:*\n${data.decimals}`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Contributors:*\n${data.contributorCount}`,
                },
              ],
            },
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text:
                  `*⚠️ Critical: Multiplier Underflow Detected*\n` +
                  `Vault claim amounts are less than 10% of total supply, indicating integer multiplier underflow.\n\n` +
                  `*Root Cause:*\n` +
                  `Price variance between contributed assets caused multipliers < 1.0 to floor to 0, ` +
                  `wiping out most token allocations.\n\n` +
                  `*Automatic Actions Taken:*\n` +
                  `• Distribution halted\n` +
                  `• Vault set to \`manual_distribution_mode = true\`\n` +
                  `• Claims saved but distribution will NOT proceed automatically\n\n` +
                  `*Required Manual Actions:*\n` +
                  `1. Review acquire_multiplier array (see details below)\n` +
                  `2. Determine if decimals need upgrading (6 → 7 or 8)\n` +
                  `3. Recalculate multipliers with higher decimals if needed\n` +
                  `4. Update vault metadata on-chain with corrected multipliers\n` +
                  `5. Recalculate and update claim amounts\n` +
                  `6. Set \`manual_distribution_mode = false\` to resume distribution`,
              },
            },
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `*Multiplier Array:*\n\`\`\`${data.acquireMultiplier}\`\`\``,
              },
            },
            {
              type: 'context',
              elements: [
                {
                  type: 'mrkdwn',
                  text: `*Action:* ${data.action} | *Timestamp:* ${timestamp}`,
                },
              ],
            },
          ],
        };

      case 'stake_reward_insufficient_funds': {
        const blocks: any[] = [
          {
            type: 'header',
            text: {
              type: 'plain_text',
              text: '🚨 Insufficient Admin Funds for Rewards',
              emoji: true,
            },
          },
          {
            type: 'section',
            fields: [
              {
                type: 'mrkdwn',
                text: `*Action:*\n${data.action ?? 'unknown'}`,
              },
              {
                type: 'mrkdwn',
                text: `*User Address:*\n${data.userAddress ?? 'unknown'}`,
              },
              {
                type: 'mrkdwn',
                text: `*Admin Address:*\n${data.adminAddress ?? 'unknown'}`,
              },
              {
                type: 'mrkdwn',
                text: `*Error:*\n${data.error ?? 'unknown'}`,
              },
            ],
          },
        ];

        // Add transaction details if available
        if (data.transactionDetails) {
          const { utxoCount, tokens } = data.transactionDetails;
          let tokenBreakdown = '';

          for (const token of tokens) {
            tokenBreakdown += `\n\n*${token.type.toUpperCase()}:*\n`;
            tokenBreakdown += `• Deposit: ${token.depositAmount.toFixed(token.decimals)}\n`;
            tokenBreakdown += `• Reward: ${token.rewardAmount.toFixed(token.decimals)}\n`;
            tokenBreakdown += `• Total Payout: ${token.payoutAmount.toFixed(token.decimals)}`;
          }

          blocks.push({
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: `*Transaction Details:*\n• UTxOs to Process: ${utxoCount}${tokenBreakdown}`,
            },
          });
        }

        // Current balances
        blocks.push({
          type: 'section',
          text: {
            type: 'mrkdwn',
            text:
              `*Current Admin Wallet Balances:*\n` +
              `• ADA: ${data.balances?.ada ?? '0'}\n` +
              `• VLRM: ${data.balances?.vlrm ?? '0'}\n` +
              `• L4VA: ${data.balances?.l4va ?? '0'}`,
          },
        });

        // Recommendations section
        if (data.transactionDetails) {
          let recommendations = '*Recommendations:*\n';
          recommendations += '• Check if admin wallet has sufficient token balances for rewards\n';
          recommendations += '• Verify no funds are locked in reference-script UTxOs\n';
          recommendations += '• Consider topping up the admin wallet with required tokens';

          blocks.push({
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: recommendations,
            },
          });
        }

        blocks.push({
          type: 'context',
          elements: [
            {
              type: 'mrkdwn',
              text: `*Timestamp:* ${timestamp}`,
            },
          ],
        });

        return {
          text: `🚨 Stake Reward Distribution Failed - Insufficient Funds`,
          blocks,
        };
      }

      case 'treasury_insufficient_funds_marketplace': {
        const vaultName = data.vaultName || 'Unknown Vault';
        const proposalTitle = data.proposalTitle || 'Unknown Proposal';
        const requiredAda = data.requiredAda || 'unknown';
        const treasuryAddress = data.treasuryAddress || 'Unknown';
        const proposalId = data.proposalId || 'Unknown';

        return {
          text: `🚨 URGENT: Treasury Wallet Insufficient Funds for Marketplace Operation`,
          blocks: [
            {
              type: 'header',
              text: {
                type: 'plain_text',
                text: `🚨 Treasury Wallet Insufficient Funds`,
                emoji: true,
              },
            },
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `*Critical Issue:* A marketplace proposal cannot execute due to insufficient ADA in the treasury wallet.`,
              },
            },
            {
              type: 'section',
              fields: [
                {
                  type: 'mrkdwn',
                  text: `*Vault:*\n${vaultName}`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Vault ID:*\n\`${data.vaultId || 'Unknown'}\``,
                },
                {
                  type: 'mrkdwn',
                  text: `*Proposal:*\n${proposalTitle}`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Proposal ID:*\n\`${proposalId}\``,
                },
                {
                  type: 'mrkdwn',
                  text: `*Required ADA:*\n${requiredAda} ADA minimum`,
                },
                {
                  type: 'mrkdwn',
                  text: `*Proposal Type:*\n${data.proposalType || 'Unknown'}`,
                },
              ],
            },
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `*Treasury Address:*\n\`${treasuryAddress}\``,
              },
            },
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `*Action Required:*\nThe treasury wallet needs to be funded with at least ${requiredAda} ADA to execute this marketplace operation. The proposal will automatically retry every 5 minutes.`,
              },
            },
            {
              type: 'divider',
            },
            {
              type: 'context',
              elements: [
                {
                  type: 'mrkdwn',
                  text: `*Timestamp:* ${timestamp} | *Environment:* ${this.nodeEnv || 'unknown'}`,
                },
              ],
            },
          ],
        };
      }

      case 'redis_unavailable':
        return {
          text: `🚨 Redis unavailable (${this.nodeEnv}): ${data.error}`,
          blocks: [
            { type: 'header', text: { type: 'plain_text', text: '🚨 Redis unavailable', emoji: true } },
            {
              type: 'section',
              fields: [
                { type: 'mrkdwn', text: `*Environment:*\n${this.nodeEnv}` },
                { type: 'mrkdwn', text: `*Target:*\n\`${data.target}\`` },
                { type: 'mrkdwn', text: `*Down since:*\n${data.downSince}` },
                { type: 'mrkdwn', text: `*Error:*\n\`${data.error}\`` },
              ],
            },
            {
              type: 'context',
              elements: [
                {
                  type: 'mrkdwn',
                  text: `Queues, cache and sessions are affected. Repeats at most hourly while down. *Timestamp:* ${timestamp}`,
                },
              ],
            },
          ],
        };

      case 'redis_recovered':
        return {
          text: `✅ Redis recovered (${this.nodeEnv}) after ${data.downForSec}s`,
          blocks: [
            { type: 'header', text: { type: 'plain_text', text: '✅ Redis recovered', emoji: true } },
            {
              type: 'section',
              fields: [
                { type: 'mrkdwn', text: `*Environment:*\n${this.nodeEnv}` },
                { type: 'mrkdwn', text: `*Target:*\n\`${data.target}\`` },
                { type: 'mrkdwn', text: `*Downtime:*\n${data.downForSec}s` },
                { type: 'mrkdwn', text: `*Last error:*\n\`${data.lastError ?? 'n/a'}\`` },
              ],
            },
            { type: 'context', elements: [{ type: 'mrkdwn', text: `*Timestamp:* ${timestamp}` }] },
          ],
        };

      default:
        return {
          text: `📢 Alert: ${alertType}`,
          blocks: [
            {
              type: 'header',
              text: {
                type: 'plain_text',
                text: `📢 Alert: ${alertType}`,
                emoji: true,
              },
            },
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `\`\`\`${JSON.stringify(data, null, 2)}\`\`\``,
              },
            },
            {
              type: 'context',
              elements: [
                {
                  type: 'mrkdwn',
                  text: `*Timestamp:* ${timestamp}`,
                },
              ],
            },
          ],
        };
    }
  }
}
