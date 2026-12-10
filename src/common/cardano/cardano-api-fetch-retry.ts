/**
 * Retries 429s from the Blockfrost-compatible Cardano API for code that calls it through global
 * `fetch` — Lucid's Blockfrost provider has no retry and crashes on Demeter's empty 429 body
 * ("Unexpected end of JSON input"; inside `awaitTx` that is an uncaught exception).
 * Transient 5xx are retried too (Demeter occasionally answers `/tx/submit` with a plain-text 500;
 * resubmitting the same signed tx is safe, its hash is fixed).
 * Also normalizes non-JSON error bodies: Demeter answers e.g. 404 with no body and some 500s with
 * plain text, where Blockfrost sends `{status_code, error, message}`; Lucid parses every response
 * as JSON (`awaitTx` polls `/txs/{hash}` and gets 404 until the tx lands).
 * Only requests to the configured Cardano API hosts are touched. Install once at startup.
 */
const MAX_RETRIES = 6;
const MAX_5XX_RETRIES = 2;
const MAX_RETRY_AFTER_MS = 30_000;
const RETRY_5XX = new Set([500, 502, 503, 504]);
const CARDANO_API_HOST_RE = /(^|\.)blockfrost\.io$|(^|\.)demeter\.run$/;

function cardanoApiHosts(): Set<string> {
  const hosts = new Set<string>();
  for (const raw of [process.env.CARDANO_API_URL, process.env.CARDANO_API_URL_MAINNET]) {
    try {
      if (raw?.trim()) hosts.add(new URL(raw.trim()).host);
    } catch {
      // ignore malformed URL; env-check reports it
    }
  }
  return hosts;
}

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request',
  403: 'Forbidden',
  404: 'Not Found',
  418: 'Requested Banned',
  425: 'Mempool Full',
  429: 'Project Over Limit',
  500: 'Internal Server Error',
};

/** Error response whose body is not JSON → same response with a Blockfrost-style JSON body. */
async function withErrorBody(res: Response): Promise<Response> {
  if (res.ok) return res;
  const text = (await res.clone().text()).trim();
  if (text) {
    try {
      JSON.parse(text);
      return res;
    } catch {
      // plain-text error body, wrapped below
    }
  }
  const error = STATUS_TEXT[res.status] ?? (res.statusText || 'Error');
  const body = JSON.stringify({ status_code: res.status, error, message: text || error });
  const headers = new Headers(res.headers);
  headers.set('content-type', 'application/json; charset=utf-8');
  headers.delete('content-length');
  return new Response(body, { status: res.status, statusText: res.statusText, headers });
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

export function installCardanoApiFetchRetry(): void {
  const g = globalThis as typeof globalThis & { __cardanoApiFetchRetry?: boolean };
  if (g.__cardanoApiFetchRetry || typeof g.fetch !== 'function') return;
  g.__cardanoApiFetchRetry = true;

  const original = g.fetch.bind(g);
  g.fetch = async (input, init) => {
    let host: string;
    try {
      host = new URL(requestUrl(input)).host;
    } catch {
      return original(input, init);
    }
    // A Request object's body can be read only once, so only plain (url, init) calls are retried.
    const retryable = !(input instanceof Request) && (cardanoApiHosts().has(host) || CARDANO_API_HOST_RE.test(host));
    if (!retryable) return original(input, init);

    for (let attempt = 0, errors5xx = 0; ; attempt++) {
      const res = await original(input, init);
      const is5xx = RETRY_5XX.has(res.status) && errors5xx < MAX_5XX_RETRIES;
      if (is5xx) errors5xx++;
      if ((res.status !== 429 && !is5xx) || attempt >= MAX_RETRIES) return withErrorBody(res);
      const retryAfter = Number(res.headers.get('retry-after'));
      // Retry-After is capped: an hour-long value would otherwise hang the caller (incl. tx submit).
      const delay =
        retryAfter > 0
          ? Math.min(retryAfter * 1000, MAX_RETRY_AFTER_MS)
          : Math.min(500 * 2 ** attempt, 8000) + Math.random() * 250;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  };
}
