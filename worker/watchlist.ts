import { PROD_DATA } from "./kalshi.ts";
import { cached, clearCached, type Env, fetchJson } from "./util.ts";

// Watchlist of games and matches (event tickers, both sports), stored in KV so it's shared
// across devices. Games leave it on their own once Kalshi has decided them (the app shows Won / Lost).
const KEY = "watchlist:v1";
const KEEP_DAYS = 3;

/** Date inside an event ticker, e.g. KXNCAAMBGAME-26DEC01DUKEFLA -> 2026-12-01 (UTC midnight ms). */
export function tickerDate(t: string): number | null {
  const m = t.match(/-(\d{2})([A-Z]{3})(\d{2})/);
  if (!m) return null;
  const mon = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"].indexOf(m[2]);
  return mon < 0 ? null : Date.UTC(2000 + Number(m[1]), mon, Number(m[3]));
}

export function getWatchlist(env: Env): Promise<string[]> {
  return cached("watchlist", 30_000, async () => (await env.KV.get<string[]>(KEY, "json")) ?? []);
}

/** Read, change and write the list (dropping games older than a few days), then serve the new copy. */
async function update(env: Env, change: (s: Set<string>) => void, now = Date.now()): Promise<string[]> {
  const before = (await env.KV.get<string[]>(KEY, "json")) ?? [];
  const current = new Set(before);
  change(current);
  // Drop games older than a few days so the list doesn't grow forever.
  const cutoff = now - KEEP_DAYS * 86400_000;
  const next = [...current].filter((t) => (tickerDate(t) ?? now) >= cutoff);
  if (next.length !== before.length || next.some((t, i) => t !== before[i])) await env.KV.put(KEY, JSON.stringify(next));
  clearCached("watchlist");
  // Serve our own write immediately (KV reads can lag behind writes).
  cached("watchlist", 60_000, async () => next);
  return next;
}

export function setWatched(env: Env, eventTicker: string, on: boolean): Promise<string[]> {
  return update(env, (s) => (on ? s.add(eventTicker) : s.delete(eventTicker)));
}

/**
 * Decided: Kalshi has a result for every market in the event, which is when the app swaps the
 * prices for Won / Lost. A voided event never shows Won / Lost, so it counts once it's finalized.
 */
export function eventDecided(markets: { status?: string; result?: string | null }[]): boolean {
  return markets.length > 0 && markets.every((m) => m.result === "yes" || m.result === "no" || m.status === "finalized");
}

/** Watched games or matches on a board whose every side now shows Won / Lost. */
export function decidedOnBoard(
  watchlist: string[],
  games: { eventTicker: string; teams: { market?: { result?: string | null; status?: string } | null }[] }[],
): string[] {
  const watched = new Set(watchlist);
  return games.filter((g) => watched.has(g.eventTicker) && eventDecided(g.teams.map((t) => ({ result: t.market?.result })))).map((g) => g.eventTicker);
}

export function unwatch(env: Env, eventTickers: string[]): Promise<string[]> {
  return update(env, (s) => eventTickers.forEach((t) => s.delete(t)));
}

/**
 * Remove decided games the boards haven't caught (5-minute cron; e.g. the app was closed, or a game
 * from an earlier day). Games dated after tomorrow are skipped; one request per remaining game.
 */
export async function pruneDecided(env: Env, now = Date.now(), maxChecks = 30): Promise<string[]> {
  const list = (await env.KV.get<string[]>(KEY, "json")) ?? [];
  const soon = now + 86400_000;
  const due = list.filter((t) => (tickerDate(t) ?? 0) <= soon).slice(0, maxChecks);
  const decided: string[] = [];
  for (const ev of due) {
    try {
      const d = await fetchJson<{ markets?: { status?: string; result?: string }[] }>(`${PROD_DATA}/markets?event_ticker=${encodeURIComponent(ev)}`);
      if (eventDecided(d.markets ?? [])) decided.push(ev);
    } catch (e) {
      console.error(`watchlist: checking ${ev} failed`, e);
    }
  }
  // Re-read inside update so a tap made meanwhile isn't lost; also applies the age cutoff.
  await update(env, (s) => decided.forEach((t) => s.delete(t)), now);
  return decided;
}
