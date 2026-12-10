import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { CardanoNetwork, NetworkAssets, PILOT_NETWORKS } from './pilot.constants';

/** Env-driven pilot settings. All lists are comma separated. */
@Injectable()
export class PilotConfigService {
  constructor(private readonly config: ConfigService) {}

  get network(): CardanoNetwork {
    return this.config.get<string>('CARDANO_NETWORK') === 'mainnet' ? 'mainnet' : 'preprod';
  }

  /** Network assets; CATALYST_USDCX_POLICY / _NAME override USDCx (mock token on preprod). */
  get assets(): NetworkAssets {
    const base = PILOT_NETWORKS[this.network];
    return {
      ...base,
      usdcxPolicy: this.config.get<string>('CATALYST_USDCX_POLICY') || base.usdcxPolicy,
      usdcxAssetName: this.config.get<string>('CATALYST_USDCX_NAME') || base.usdcxAssetName,
    };
  }

  get koiosUrl(): string {
    return (
      this.config.get<string>('KOIOS_API_URL') ??
      (this.network === 'mainnet' ? 'https://api.koios.rest/api/v1' : 'https://preprod.koios.rest/api/v1')
    );
  }

  get koiosToken(): string | undefined {
    return this.config.get<string>('KOIOS_API_KEY') || undefined;
  }

  /** Pyth Pro access token (Intersect free key). Never sent to the frontend. */
  get pythToken(): string | undefined {
    return this.config.get<string>('PYTH_PRO_ACCESS_TOKEN') || undefined;
  }

  /** Declared footprint: our new script hashes / policy ids (CATALYST_FOOTPRINT_SCRIPT_HASHES). */
  get footprintScriptHashes(): string[] {
    return this.list('CATALYST_FOOTPRINT_SCRIPT_HASHES');
  }

  /** Declared script addresses to scan for txs (CATALYST_FOOTPRINT_ADDRESSES). */
  get footprintAddresses(): string[] {
    return this.list('CATALYST_FOOTPRINT_ADDRESSES');
  }

  /** Own wallets by stake key (proposer, team, admin/minting key, service wallets). */
  get ownStakeKeys(): string[] {
    return this.list('CATALYST_OWN_STAKE_KEYS');
  }

  /** First floored epoch of the measurement window (epoch after the entry epoch). */
  get windowStartEpoch(): number | undefined {
    const v = Number(this.config.get<string>('CATALYST_WINDOW_START_EPOCH'));
    return Number.isFinite(v) && v > 0 ? v : undefined;
  }

  /** Last epoch of the program (687 = 2027-02-23). */
  get windowEndEpoch(): number {
    return Number(this.config.get<string>('CATALYST_WINDOW_END_EPOCH') ?? 687);
  }

  /** Pilot liquid vault script hash (= VT policy id). */
  get vaultScriptHash(): string {
    return this.config.get<string>('CATALYST_VAULT_SCRIPT_HASH') ?? '';
  }

  /** UTxO holding the vault validator as reference script, "txHash#index". */
  get vaultRefScript(): string {
    return this.config.get<string>('CATALYST_VAULT_REF_SCRIPT') ?? '';
  }

  /** Bech32 of the fee address stored in the vault datum. */
  get vaultFeeAddress(): string {
    return this.config.get<string>('CATALYST_VAULT_FEE_ADDRESS') ?? '';
  }

  /** Blockfrost (second relay for submits), if a key is configured. */
  get blockfrost(): { url: string; key: string } | undefined {
    const mainnet = this.network === 'mainnet';
    const key = mainnet
      ? this.config.get<string>('BLOCKFROST_API_KEY_MAINNET') || this.config.get<string>('BLOCKFROST_API_KEY')
      : this.config.get<string>('BLOCKFROST_API_KEY');
    if (!key) return undefined;
    return { url: `https://cardano-${mainnet ? 'mainnet' : 'preprod'}.blockfrost.io/api/v0`, key };
  }

  /** Metadata label + project name for the Catalyst message tag (spec pending). */
  get messageTag(): { label: number; value: string } {
    return {
      label: Number(this.config.get<string>('CATALYST_TAG_LABEL') ?? 674),
      value: this.config.get<string>('CATALYST_TAG_VALUE') ?? 'catalyst-pilot:l4va',
    };
  }

  private list(key: string): string[] {
    return (this.config.get<string>(key) ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
  }
}
