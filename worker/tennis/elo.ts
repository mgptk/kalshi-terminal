// Elo ratings and season records from Kalshi's own settled tennis matches.
//
// Results are gathered in the background: first Kalshi's archive (matches
// settled before its cutoff, back to mid-2025), a few pages per run, then
// everything settled since. New results are added as matches finish.
import { PROD_DATA, TENNIS_SERIES, type TennisSeries } from "../kalshi.ts";
import { cached, clearCached, type Env, fetchJson } from "../util.ts";

/** Tour level of a match: 0 = ATP/WTA tour, 1 = Challenger / WTA 125, 2 = ITF. */
export type Tier = 0 | 1 | 2;

/** One finished match: [settled (unix s), winner index, loser index] into `players`, tier. */
type Rec = [number, number, number, Tier];

interface ResultsDoc {
  players: string[]; // Kalshi structured-target ids
  recs: Rec[];
}

interface StateDoc {
  /** Archive backfill: which series and the next page cursor. */
  hist: { series: number; cursor: string; done: boolean; cutoffTs: number | null };
  /** Per series: newest settlement time fully included (for updates after the backfill). */
  maxTs: Partial<Record<TennisSeries, number>>;
  /** Markets seen on one page whose opponent's market is on the next. */
  pending: Record<string, { id: string; yes: boolean; ts: number }>;
}

export interface EloDoc {
  updated: string;
  through: string | null;
  matches: number;
  /** id -> [elo, matches played, season wins, season losses, season year] */
  players: Record<string, [number, number, number, number, number]>;
  /** Elo rank among players with 5+ matches, per gender pool (both pools mixed but disjoint). */
  rank: Record<string, number>;
}

// v2: results carry the tier (v1 docs are ignored and rebuilt).
const RES_KEY = "tennis:results:v2";
const STATE_KEY = "tennis:elostate:v2";
const ELO_KEY = "tennis:elo:v2";
const SERIES = Object.keys(TENNIS_SERIES) as TennisSeries[];

export function getElo(env: Env): Promise<EloDoc | null> {
  return cached("tennis:elo", 10 * 60_000, async () => env.KV.get<EloDoc>(ELO_KEY, "json"));
}

/** Settled market -> half of a match; pairs up with its opponent by event ticker. */
interface Half {
  ev: string;
  id: string;
  yes: boolean;
  ts: number;
  tier: Tier;
}

export function tierOf(eventTicker: string): Tier {
  const s = eventTicker.split("-")[0] as TennisSeries;
  const tour = TENNIS_SERIES[s]?.tour;
  return tour === "itf" ? 2 : tour === "challenger" ? 1 : 0;
}

function toHalf(m: any): Half | null {
  const id = m.custom_strike?.tennis_competitor;
  if (!id || (m.result !== "yes" && m.result !== "no")) return null;
  const ts = Math.floor(Date.parse(m.settlement_ts ?? m.close_time ?? "") / 1000);
  if (!Number.isFinite(ts)) return null;
  return { ev: m.event_ticker, id, yes: m.result === "yes", ts, tier: tierOf(m.event_ticker) };
}

/** Pair halves into matches; unpaired halves are returned to wait for the next page. */
type Match = [number, string, string, Tier]; // [settled, winner id, loser id, tier]

export function pairHalves(halves: Half[], pending: StateDoc["pending"]): { matches: Match[]; pending: StateDoc["pending"] } {
  const next = { ...pending };
  const matches: Match[] = [];
  for (const h of halves) {
    const other = next[h.ev];
    if (other && other.id !== h.id) {
      delete next[h.ev];
      if (h.yes !== other.yes) {
        const [w, l] = h.yes ? [h.id, other.id] : [other.id, h.id];
        matches.push([Math.max(h.ts, other.ts), w, l, h.tier]);
      }
    } else next[h.ev] = { id: h.id, yes: h.yes, ts: h.ts };
  }
  return { matches, pending: next };
}

/**
 * Where a catch-up window can safely end. A recent lone half means its opponent
 * settles just after the window, so stop before it; then step back past any
 * match with one half inside the cut and one after, so neither half is skipped.
 */
export function windowCut(halves: Half[], holdBack: number): number {
  const byEv = new Map<string, number[]>();
  for (const h of halves) (byEv.get(h.ev) ?? byEv.set(h.ev, []).get(h.ev)!).push(h.ts);
  let cut = holdBack;
  for (const ts of byEv.values()) if (ts.length === 1 && ts[0] > holdBack - 7200) cut = Math.min(cut, ts[0] - 1);
  for (let changed = true; changed; ) {
    changed = false;
    for (const ts of byEv.values()) {
      const lo = Math.min(...ts);
      if (lo <= cut && Math.max(...ts) > cut) {
        cut = lo - 1;
        changed = true;
      }
    }
  }
  return cut;
}

function addMatches(doc: ResultsDoc, matches: Match[], index: Map<string, number>) {
  for (const [ts, w, l, tier] of matches) {
    let wi = index.get(w);
    if (wi === undefined) index.set(w, (wi = doc.players.push(w) - 1));
    let li = index.get(l);
    if (li === undefined) index.set(l, (li = doc.players.push(l) - 1));
    doc.recs.push([ts, wi, li, tier]);
  }
}

/**
 * Starting Elo by the tier of a player's first match. Tour, Challenger and ITF
 * players rarely meet, so with one shared start each pool would average the
 * same and a dominant ITF player would outrate a mid-ranked tour player.
 * Tuned on ~70k Kalshi results (Dec 2026): versus a flat 1500 start, it cut
 * log loss on the last 4 months from 0.628 to 0.623 and raised the rank
 * correlation with official rankings from 0.56 to 0.75 (ATP) and 0.45 to 0.88 (WTA).
 */
export const SEED_ELO: Record<Tier, number> = { 0: 2100, 1: 1750, 2: 1500 };

/** Elo over all results in time order. K shrinks with experience (FiveThirtyEight-style). */
export function computeElo(doc: ResultsDoc, year = new Date().getUTCFullYear(), seeds: Record<Tier, number> = SEED_ELO): EloDoc {
  const recs = [...doc.recs].sort((a, b) => a[0] - b[0]);
  const r = new Float64Array(doc.players.length);
  const games = new Uint32Array(doc.players.length);
  const w = new Uint32Array(doc.players.length);
  const l = new Uint32Array(doc.players.length);
  for (const [ts, wi, li, tier] of recs) {
    const seed = seeds[tier] ?? seeds[0];
    if (games[wi] === 0) r[wi] = seed;
    if (games[li] === 0) r[li] = seed;
    const exp = 1 / (1 + 10 ** ((r[li] - r[wi]) / 400));
    const kw = 250 / (games[wi] + 5) ** 0.4;
    const kl = 250 / (games[li] + 5) ** 0.4;
    r[wi] += kw * (1 - exp);
    r[li] -= kl * (1 - exp);
    games[wi]++;
    games[li]++;
    if (new Date(ts * 1000).getUTCFullYear() === year) {
      w[wi]++;
      l[li]++;
    }
  }
  const players: EloDoc["players"] = {};
  doc.players.forEach((id, i) => (players[id] = [Math.round(r[i] * 10) / 10, games[i], w[i], l[i], year]));
  const ranked = doc.players.map((id, i) => ({ id, r: r[i], n: games[i] })).filter((x) => x.n >= 5).sort((a, b) => b.r - a.r);
  const rank: Record<string, number> = {};
  ranked.forEach((x, i) => (rank[x.id] = i + 1));
  const last = recs.length ? recs[recs.length - 1][0] : null;
  return { updated: new Date().toISOString(), through: last ? new Date(last * 1000).toISOString() : null, matches: recs.length, players, rank };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * One background step: fetch up to `budget` pages of results, save them, and
 * recompute Elo when something new arrived. Returns a short status.
 */
export async function eloStep(env: Env, budget = 6): Promise<string> {
  let state = await env.KV.get<StateDoc>(STATE_KEY, "json");
  if (!state) {
    // First run on this format: drop the old untiered docs.
    await Promise.all(["tennis:results:v1", "tennis:elostate:v1", "tennis:elo:v1"].map((k) => env.KV.delete(k))).catch(() => {});
    state = { hist: { series: 0, cursor: "", done: false, cutoffTs: null }, maxTs: {}, pending: {} };
  }
  if (typeof state.maxTs !== "object" || state.maxTs === null) state.maxTs = {};
  const doc: ResultsDoc = (await env.KV.get<ResultsDoc>(RES_KEY, "json")) ?? { players: [], recs: [] };
  const index = new Map(doc.players.map((id, i) => [id, i]));
  let added = 0;
  let requests = 0;
  let err: string | null = null;

  // 1) Archive backfill, newest page first, series by series.
  if (!state.hist.done) {
    if (state.hist.cutoffTs === null) {
      const c = await fetchJson<{ market_settled_ts: string }>(`${PROD_DATA}/historical/cutoff`);
      state.hist.cutoffTs = Math.floor(Date.parse(c.market_settled_ts) / 1000);
      requests++;
    }
    while (requests < budget && !state.hist.done) {
      const series = SERIES[state.hist.series];
      const u = new URL(`${PROD_DATA}/historical/markets`);
      u.searchParams.set("series_ticker", series);
      u.searchParams.set("limit", "1000");
      if (state.hist.cursor) u.searchParams.set("cursor", state.hist.cursor);
      let d: { markets: any[]; cursor?: string };
      try {
        d = await fetchJson<{ markets: any[]; cursor?: string }>(u.toString(), undefined, 20000);
      } catch (e: any) {
        err = String(e?.message ?? e);
        break; // rate limited or down: keep what we have, resume from this page next run
      }
      requests++;
      const halves = (d.markets ?? []).map(toHalf).filter((h): h is Half => !!h);
      const p = pairHalves(halves, state.pending);
      state.pending = p.pending;
      addMatches(doc, p.matches, index);
      added += p.matches.length;
      if (d.cursor && (d.markets ?? []).length >= 1000) state.hist.cursor = d.cursor;
      else {
        // Series finished; drop its leftovers and move on.
        state.pending = {};
        state.hist.cursor = "";
        state.hist.series++;
        if (state.hist.series >= SERIES.length) state.hist.done = true;
      }
      await sleep(1200);
    }
  }

  // 2) Everything settled since the archive cutoff (then since our newest result), series by series.
  //    A series only moves forward once its whole window has been read, so nothing is skipped.
  if (state.hist.done && requests < budget && !err) {
    const holdBack = Math.floor(Date.now() / 1000) - 600; // let both halves of a match settle
    for (const series of SERIES) {
      if (err) break;
      const since = state.maxTs[series] ?? state.hist.cutoffTs ?? 0;
      let cursor = "";
      let complete = false;
      const halves: Half[] = [];
      for (let page = 0; page < 30; page++) {
        const u = new URL(`${PROD_DATA}/markets`);
        u.searchParams.set("series_ticker", series);
        u.searchParams.set("min_settled_ts", String(since + 1));
        u.searchParams.set("max_settled_ts", String(holdBack));
        u.searchParams.set("limit", "1000");
        if (cursor) u.searchParams.set("cursor", cursor);
        let d: { markets: any[]; cursor?: string };
        try {
          d = await fetchJson<{ markets: any[]; cursor?: string }>(u.toString(), undefined, 20000);
        } catch (e: any) {
          err = String(e?.message ?? e);
          break; // this series stays where it was
        }
        requests++;
        halves.push(...(d.markets ?? []).map(toHalf).filter((h): h is Half => !!h));
        await sleep(1200);
        if (!d.cursor || (d.markets ?? []).length < 1000) {
          complete = true;
          break;
        }
        cursor = d.cursor;
      }
      if (!complete) {
        console.error(`elo: ${series} has more than 30 pages since ${since}; will retry`);
        continue;
      }
      const p = pairHalves(halves, {});
      const upTo = windowCut(halves, holdBack);
      const keep = p.matches.filter((m) => m[0] <= upTo);
      addMatches(doc, keep, index);
      added += keep.length;
      state.maxTs[series] = Math.max(since, upTo);
    }
  }

  await env.KV.put(STATE_KEY, JSON.stringify(state));
  if (added > 0) {
    await env.KV.put(RES_KEY, JSON.stringify(doc));
    if (state.hist.done) {
      await env.KV.put(ELO_KEY, JSON.stringify(computeElo(doc)));
      clearCached("tennis:elo");
    }
  }
  if (err) console.error("elo step stopped early:", err);
  return state.hist.done
    ? `elo: ${doc.recs.length} matches, +${added}${err ? " (stopped early)" : ""}`
    : `elo backfill: ${SERIES[state.hist.series] ?? "done"} (${doc.recs.length} matches so far)`;
}
