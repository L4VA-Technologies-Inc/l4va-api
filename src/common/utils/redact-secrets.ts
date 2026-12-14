/** Provider URLs that carry the API key in the path, e.g. https://x.g.alchemy.com/v2/<key>. */
const KEY_IN_PATH = /\b((?:https?|wss?):\/\/[^\s/"'`]+\/v\d+\/)[A-Za-z0-9_-]{16,}/gi;
/** viem prints the transport URL as a "URL: ..." line; keep only its host, whatever the provider. */
const VIEM_URL_LINE = /(\bURL:\s*(?:https?|wss?):\/\/[^\s/"'`]+)[^\s"'`]*/g;
/** API keys passed as query parameters. */
const KEY_IN_QUERY = /([?&](?:api[_-]?key|apikey|key|token)=)[^\s&"'`]+/gi;

/** Blockfrost / Demeter project keys (`mainnet…`, `preprod…`, `blockfrost1…`). */
const CARDANO_API_KEY = /\b(?:(?:mainnet|preprod|preview)[A-Za-z0-9]{32}|blockfrost1[a-z0-9]{12,})\b/g;

/**
 * Configured Cardano API URLs may embed the key (path or userinfo): print only their origin.
 * Read lazily so env loaded after import is still covered.
 */
function redactCardanoApiUrls(text: string): string {
  let out = text;
  for (const raw of [process.env.CARDANO_API_URL, process.env.CARDANO_API_URL_MAINNET]) {
    const url = raw?.trim().replace(/\/+$/, '');
    if (!url) continue;
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      continue;
    }
    if (url !== origin) out = out.split(url).join(`${origin}/***`);
  }
  return out;
}

/** Strips RPC API keys from text bound for logs, API responses or the database. */
export function redactSecrets(text: string): string {
  return redactCardanoApiUrls(text)
    .replace(VIEM_URL_LINE, '$1')
    .replace(KEY_IN_PATH, '$1***')
    .replace(KEY_IN_QUERY, '$1***')
    .replace(CARDANO_API_KEY, '***');
}
