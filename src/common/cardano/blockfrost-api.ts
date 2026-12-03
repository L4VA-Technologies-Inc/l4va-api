import { BlockFrostAPI } from '@blockfrost/blockfrost-js';

/** Minimal config reader so the factory works with Nest's ConfigService and plain env maps. */
export interface CardanoApiConfigReader {
  get<T = string>(key: string): T | undefined;
}

type BlockfrostNetwork = 'mainnet' | 'preprod' | 'preview';

const NETWORKS: BlockfrostNetwork[] = ['mainnet', 'preprod', 'preview'];

/**
 * Root of a Blockfrost-compatible Cardano REST API (`/api/v0`).
 *
 * `CARDANO_API_URL` (or `CARDANO_API_URL_MAINNET` for the mainnet-only client) points at any
 * Blockfrost-compatible host, e.g. Demeter's Blockfrost port. The URL may embed the API key, so
 * treat it as a secret. Unset falls back to the hosted Blockfrost URL for the network.
 */
export function cardanoApiBaseUrl(network: string, override?: string): string {
  const url = override?.trim();
  if (url) return url.replace(/\/+$/, '');
  return `https://cardano-${network.toLowerCase()}.blockfrost.io/api/v0`;
}

function positiveInt(config: CardanoApiConfigReader, key: string, fallback: number): number {
  const value = Number(config.get<string>(key));
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/**
 * Client-side throttle + retries for a custom host (Demeter is much stricter than hosted Blockfrost
 * and answers 429 with an empty body). Tunable per plan:
 * `CARDANO_API_RATE_LIMIT_BURST` (default 20) and `CARDANO_API_RATE_LIMIT_RPS` (default 5).
 */
function customHostLimits(config: CardanoApiConfigReader) {
  const burst = positiveInt(config, 'CARDANO_API_RATE_LIMIT_BURST', 20);
  const rps = positiveInt(config, 'CARDANO_API_RATE_LIMIT_RPS', 5);
  return {
    rateLimiter: { size: burst, increaseInterval: 1000, increaseAmount: rps },
    retrySettings: {
      limit: 6,
      backoffLimit: 8000,
      noise: 250,
      // Cap Retry-After so one throttled call cannot hang for minutes.
      maxRetryAfter: 30_000,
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
}

/** `CARDANO_NETWORK`, else the network prefix of the key (`mainnet…`, `preprod…`), else preprod. */
function cardanoNetwork(config: CardanoApiConfigReader, projectId?: string): BlockfrostNetwork {
  const raw = (config.get<string>('CARDANO_NETWORK') || '').toLowerCase() as BlockfrostNetwork;
  if (NETWORKS.includes(raw)) return raw;
  return NETWORKS.find(n => projectId?.startsWith(n)) ?? 'preprod';
}

// One client per (url, key) for custom hosts: the SDK throttle is per instance, so ~30 services
// sharing a host must share one client or their combined rate overshoots the provider limit.
const sharedClients = new Map<string, BlockFrostAPI>();

function customHostClient(
  config: CardanoApiConfigReader,
  projectId: string | undefined,
  network: BlockfrostNetwork,
  url: string
): BlockFrostAPI {
  const key = `${url}|${projectId ?? ''}`;
  let client = sharedClients.get(key);
  if (!client) {
    client = new BlockFrostAPI({ projectId, network, customBackend: url, ...customHostLimits(config) });
    sharedClients.set(key, client);
  }
  return client;
}

/**
 * Blockfrost SDK client for the app's Cardano network (`BLOCKFROST_API_KEY`).
 * Without `CARDANO_API_URL` this is exactly the previous hosted-Blockfrost client (own instance,
 * SDK default limits, network taken from the key prefix). With it, a shared throttled client for
 * that host.
 */
export function createBlockfrostApi(config: CardanoApiConfigReader, projectIdOverride?: string): BlockFrostAPI {
  const projectId = projectIdOverride ?? config.get<string>('BLOCKFROST_API_KEY');
  const url = config.get<string>('CARDANO_API_URL')?.trim();
  if (!url) return new BlockFrostAPI({ projectId });
  const network = cardanoNetwork(config, projectId);
  return customHostClient(config, projectId, network, cardanoApiBaseUrl(network, url));
}

/**
 * Mainnet-only client (token prices etc. read mainnet even on testnet deployments).
 * Uses `CARDANO_API_URL_MAINNET` + `BLOCKFROST_API_KEY_MAINNET`; on a mainnet deployment falls
 * back to the primary `CARDANO_API_URL` + `BLOCKFROST_API_KEY`. Returns null when unconfigured.
 */
export function createMainnetBlockfrostApi(config: CardanoApiConfigReader): BlockFrostAPI | null {
  const isMainnet = (config.get<string>('CARDANO_NETWORK') || '').toLowerCase() === 'mainnet';
  const projectId =
    config.get<string>('BLOCKFROST_API_KEY_MAINNET') ||
    (isMainnet ? config.get<string>('BLOCKFROST_API_KEY') : undefined);
  const url = (
    config.get<string>('CARDANO_API_URL_MAINNET') || (isMainnet ? config.get<string>('CARDANO_API_URL') : undefined)
  )?.trim();
  if (!projectId && !url) return null;
  if (!url) return new BlockFrostAPI({ projectId });
  return customHostClient(config, projectId, 'mainnet', cardanoApiBaseUrl('mainnet', url));
}
