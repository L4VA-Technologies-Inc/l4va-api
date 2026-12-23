import { BadRequestException, Injectable } from '@nestjs/common';

import { PilotConfigService } from '../pilot-config.service';
import type { PilotVaultRef } from '../registry/pilot-vault.ref';

/** VT balances by stake key (Koios account_assets). */
@Injectable()
export class PilotHoldersService {
  constructor(private readonly cfg: PilotConfigService) {}

  /** VT held across all addresses of each stake key, summed. */
  async vtBalance(v: Pick<PilotVaultRef, 'scriptHash'>, stakeAddresses: string[], vtName: string): Promise<bigint> {
    if (!stakeAddresses.length) return 0n;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.cfg.koiosToken) headers.Authorization = `Bearer ${this.cfg.koiosToken}`;
    // Only this token: Koios returns at most 1000 rows, so a wallet with many assets would lose its VT.
    const filter = `policy_id=eq.${v.scriptHash}&asset_name=eq.${vtName}`;
    const res = await fetch(`${this.cfg.koiosUrl}/account_assets?${filter}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ _stake_addresses: stakeAddresses }),
    });
    if (!res.ok) throw new BadRequestException(`balance lookup failed: ${res.status}`);
    const rows = (await res.json()) as { policy_id: string; asset_name: string; quantity: string }[];
    return rows
      .filter(r => r.policy_id === v.scriptHash && r.asset_name === vtName)
      .reduce((a, r) => a + BigInt(r.quantity), 0n);
  }

  /**
   * Every VT holder by stake key, now (Koios asset_addresses, paged). Stored when a
   * proposal opens: VT bought after that can not vote on it (no flash voting).
   */
  async holderSnapshot(v: Pick<PilotVaultRef, 'scriptHash'>, vtName: string): Promise<Record<string, string>> {
    const headers: Record<string, string> = {};
    if (this.cfg.koiosToken) headers.Authorization = `Bearer ${this.cfg.koiosToken}`;
    const out: Record<string, bigint> = {};
    const page = 1000;
    for (let offset = 0; ; offset += page) {
      const url =
        `${this.cfg.koiosUrl}/asset_addresses?_asset_policy=${v.scriptHash}` +
        `&_asset_name=${vtName}&offset=${offset}&limit=${page}`;
      const res = await fetch(url, { headers });
      if (!res.ok) throw new BadRequestException(`holder snapshot failed: ${res.status}`);
      const rows = (await res.json()) as { stake_address: string | null; quantity: string }[];
      for (const r of rows) {
        if (!r.stake_address) continue; // enterprise addresses can not vote (no stake key)
        out[r.stake_address] = (out[r.stake_address] ?? 0n) + BigInt(r.quantity);
      }
      if (rows.length < page) break;
    }
    return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.toString()]));
  }

  /** VT held by our own wallets (CATALYST_OWN_STAKE_KEYS): no vote, not in quorum. */
  ownVt(v: Pick<PilotVaultRef, 'scriptHash'>, vtName: string): Promise<bigint> {
    return this.vtBalance(v, this.cfg.ownStakeKeys, vtName);
  }

  isOwn(stakeAddress: string): boolean {
    return this.cfg.ownStakeKeys.includes(stakeAddress);
  }
}
