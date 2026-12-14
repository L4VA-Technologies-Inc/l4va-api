import type { Network } from '@lucid-evolution/core-types';
import { Blockfrost } from '@lucid-evolution/lucid';

import { cardanoApiBaseUrl } from './blockfrost-api';

/**
 * Blockfrost-compatible HTTPS root for Lucid's provider (`/api/v0`).
 * `CARDANO_API_URL` overrides it (e.g. Demeter's Blockfrost port); unset = hosted Blockfrost.
 */
export function blockfrostCardanoApiV0BaseUrl(network: Network): string {
  return cardanoApiBaseUrl(network, process.env.CARDANO_API_URL);
}

export function createLucidBlockfrostProvider(projectId: string, network: Network): Blockfrost {
  return new Blockfrost(blockfrostCardanoApiV0BaseUrl(network), projectId);
}

/** `CARDANO_NETWORK === 'mainnet'` → Lucid `Mainnet`, otherwise `Preprod`. */
export function lucidNetworkFromCardanoEnv(isMainnet: boolean): 'Mainnet' | 'Preprod' {
  return isMainnet ? 'Mainnet' : 'Preprod';
}
