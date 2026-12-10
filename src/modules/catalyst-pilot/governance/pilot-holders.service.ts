import { BadRequestException, Injectable } from '@nestjs/common';

import { PilotConfigService } from '../pilot-config.service';

/** VT balances by stake key (Koios account_assets). */
@Injectable()
export class PilotHoldersService {
  constructor(private readonly cfg: PilotConfigService) {}

  /** VT held across all addresses of each stake key, summed. */
  async vtBalance(stakeAddresses: string[], vtName: string): Promise<bigint> {
    if (!stakeAddresses.length) return 0n;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.cfg.koiosToken) headers.Authorization = `Bearer ${this.cfg.koiosToken}`;
    const res = await fetch(`${this.cfg.koiosUrl}/account_assets`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ _stake_addresses: stakeAddresses }),
    });
    if (!res.ok) throw new BadRequestException(`balance lookup failed: ${res.status}`);
    const rows = (await res.json()) as { policy_id: string; asset_name: string; quantity: string }[];
    return rows
      .filter(r => r.policy_id === this.cfg.vaultScriptHash && r.asset_name === vtName)
      .reduce((a, r) => a + BigInt(r.quantity), 0n);
  }

  /** VT held by our own wallets (CATALYST_OWN_STAKE_KEYS): no vote, not in quorum. */
  ownVt(vtName: string): Promise<bigint> {
    return this.vtBalance(this.cfg.ownStakeKeys, vtName);
  }

  isOwn(stakeAddress: string): boolean {
    return this.cfg.ownStakeKeys.includes(stakeAddress);
  }
}
