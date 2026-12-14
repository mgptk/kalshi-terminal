export interface Env {
  ASSETS: Fetcher;
  KV: KVNamespace;
  KALSHI_ENV: string; // "demo" | "prod"
  KALSHI_KEY_ID?: string; // secret
  KALSHI_PRIVATE_KEY?: string; // secret, PEM
  MAX_ORDER_DOLLARS: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  /** Local development only: lets trading work without Cloudflare Access. */
  DEV_ALLOW_NO_ACCESS?: string;
  /** The live feed's Durable Object (one per account). */
  FEED_DO?: DurableObjectNamespace;
  /** "off" turns the live feed off; the app then only polls. */
  LIVE_FEED?: string;
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

export class HttpError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ---- Per-isolate memo cache -------------------------------------------------
// The Cache API is a no-op on workers.dev, so short-lived caching lives in
// module memory. With one user, requests mostly land on the same isolate.
const memo = new Map<string, { at: number; exp: number; val: Promise<unknown> }>();

export function cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const hit = memo.get(key);
  // A caller asking for fresher data (shorter TTL) than the entry was stored with refetches.
  if (hit && hit.exp > now && now - hit.at < ttlMs) return hit.val as Promise<T>;
  const val = fn();
  memo.set(key, { at: now, exp: now + ttlMs, val });
  // Don't keep failures around.
  val.catch(() => {
    if (memo.get(key)?.val === val) memo.delete(key);
  });
  if (memo.size > 500) {
    for (const [k, v] of memo) if (v.exp <= now) memo.delete(k);
  }
  return val;
}

export function clearCached(prefix: string) {
  for (const k of memo.keys()) if (k.startsWith(prefix)) memo.delete(k);
}

// ---- Fetch helpers -----------------------------------------------------------
export async function fetchText(url: string, init?: RequestInit, timeoutMs = 10000): Promise<string> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new HttpError(res.status, `${new URL(url).host} ${res.status}`);
  return res.text();
}

export async function fetchJson<T = any>(url: string, init?: RequestInit, timeoutMs = 10000): Promise<T> {
  let res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  for (let attempt = 1; res.status === 429 && attempt <= 2; attempt++) {
    // Rate limited: back off briefly and retry.
    await new Promise((r) => setTimeout(r, 700 * attempt));
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new HttpError(res.status, `${new URL(url).host} ${res.status}: ${body.slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

// ---- Dates (US Eastern) ------------------------------------------------------
const etParts = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** "20261201" for the current US Eastern date (or the given instant). */
export function etDateKey(d: Date = new Date()): string {
  const p = Object.fromEntries(etParts.formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}${p.month}${p.day}`;
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** "20261201" -> "26DEC01" (the date code inside Kalshi tickers). */
export function kalshiDateCode(dateKey: string): string {
  return `${dateKey.slice(2, 4)}${MONTHS[Number(dateKey.slice(4, 6)) - 1]}${dateKey.slice(6, 8)}`;
}

/** Add days to a "YYYYMMDD" key. */
export function addDays(dateKey: string, n: number): string {
  const d = new Date(Date.UTC(+dateKey.slice(0, 4), +dateKey.slice(4, 6) - 1, +dateKey.slice(6, 8) + n));
  return d.toISOString().slice(0, 10).replace(/-/g, "");
}

/** Unix seconds of midnight US Eastern at the start of the given date key. */
export function etMidnightTs(dateKey: string): number {
  // Try both possible offsets (EST/EDT) and keep the one that maps back to the same date.
  for (const off of [5, 4]) {
    const ts = Date.UTC(+dateKey.slice(0, 4), +dateKey.slice(4, 6) - 1, +dateKey.slice(6, 8), off) / 1000;
    if (etDateKey(new Date(ts * 1000)) === dateKey && etDateKey(new Date((ts - 3600) * 1000)) !== dateKey) return ts;
  }
  return Date.UTC(+dateKey.slice(0, 4), +dateKey.slice(4, 6) - 1, +dateKey.slice(6, 8), 5) / 1000;
}

export const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** "0.6200" dollars -> 62 cents (keeps sub-cent precision). */
export const toCents = (v: unknown): number | null => {
  const n = num(v);
  return n === null ? null : Math.round(n * 10000) / 100;
};
