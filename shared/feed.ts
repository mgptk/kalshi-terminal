// Live feed messages between the app and the Worker's Feed Durable Object (WebSocket /api/feed).
// Kept short: these go out once a second per changed market.

/** App -> Worker: the markets this device wants pushed (replaces its previous list). */
export interface FeedSubscribe {
  t: "sub";
  tickers: string[];
}

/** Worker -> app: the Kalshi connection's state. */
export interface FeedStatus {
  t: "status";
  kalshi: "connecting" | "live" | "down";
  error?: string;
}

/** Worker -> app: a market's latest prices, in cents (as MarketQuote). */
export interface FeedPrice {
  t: "px";
  k: string; // market ticker
  b: number | null; // yes bid
  a: number | null; // yes ask
  l: number | null; // last trade
  ts: number; // ms, Kalshi's time for this update
}

/** Worker -> app: a fill or position change on this market; reload the portfolio. */
export interface FeedPortfolio {
  t: "pf";
  k: string;
}

export type FeedServerMessage = FeedStatus | FeedPrice | FeedPortfolio;

/** Most markets one device may stream (a full night of watchlist games plus positions). */
export const FEED_MAX_TICKERS = 100;

const TICKER = /^[A-Z0-9][A-Z0-9.-]{2,80}$/;

/** "0.6200" dollars -> 62 cents, keeping sub-cent precision (as the boards do); missing -> null. */
export function dollarsToCents(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 10000) / 100;
}

/** A Kalshi `ticker` channel message -> our price update, or null if it isn't one. */
export function priceFromKalshi(m: any): FeedPrice | null {
  const k = m?.market_ticker;
  if (typeof k !== "string" || !k) return null;
  const ts = Number(m.ts_ms ?? (m.ts != null ? Number(m.ts) * 1000 : Date.now()));
  return {
    t: "px",
    k,
    b: dollarsToCents(m.yes_bid_dollars),
    a: dollarsToCents(m.yes_ask_dollars),
    l: dollarsToCents(m.price_dollars),
    ts: Number.isFinite(ts) ? ts : Date.now(),
  };
}

/** Parse and validate an app message; tickers are de-duplicated, capped and checked by `allowed`. */
export function parseSubscribe(text: string, allowed: (ticker: string) => boolean): string[] | null {
  let m: any;
  try {
    m = JSON.parse(text);
  } catch {
    return null;
  }
  if (m?.t !== "sub" || !Array.isArray(m.tickers)) return null;
  const out = new Set<string>();
  for (const k of m.tickers) {
    if (typeof k !== "string" || !TICKER.test(k) || !allowed(k)) continue;
    out.add(k);
    if (out.size >= FEED_MAX_TICKERS) break;
  }
  return [...out].sort();
}
