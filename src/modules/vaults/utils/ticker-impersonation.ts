/**
 * Guards a new Robinhood vault against a ticker or name that copies another token
 * (e.g. "AIGLD" contains the GLD stock token). Uniswap/Blockaid flag such tokens as impersonators.
 */

/** Robinhood stock tokens and well-known crypto tickers a vault token must not copy. */
export const RESERVED_TICKERS = [
  // Major crypto / stablecoins
  'ETH',
  'WETH',
  'BTC',
  'WBTC',
  'USDC',
  'USDT',
  'DAI',
  'USDE',
  'PYUSD',
  'EURC',
  'SOL',
  'ADA',
  'BNB',
  'XRP',
  'DOGE',
  'LINK',
  'UNI',
  'ARB',
  'OP',
  'MATIC',
  'POL',
  'AVAX',
  'SHIB',
  'PEPE',
  'HOOD',
  // Robinhood stock tokens / ETFs
  'GLD',
  'SLV',
  'SPY',
  'QQQ',
  'VOO',
  'IWM',
  'TSLA',
  'NVDA',
  'AAPL',
  'MSFT',
  'AMZN',
  'GOOG',
  'GOOGL',
  'META',
  'NFLX',
  'AMD',
  'INTC',
  'PLTR',
  'COIN',
  'MSTR',
  'BABA',
  'DIS',
  'UBER',
  'SHOP',
  'PYPL',
  'SQ',
  'AVGO',
  'ORCL',
  'CRM',
  'JPM',
  'BAC',
  'V',
  'MA',
  'WMT',
  'KO',
  'PEP',
  'NKE',
  'SBUX',
  'BRK',
  'GME',
  'AMC',
  'RIVN',
  'LCID',
];

/** Words that make a vault name look like an official token. */
const RESERVED_NAME_WORDS = ['robinhood', 'token'];

/** Strips a Robinhood stock token suffix ("TSLAon" → "TSLA") and normalises case. */
const normalizeSymbol = (s: string): string =>
  s
    .trim()
    .replace(/on$/, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');

/**
 * Returns a user-facing reason when the ticker/name copies another token, or null when it is fine.
 * Only an exact ticker match blocks; a ticker that merely contains another one (e.g. MIXTAPE ⊃ APE)
 * is allowed — see {@link findTickerLookalike} for the non-blocking warning.
 */
export function findTickerImpersonation(
  ticker: string | undefined | null,
  name: string | undefined | null,
  extraSymbols: string[] = [],
  extraNames: string[] = []
): string | null {
  const reserved = new Set([...RESERVED_TICKERS, ...extraSymbols.map(normalizeSymbol)].filter(Boolean));
  const t = (ticker ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

  if (t && reserved.has(t)) return `Ticker "${t}" is already used by another token`;

  const n = (name ?? '').toLowerCase();
  for (const w of RESERVED_NAME_WORDS) {
    if (new RegExp(`\\b${w}\\b`).test(n)) return `Vault name must not contain "${w}"`;
  }
  const words = n
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);
  const hit = words.find(w => w.length >= 3 && reserved.has(w));
  if (hit) return `Vault name must not contain "${hit}", the ticker of another token`;
  for (const other of extraNames) {
    const o = other.trim().toLowerCase();
    if (o.length >= 4 && n.includes(o)) return `Vault name must not copy the name of "${other}"`;
  }
  return null;
}

/**
 * Non-blocking warning: the ticker contains another token's ticker (3+ chars), which some wallets
 * or Uniswap may flag. Returns null on an exact match (that case is blocked by findTickerImpersonation).
 */
export function findTickerLookalike(ticker: string | undefined | null, extraSymbols: string[] = []): string | null {
  const t = (ticker ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!t) return null;
  const reserved = new Set([...RESERVED_TICKERS, ...extraSymbols.map(normalizeSymbol)].filter(Boolean));
  if (reserved.has(t)) return null;
  for (const r of reserved) {
    if (r.length >= 3 && t.includes(r)) {
      return `Ticker "${t}" contains "${r}", the ticker of another token. Some wallets or Uniswap may flag it as a lookalike`;
    }
  }
  return null;
}
