import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { CardanoNetwork, NetworkAssets, PILOT_NETWORKS } from './pilot.constants';

import { cardanoApiBaseUrl } from '@/common/cardano/blockfrost-api';

/** Env-driven pilot settings. All lists are comma separated. */
/** Registered message tag of the L4VA project in the Catalyst Pilot 2026 (prefix + project id). */
export const CATALYST_TAG_VALUE = 'catalyst-pilot-2026:l4va';

/** CIP-20 lines can be at most 64 bytes; the tag always comes first and whole. */
export function tagMessage(tag: string, ...notes: string[]): string[] {
  return [tag, ...notes.filter(Boolean).map(n => n.slice(0, 64))];
}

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

  /**
   * Extra declared footprint ids beyond the vault registry (CATALYST_FOOTPRINT_SCRIPT_HASHES), e.g. a
   * retired pre-factory vault. Vaults themselves come from ai_vault.
   */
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

  /** Stake addresses that may open the vault admin page (read only). */
  get adminWallets(): string[] {
    return this.list('CATALYST_ADMIN_WALLETS');
  }

  /** Stake addresses that may also create and change vaults. */
  get creatorWallets(): string[] {
    return this.list('CATALYST_CREATOR_WALLETS');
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

  /**
   * The app's Blockfrost-compatible API: Demeter when CARDANO_API_URL is set (its key may be in the
   * URL, so treat it as a secret), else hosted Blockfrost. Second relay for submits and the source
   * AI vaults fall back to when Koios fails.
   */
  get blockfrost(): { url: string; key: string } | undefined {
    const mainnet = this.network === 'mainnet';
    const key = mainnet
      ? this.config.get<string>('BLOCKFROST_API_KEY_MAINNET') || this.config.get<string>('BLOCKFROST_API_KEY')
      : this.config.get<string>('BLOCKFROST_API_KEY');
    const custom = (
      (mainnet && this.config.get<string>('CARDANO_API_URL_MAINNET')) ||
      this.config.get<string>('CARDANO_API_URL')
    )?.trim();
    if (!key && !custom) return undefined;
    return { url: cardanoApiBaseUrl(this.network, custom), key: key ?? '' };
  }

  /**
   * Catalyst program message tag (Standard §4.1): CIP-20 label 674 whose `msg` list holds
   * "catalyst-pilot-2026:l4va" as one whole element. The counting tool
   * (cardano-foundation/catalyst-tx-verifier) matches it exactly, never as a substring.
   */
  get messageTag(): { label: number; value: string } {
    return {
      label: Number(this.config.get<string>('CATALYST_TAG_LABEL') ?? 674),
      value: this.config.get<string>('CATALYST_TAG_VALUE') ?? CATALYST_TAG_VALUE,
    };
  }

  /** `msg` list of a pilot tx: the tag as its own element, then any notes (never joined into one string). */
  tagMessage(...notes: string[]): string[] {
    return tagMessage(this.messageTag.value, ...notes);
  }

  private list(key: string): string[] {
    return (this.config.get<string>(key) ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
  }
}
