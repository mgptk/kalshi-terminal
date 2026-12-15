import { contractsFor } from "../shared/orderMath.ts";
import { cached, clearCached, type Env, etMidnightTs, fetchJson, HttpError, kalshiDateCode } from "./util.ts";

export const SERIES = "KXNCAAMBGAME";

/** Tennis singles match-winner series and which tour each belongs to. */
export const TENNIS_SERIES = {
  KXATPMATCH: { tour: "atp", gender: "men" },
  KXWTAMATCH: { tour: "wta", gender: "women" },
  KXATPCHALLENGERMATCH: { tour: "challenger", gender: "men" },
  KXWTACHALLENGERMATCH: { tour: "challenger", gender: "women" },
  KXITFMATCH: { tour: "itf", gender: "men" },
  KXITFWMATCH: { tour: "itf", gender: "women" },
} as const;
export type TennisSeries = keyof typeof TENNIS_SERIES;

/** Every series this terminal trades (portfolio, orders and watchlist are limited to these). */
export const TRADED_SERIES: string[] = [SERIES, ...Object.keys(TENNIS_SERIES)];

/** "KXATPMATCH-26DEC10KOUKUM-KUM" -> "KXATPMATCH" */
export const seriesOf = (ticker: string) => ticker.split("-")[0];
export const isTradedTicker = (ticker: string) => TRADED_SERIES.includes(seriesOf(ticker)) && ticker.includes("-");

// Public market data always comes from production so prices are real.
export const PROD_DATA = "https://api.elections.kalshi.com/trade-api/v2";
const TRADE_BASE: Record<string, string> = {
  prod: "https://external-api.kalshi.com/trade-api/v2",
  demo: "https://external-api.demo.kalshi.co/trade-api/v2",
};

export function tradeBase(env: Env): string {
  return TRADE_BASE[env.KALSHI_ENV === "prod" ? "prod" : "demo"];
}

// ---- Public data ------------------------------------------------------------

export interface KalshiMarket {
  ticker: string;
  event_ticker: string;
  title: string;
  yes_sub_title: string;
  no_sub_title: string;
  status: string;
  result: string;
  open_time: string;
  close_time: string;
  occurrence_datetime?: string;
  yes_ask_dollars: string;
  yes_bid_dollars: string;
  /** Kalshi exchange shard the market trades on (balances are held per shard). */
  exchange_index?: number;
  no_ask_dollars: string;
  no_bid_dollars: string;
  last_price_dollars: string;
  previous_price_dollars?: string;
  volume_fp: string;
  volume_24h_fp?: string;
  open_interest_fp?: string;
  yes_ask_size_fp?: string;
  price_level_structure?: string;
  price_ranges?: { start: string; end: string; step: string }[];
}

/** All KXNCAAMBGAME markets whose ticker carries the given ET date. */
const lastGoodMarkets = new Map<string, KalshiMarket[]>();

/** Today's markets; on an error (e.g. 429) falls back to the last good copy. */
export function marketsForDate(dateKey: string): Promise<KalshiMarket[]> {
  return cached(`kalshi:markets:${dateKey}`, 3000, async () => {
    try {
      const fresh = await fetchMarketsForDate(dateKey);
      lastGoodMarkets.set(dateKey, fresh);
      return fresh;
    } catch (e) {
      const prev = lastGoodMarkets.get(dateKey);
      if (prev) return prev;
      throw e;
    }
  });
}

async function fetchMarketsForDate(dateKey: string): Promise<KalshiMarket[]> {
  {
    const code = `-${kalshiDateCode(dateKey)}`;
    const minClose = etMidnightTs(dateKey);
    const out: KalshiMarket[] = [];
    let cursor = "";
    for (let page = 0; page < 5; page++) {
      const u = new URL(`${PROD_DATA}/markets`);
      u.searchParams.set("series_ticker", SERIES);
      u.searchParams.set("min_close_ts", String(minClose));
      u.searchParams.set("limit", "1000");
      if (cursor) u.searchParams.set("cursor", cursor);
      const d = await fetchJson<{ markets: KalshiMarket[]; cursor?: string }>(u.toString());
      for (const m of d.markets) if (m.event_ticker.includes(code)) out.push(m);
      if (!d.cursor || d.markets.length < 1000) break;
      cursor = d.cursor;
    }
    return out;
  }
}

export interface Candle {
  end_period_ts: number;
  volume_fp?: string;
  price: {
    open_dollars?: string;
    close_dollars?: string;
    high_dollars?: string;
    low_dollars?: string;
    previous_dollars?: string;
  };
  yes_bid?: { close_dollars?: string };
  yes_ask?: { close_dollars?: string };
}

/** Batch candlesticks. Keeps (minutes / interval) * tickers under Kalshi's 10k cap. */
export async function candlesticks(
  tickers: string[],
  startTs: number,
  endTs: number,
  intervalMin: 1 | 60 | 1440,
): Promise<Record<string, Candle[]>> {
  const periods = Math.max(1, Math.ceil((endTs - startTs) / 60 / intervalMin));
  const perReq = Math.max(1, Math.min(100, Math.floor(10000 / periods)));
  const out: Record<string, Candle[]> = {};
  for (let i = 0; i < tickers.length; i += perReq) {
    const chunk = tickers.slice(i, i + perReq);
    const u = new URL(`${PROD_DATA}/markets/candlesticks`);
    u.searchParams.set("market_tickers", chunk.join(","));
    u.searchParams.set("start_ts", String(Math.floor(startTs)));
    u.searchParams.set("end_ts", String(Math.floor(endTs)));
    u.searchParams.set("period_interval", String(intervalMin));
    u.searchParams.set("include_latest_before_start", "true");
    const d = await fetchJson<{ markets: { market_ticker: string; candlesticks: Candle[] }[] }>(u.toString());
    for (const m of d.markets) out[m.market_ticker] = m.candlesticks ?? [];
  }
  return out;
}

// ---- Authenticated requests -------------------------------------------------

let keyPromise: Promise<{ key: CryptoKey; alg: "rsa" | "ed25519" }> | null = null;
let keyFor = "";

function pemToDer(pem: string): { der: Uint8Array; label: string } {
  const cleaned = pem.replace(/\\n/g, "\n").trim();
  const m = cleaned.match(/-----BEGIN ([A-Z ]+)-----([\s\S]+?)-----END \1-----/);
  if (!m) throw new HttpError(500, "KALSHI_PRIVATE_KEY is not a PEM key");
  const b64 = m[2].replace(/\s+/g, "");
  const bin = atob(b64);
  const der = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) der[i] = bin.charCodeAt(i);
  return { der, label: m[1] };
}

function derLen(n: number): number[] {
  if (n < 0x80) return [n];
  const bytes: number[] = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return [0x80 | bytes.length, ...bytes];
}

/** Wrap a PKCS#1 RSAPrivateKey in a PKCS#8 PrivateKeyInfo so WebCrypto can import it. */
export function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const version = [0x02, 0x01, 0x00];
  // SEQUENCE { OID 1.2.840.113549.1.1.1, NULL }
  const algId = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octet = [0x04, ...derLen(pkcs1.length)];
  const bodyLen = version.length + algId.length + octet.length + pkcs1.length;
  const head = [0x30, ...derLen(bodyLen), ...version, ...algId, ...octet];
  const out = new Uint8Array(head.length + pkcs1.length);
  out.set(head, 0);
  out.set(pkcs1, head.length);
  return out;
}

function loadKey(env: Env) {
  const pem = env.KALSHI_PRIVATE_KEY ?? "";
  if (!keyPromise || keyFor !== pem) {
    keyFor = pem;
    keyPromise = (async () => {
      if (!pem || !env.KALSHI_KEY_ID) throw new HttpError(503, "Kalshi API key is not configured", "no_key");
      const { der, label } = pemToDer(pem);
      const pkcs8 = label === "RSA PRIVATE KEY" ? pkcs1ToPkcs8(der) : der;
      try {
        const key = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "RSA-PSS", hash: "SHA-256" }, false, ["sign"]);
        return { key, alg: "rsa" as const };
      } catch {
        const key = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]);
        return { key, alg: "ed25519" as const };
      }
    })();
    keyPromise.catch(() => {
      keyPromise = null;
    });
  }
  return keyPromise;
}

function b64(buf: ArrayBuffer): string {
  let s = "";
  const b = new Uint8Array(buf);
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s);
}

/** Kalshi's signed-request headers: the signature covers timestamp + method + path (no query). */
export async function kalshiAuthHeaders(env: Env, method: string, pathname: string): Promise<Record<string, string>> {
  const { key, alg } = await loadKey(env);
  const ts = String(Date.now());
  const msg = new TextEncoder().encode(ts + method + pathname);
  const sig =
    alg === "rsa"
      ? await crypto.subtle.sign({ name: "RSA-PSS", saltLength: 32 }, key, msg)
      : await crypto.subtle.sign({ name: "Ed25519" }, key, msg);
  return {
    "KALSHI-ACCESS-KEY": env.KALSHI_KEY_ID!,
    "KALSHI-ACCESS-TIMESTAMP": ts,
    "KALSHI-ACCESS-SIGNATURE": b64(sig),
  };
}

/** Kalshi's WebSocket API. Market data is production's, so the feed runs only with production keys. */
export const PROD_WS = "https://api.elections.kalshi.com/trade-api/ws/v2";

export async function kalshiAuthed<T = any>(
  env: Env,
  method: "GET" | "POST" | "DELETE",
  path: string, // e.g. "/portfolio/balance?x=1"
  body?: unknown,
): Promise<T> {
  const url = new URL(tradeBase(env) + path);
  const auth = await kalshiAuthHeaders(env, method, url.pathname);
  const res = await fetch(url.toString(), {
    method,
    headers: {
      ...auth,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON */
  }
  if (!res.ok) {
    const err = data?.error ?? data;
    throw new HttpError(res.status, err?.message || text.slice(0, 200) || `Kalshi ${res.status}`, err?.code);
  }
  return data as T;
}

export interface Portfolio {
  env: string;
  cash: number; // dollars, all shards, rounded down to the cent
  /** Cash on each Kalshi exchange shard (rounded down); an order can only use its market's shard. */
  cashByShard: Record<string, number>;
  positionsValue: number; // dollars
  total: number; // dollars
  restingOrders: RestingOrder[];
  positions: Position[];
}

export interface Position {
  ticker: string;
  contracts: number; // signed: positive = YES, negative = NO
  avgPriceCents: number | null; // cost basis per contract (excludes fees)
}

export interface RestingOrder {
  orderId: string;
  ticker: string;
  side: "yes" | "no";
  priceCents: number;
  remaining: number;
  filled: number;
  createdTime: string;
}

let portfolioFetchedAt = 0;

export interface KalshiBalance {
  balance: number; // cents (whole)
  balance_dollars?: string; // exact: up to 6 decimals (direct members' balances move in $0.0001 steps)
  portfolio_value?: number; // cents, rounded down (deprecated)
  portfolio_value_dollars?: string;
  balance_breakdown?: { exchange_index: number; balance: string }[];
}

/**
 * Dollars rounded DOWN to the cent. Kalshi balances carry sub-cent digits (e.g. $100.0058
 * after a fill with a rounding fee); rounding those to the nearest cent would show, and let
 * MAX spend, a cent that isn't there.
 */
export function floorCents(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.floor(Math.round(n * 1e6) / 1e4) / 100; // via micro-dollars, so float noise can't cost a cent
}

/** Kalshi's balance response -> cash (total and per shard), positions value and total, all rounded down. */
export function parseBalance(bal: KalshiBalance): Pick<Portfolio, "cash" | "cashByShard" | "positionsValue" | "total"> {
  const cashExact = bal.balance_dollars != null ? Number(bal.balance_dollars) : bal.balance / 100;
  const pvExact = bal.portfolio_value_dollars != null ? Number(bal.portfolio_value_dollars) : (bal.portfolio_value ?? 0) / 100;
  const cashByShard: Record<string, number> = {};
  for (const b of bal.balance_breakdown ?? []) {
    const v = floorCents(b.balance);
    if (v !== null) cashByShard[String(b.exchange_index)] = v;
  }
  return {
    cash: floorCents(cashExact) ?? 0,
    cashByShard,
    positionsValue: floorCents(pvExact) ?? 0,
    total: floorCents(cashExact + pvExact) ?? 0,
  };
}

/**
 * Balance, positions and resting orders. `fresh` (after a fill pushed by the live feed) skips
 * the memo, but never more often than Kalshi's balance limit of 1 request per second allows.
 */
export function getPortfolio(env: Env, fresh = false): Promise<Portfolio> {
  const key = `kalshi:portfolio:${env.KALSHI_ENV}`;
  if (fresh && Date.now() - portfolioFetchedAt > 1200) clearCached(key);
  // Balance has its own 1 req/s limit; 2.5s memo keeps us well under it.
  return cached(key, 2500, async () => {
    portfolioFetchedAt = Date.now();
    const [bal, orders, positions] = await Promise.all([
      kalshiAuthed<KalshiBalance>(env, "GET", "/portfolio/balance"),
      kalshiAuthed<{ orders: any[] }>(env, "GET", "/portfolio/orders?status=resting&limit=200"),
      // Non-zero holdings in unsettled markets.
      kalshiAuthed<{ market_positions?: any[] }>(env, "GET", "/portfolio/positions?count_filter=position&limit=1000"),
    ]);
    return {
      env: env.KALSHI_ENV === "prod" ? "prod" : "demo",
      ...parseBalance(bal),
      positions: (positions.market_positions ?? [])
        .filter((p) => isTradedTicker(String(p.ticker)))
        .map((p) => {
          const contracts = Number(p.position_fp ?? p.position ?? 0);
          const exposure = Number(p.market_exposure_dollars ?? NaN);
          const avg = contracts !== 0 && Number.isFinite(exposure) ? (exposure / Math.abs(contracts)) * 100 : null;
          return { ticker: String(p.ticker), contracts, avgPriceCents: avg === null ? null : Math.round(avg * 10) / 10 };
        })
        .filter((p) => p.contracts !== 0),
      restingOrders: (orders.orders ?? [])
        .filter((o) => isTradedTicker(String(o.ticker)))
        .map((o) => {
          const side = (o.outcome_side ?? (o.book_side === "ask" ? "no" : o.book_side === "bid" ? "yes" : o.side)) as "yes" | "no";
          const px = side === "no" ? o.no_price_dollars : o.yes_price_dollars;
          return {
            orderId: o.order_id,
            ticker: o.ticker,
            side,
            priceCents: Math.round(Number(px) * 10000) / 100,
            remaining: Number(o.remaining_count_fp ?? o.remaining_count ?? 0),
            filled: Number(o.fill_count_fp ?? o.fill_count ?? 0),
            createdTime: o.created_time,
          };
        }),
    };
  });
}

export interface OrderRequest {
  ticker: string;
  priceCents: number; // limit price for YES, in cents
  dollars: number; // amount to spend
  tif: "gtc" | "ioc";
}

export { contractsFor, estimateFee } from "../shared/orderMath.ts";

export async function placeOrder(env: Env, req: OrderRequest) {
  const cap = Number(env.MAX_ORDER_DOLLARS || "0");
  if (!(req.dollars > 0)) throw new HttpError(400, "Enter an amount");
  if (cap > 0 && req.dollars > cap) throw new HttpError(400, `Order is over your $${cap} cap`);
  if (!(req.priceCents >= 1 && req.priceCents <= 99)) throw new HttpError(400, "Price must be 1–99¢");
  if (!isTradedTicker(req.ticker) || req.ticker.split("-").length !== 3)
    throw new HttpError(400, "Not a college basketball game or tennis match market");
  const count = contractsFor(req.dollars, req.priceCents);
  if (count < 0.01) throw new HttpError(400, "Amount is too small for that price");
  const res = await kalshiAuthed<{
    order_id: string;
    fill_count: string;
    remaining_count: string;
    average_fill_price?: string;
    average_fee_paid?: string;
  }>(env, "POST", "/portfolio/events/orders", {
    ticker: req.ticker,
    client_order_id: crypto.randomUUID(),
    side: "bid", // bid = buy YES
    count: count.toFixed(2),
    price: (req.priceCents / 100).toFixed(4),
    time_in_force: req.tif === "ioc" ? "immediate_or_cancel" : "good_till_canceled",
    self_trade_prevention_type: "taker_at_cross",
  });
  return {
    orderId: res.order_id,
    requested: count,
    filled: Number(res.fill_count),
    remaining: Number(res.remaining_count),
    avgPriceCents: res.average_fill_price ? Math.round(Number(res.average_fill_price) * 10000) / 100 : null,
  };
}

export async function cancelOrder(env: Env, orderId: string, ticker: string) {
  const q = ticker ? `?market_ticker=${encodeURIComponent(ticker)}` : "";
  return kalshiAuthed(env, "DELETE", `/portfolio/events/orders/${encodeURIComponent(orderId)}${q}`);
}
