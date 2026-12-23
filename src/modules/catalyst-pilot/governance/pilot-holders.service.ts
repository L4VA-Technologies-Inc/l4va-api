import { credentialToRewardAddress, getAddressDetails } from '@lucid-evolution/lucid';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';

import { cardanoApiAll } from '../pilot-chain';
import { PilotConfigService } from '../pilot-config.service';
import type { PilotVaultRef } from '../registry/pilot-vault.ref';

const KOIOS_TIMEOUT_MS = 15_000;

/**
 * VT balances by stake key: Koios, or the app's Blockfrost-compatible API (Demeter) when Koios
 * fails, so holders can still vote and closed votes can still be counted.
 */
@Injectable()
export class PilotHoldersService {
  private readonly logger = new Logger(PilotHoldersService.name);

  constructor(private readonly cfg: PilotConfigService) {}

  /** VT held across all addresses of each stake key, summed. */
  vtBalance(v: Pick<PilotVaultRef, 'scriptHash'>, stakeAddresses: string[], vtName: string): Promise<bigint> {
    if (!stakeAddresses.length) return Promise.resolve(0n);
    return this.withFallback(
      'balance lookup',
      () => this.koiosBalance(v.scriptHash, stakeAddresses, vtName),
      () => this.cardanoApiBalance(v.scriptHash, stakeAddresses, vtName)
    );
  }

  /**
   * Every VT holder by stake key, now. Stored when a proposal opens: VT bought after that can not
   * vote on it (no flash voting).
   */
  async holderSnapshot(v: Pick<PilotVaultRef, 'scriptHash'>, vtName: string): Promise<Record<string, string>> {
    const held = await this.withFallback(
      'holder snapshot',
      () => this.koiosHolders(v.scriptHash, vtName),
      () => this.cardanoApiHolders(v.scriptHash, vtName)
    );
    return Object.fromEntries([...held].map(([stake, vt]) => [stake, vt.toString()]));
  }

  /** VT held by our own wallets (CATALYST_OWN_STAKE_KEYS): no vote, not in quorum. */
  ownVt(v: Pick<PilotVaultRef, 'scriptHash'>, vtName: string): Promise<bigint> {
    return this.vtBalance(v, this.cfg.ownStakeKeys, vtName);
  }

  isOwn(stakeAddress: string): boolean {
    return this.cfg.ownStakeKeys.includes(stakeAddress);
  }

  private async withFallback<T>(what: string, koios: () => Promise<T>, cardanoApi: () => Promise<T>): Promise<T> {
    try {
      return await koios();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (!this.cfg.blockfrost) throw new BadRequestException(`${what} failed: ${reason}`);
      this.logger.warn(`${what}: Koios failed (${reason}), using the Cardano API`);
      return cardanoApi().catch(e => {
        throw new BadRequestException(`${what} failed: ${e instanceof Error ? e.message : String(e)}`);
      });
    }
  }

  private async koios<T>(path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = body ? { 'Content-Type': 'application/json' } : {};
    if (this.cfg.koiosToken) headers.Authorization = `Bearer ${this.cfg.koiosToken}`;
    const res = await fetch(this.cfg.koiosUrl + path, {
      method: body ? 'POST' : 'GET',
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(KOIOS_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(String(res.status));
    return (await res.json()) as T;
  }

  private async koiosBalance(policy: string, stakes: string[], vtName: string): Promise<bigint> {
    // Only this token: Koios returns at most 1000 rows, so a wallet with many assets would lose its VT.
    const rows = await this.koios<{ policy_id: string; asset_name: string; quantity: string }[]>(
      `/account_assets?policy_id=eq.${policy}&asset_name=eq.${vtName}`,
      { _stake_addresses: stakes }
    );
    return rows
      .filter(r => r.policy_id === policy && r.asset_name === vtName)
      .reduce((a, r) => a + BigInt(r.quantity), 0n);
  }

  private async cardanoApiBalance(policy: string, stakes: string[], vtName: string): Promise<bigint> {
    let sum = 0n;
    for (const stake of stakes) {
      const rows = await cardanoApiAll<{ unit: string; quantity: string }>(
        this.cfg,
        `/accounts/${stake}/addresses/assets`
      );
      for (const r of rows) if (r.unit === policy + vtName) sum += BigInt(r.quantity);
    }
    return sum;
  }

  private async koiosHolders(policy: string, vtName: string): Promise<Map<string, bigint>> {
    const out = new Map<string, bigint>();
    const page = 1000;
    for (let offset = 0; ; offset += page) {
      const rows = await this.koios<{ stake_address: string | null; quantity: string }[]>(
        `/asset_addresses?_asset_policy=${policy}&_asset_name=${vtName}&offset=${offset}&limit=${page}`
      );
      for (const r of rows) addTo(out, r.stake_address, r.quantity);
      if (rows.length < page) return out;
    }
  }

  private async cardanoApiHolders(policy: string, vtName: string): Promise<Map<string, bigint>> {
    const network = this.cfg.network === 'mainnet' ? 'Mainnet' : 'Preprod';
    const out = new Map<string, bigint>();
    const rows = await cardanoApiAll<{ address: string; quantity: string }>(
      this.cfg,
      `/assets/${policy}${vtName}/addresses`
    );
    for (const r of rows) {
      const stake = getAddressDetails(r.address).stakeCredential;
      addTo(out, stake ? credentialToRewardAddress(network, stake) : null, r.quantity);
    }
    return out;
  }
}

/** Enterprise addresses have no stake key and can not vote. */
function addTo(out: Map<string, bigint>, stake: string | null, quantity: string): void {
  if (stake) out.set(stake, (out.get(stake) ?? 0n) + BigInt(quantity));
}
