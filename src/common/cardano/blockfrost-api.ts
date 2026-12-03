import { BlockFrostAPI } from '@blockfrost/blockfrost-js';

/** Minimal config reader so the factory works with Nest's ConfigService and plain env maps. */
export interface CardanoApiConfigReader {
  get<T = string>(key: string): T | undefined;
}

type BlockfrostNetwork = 'mainnet' | 'preprod' | 'preview';

/**
 * Client-side throttle + retries sized for Demeter (much stricter than hosted Blockfrost, whose
 * SDK default is a 500-request burst). Demeter answers 429 with an empty body when exceeded.
 */
const CARDANO_API_CLIENT_LIMITS = {
  rateLimiter: { size: 20, increaseInterval: 1000, increaseAmount: 5 },
  retrySettings: {
    limit: 6,
    backoffLimit: 8000,
    noise: 250,
    maxRetryAfter: undefined,
    calculateDelay: ({ computedValue }: { computedValue: number }) => computedValue,
    methods: ['GET', 'PUT', 'HEAD', 'DELETE', 'OPTIONS', 'TRACE'] as Array<
      'GET' | 'PUT' | 'HEAD' | 'DELETE' | 'OPTIONS' | 'TRACE'
    >,
    statusCodes: [408, 413, 429, 500, 502, 503, 504, 520, 521, 522, 524],
    errorCodes: [
      'ETIMEDOUT',
      'ECONNRESET',
      'EADDRINUSE',
      'ECONNREFUSED',
      'EPIPE',
      'ENOTFOUND',
      'ENETUNREACH',
      'EAI_AGAIN',
    ],
  },
};

/**
 * Root of a Blockfrost-compatible Cardano REST API (`/api/v0`).
 *
 * `CARDANO_API_URL` (or `CARDANO_API_URL_MAINNET` for the mainnet-only client) points at any
 * Blockfrost-compatible host, e.g. Demeter's Blockfrost port. The URL may embed the API key.
 * Unset falls back to the hosted Blockfrost URL for the network.
 */
export function cardanoApiBaseUrl(network: string, override?: string): string {
  const url = override?.trim();
  if (url) return url.replace(/\/+$/, '');
  return `https://cardano-${network.toLowerCase()}.blockfrost.io/api/v0`;
}

function cardanoNetwork(config: CardanoApiConfigReader): BlockfrostNetwork {
  const raw = (config.get<string>('CARDANO_NETWORK') || '').toLowerCase();
  if (raw === 'mainnet' || raw === 'preview') return raw;
  return 'preprod';
}

// One client per (url, key): the SDK throttle is per instance, so ~30 services sharing a host must
// share one client or their combined rate overshoots the provider limit.
const clients = new Map<string, BlockFrostAPI>();

function sharedClient(projectId: string | undefined, network: BlockfrostNetwork, url: string): BlockFrostAPI {
  const key = `${url}|${projectId ?? ''}`;
  let client = clients.get(key);
  if (!client) {
    client = new BlockFrostAPI({ projectId, network, customBackend: url, ...CARDANO_API_CLIENT_LIMITS });
    clients.set(key, client);
  }
  return client;
}

/** Blockfrost SDK client for the app's Cardano network (`CARDANO_API_URL` + `BLOCKFROST_API_KEY`). */
export function createBlockfrostApi(config: CardanoApiConfigReader, projectIdOverride?: string): BlockFrostAPI {
  const network = cardanoNetwork(config);
  const projectId = projectIdOverride ?? config.get<string>('BLOCKFROST_API_KEY');
  return sharedClient(projectId, network, cardanoApiBaseUrl(network, config.get<string>('CARDANO_API_URL')));
}

/**
 * Mainnet-only client (token prices etc. read mainnet even on testnet deployments).
 * Uses `CARDANO_API_URL_MAINNET` + `BLOCKFROST_API_KEY_MAINNET`; on a mainnet deployment falls
 * back to the primary `CARDANO_API_URL` + `BLOCKFROST_API_KEY`. Returns null when unconfigured.
 */
export function createMainnetBlockfrostApi(config: CardanoApiConfigReader): BlockFrostAPI | null {
  const isMainnet = cardanoNetwork(config) === 'mainnet';
  const projectId =
    config.get<string>('BLOCKFROST_API_KEY_MAINNET') ||
    (isMainnet ? config.get<string>('BLOCKFROST_API_KEY') : undefined);
  const url =
    config.get<string>('CARDANO_API_URL_MAINNET') || (isMainnet ? config.get<string>('CARDANO_API_URL') : undefined);
  if (!projectId && !url) return null;
  return sharedClient(projectId, 'mainnet', cardanoApiBaseUrl('mainnet', url));
}
