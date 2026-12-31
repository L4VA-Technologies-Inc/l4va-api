import type { PilotConfigService } from './pilot-config.service';

// prettier-ignore
type Evolution = typeof import('@evolution-sdk/evolution', { with: { 'resolution-mode': 'import' } });
export type ChainReader = ReturnType<ReturnType<Evolution['Client']['make']>['withKoios']>;
type ChainCfg = Pick<PilotConfigService, 'koiosUrl' | 'koiosToken' | 'blockfrost' | 'network'>;

const PROBE_TIMEOUT_MS = 4_000;
/** How long one answer about Koios is trusted. */
const PROBE_TTL_MS = 30_000;

let koios = { up: true, until: 0 };
let probing: Promise<boolean> | null = null;

/**
 * Whether to read the chain through Koios. When it does not answer and the app's
 * Blockfrost-compatible API is configured (Demeter via CARDANO_API_URL, else hosted Blockfrost),
 * AI vaults read and build through that one until Koios is back.
 */
export function koiosUp(cfg: ChainCfg): Promise<boolean> {
  if (!cfg.blockfrost) return Promise.resolve(true);
  if (Date.now() < koios.until) return Promise.resolve(koios.up);
  probing ??= fetch(`${cfg.koiosUrl}/tip`, {
    headers: cfg.koiosToken ? { Authorization: `Bearer ${cfg.koiosToken}` } : {},
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  })
    .then(r => r.ok)
    .catch(() => false)
    .then(up => {
      koios = { up, until: Date.now() + PROBE_TTL_MS };
      return up;
    })
    .finally(() => (probing = null));
  return probing;
}

/** Evolution client on the source `koiosUp` found last; call after awaiting it. */
export function chainReader(ev: Evolution, cfg: ChainCfg): ChainReader {
  const client = ev.Client.make(cfg.network === 'mainnet' ? ev.mainnet : ev.preprod);
  const bf = cfg.blockfrost;
  if (bf && !koios.up) return client.withBlockfrost({ baseUrl: bf.url, projectId: bf.key || undefined });
  return client.withKoios({ baseUrl: cfg.koiosUrl, token: cfg.koiosToken });
}

/** GET on the app's Blockfrost-compatible API; null on 404 (never used address, unknown account). */
export async function cardanoApiGet<T>(cfg: Pick<ChainCfg, 'blockfrost'>, path: string): Promise<T | null> {
  const bf = cfg.blockfrost;
  if (!bf) throw new Error('no Blockfrost-compatible API is configured');
  const res = await fetch(bf.url + path, {
    headers: bf.key ? { project_id: bf.key } : {},
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) return null;
  // The URL may hold an API key: never put it in the error.
  if (!res.ok) throw new Error(`cardano api ${res.status}`);
  return (await res.json()) as T;
}

/** Every row of a paged list (100 per page). */
export async function cardanoApiAll<T>(cfg: Pick<ChainCfg, 'blockfrost'>, path: string): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; ; page++) {
    const rows = (await cardanoApiGet<T[]>(cfg, `${path}?count=100&page=${page}`)) ?? [];
    out.push(...rows);
    if (rows.length < 100) return out;
  }
}

export function resetKoiosProbe(): void {
  koios = { up: true, until: 0 };
}
