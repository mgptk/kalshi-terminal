// Tennis data from Kalshi's public API: matches (milestones), prices (markets),
// players (structured targets) and live scores (live data).
import { type KalshiMarket, PROD_DATA, TENNIS_SERIES, type TennisSeries } from "../kalshi.ts";
import { addDays, cached, type Env, etMidnightTs, fetchJson } from "../util.ts";
import type { TennisLive, TennisSetScore, TennisStats, TennisTour } from "../../shared/types.ts";

// ---- Matches ---------------------------------------------------------------

export interface Milestone {
  id: string;
  type: string;
  title: string;
  start_date: string;
  primary_event_tickers?: string[];
  details: {
    main_game_event_ticker?: string;
    first_competitor_id?: string;
    second_competitor_id?: string;
    best_of?: string;
    gender?: string;
    round?: string;
    tour?: string;
    tournament_name?: string;
    status?: string;
  };
}

/** A match we can show: a singles match-winner event in one of our series. */
export interface MatchInfo {
  milestoneId: string;
  eventTicker: string;
  series: TennisSeries;
  tour: TennisTour;
  gender: "men" | "women";
  tournament: string;
  round: string;
  bestOf: number | null;
  startTs: number; // unix s
  playerIds: [string, string];
}

export function seriesOfEvent(eventTicker: string): TennisSeries | null {
  const s = eventTicker.split("-")[0];
  return s in TENNIS_SERIES ? (s as TennisSeries) : null;
}

/** Milestones -> matches in our series (doubles, exhibitions and props are dropped). */
export function parseMatches(milestones: Milestone[]): MatchInfo[] {
  const out: MatchInfo[] = [];
  for (const m of milestones) {
    const d = m.details ?? {};
    const ev = d.main_game_event_ticker ?? "";
    const series = seriesOfEvent(ev);
    if (!series || !d.first_competitor_id || !d.second_competitor_id) continue;
    const start = Date.parse(m.start_date);
    if (!Number.isFinite(start)) continue;
    const meta = TENNIS_SERIES[series];
    out.push({
      milestoneId: m.id,
      eventTicker: ev,
      series,
      tour: meta.tour,
      gender: meta.gender,
      tournament: cleanTournament(d.tournament_name ?? ""),
      round: d.round ?? "",
      bestOf: d.best_of ? Number(d.best_of) || null : null,
      startTs: Math.floor(start / 1000),
      playerIds: [d.first_competitor_id, d.second_competitor_id],
    });
  }
  return out;
}

/** "ATP Next Gen ATP Finals" -> "Next Gen ATP Finals"; "W35 Weston FL" stays. */
function cleanTournament(name: string): string {
  return name.replace(/^ATP (?=.*\bATP\b)/, "").trim();
}

/** All tennis singles milestones starting on or after the given ET date (yesterday, to catch late matches). */
async function fetchMilestones(sinceDateKey: string): Promise<Milestone[]> {
  const since = new Date(etMidnightTs(sinceDateKey) * 1000).toISOString();
  const out: Milestone[] = [];
  let cursor = "";
  for (let page = 0; page < 6; page++) {
    const u = new URL(`${PROD_DATA}/milestones`);
    u.searchParams.set("limit", "500");
    u.searchParams.set("type", "tennis_tournament_singles");
    u.searchParams.set("minimum_start_date", since);
    if (cursor) u.searchParams.set("cursor", cursor);
    const d = await fetchJson<{ milestones: Milestone[]; cursor?: string }>(u.toString());
    out.push(...(d.milestones ?? []));
    if (!d.cursor || (d.milestones ?? []).length < 500) break;
    cursor = d.cursor;
  }
  return out;
}

const lastGood = new Map<string, unknown>();
/** Memo with a last-good fallback, so a rate limit doesn't blank the board. */
function cachedWithFallback<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
  return cached(key, ttl, async () => {
    try {
      const v = await fn();
      lastGood.set(key, v);
      return v;
    } catch (e) {
      if (lastGood.has(key)) return lastGood.get(key) as T;
      throw e;
    }
  });
}

/** Matches from yesterday onward (ET). Changes slowly, so cached for a minute. */
export function matchesSince(dateKey: string): Promise<MatchInfo[]> {
  const since = addDays(dateKey, -1);
  return cachedWithFallback(`tennis:milestones:${since}`, 60_000, async () => parseMatches(await fetchMilestones(since)));
}

// ---- Prices ----------------------------------------------------------------

export interface TennisMarket extends KalshiMarket {
  custom_strike?: { tennis_competitor?: string };
}

/** Open (and recently closed) markets for one series. */
function fetchSeriesMarkets(series: TennisSeries, minCloseTs: number): Promise<TennisMarket[]> {
  return cachedWithFallback(`tennis:markets:${series}:${minCloseTs}`, 4000, async () => {
    const out: TennisMarket[] = [];
    let cursor = "";
    for (let page = 0; page < 4; page++) {
      const u = new URL(`${PROD_DATA}/markets`);
      u.searchParams.set("series_ticker", series);
      u.searchParams.set("min_close_ts", String(minCloseTs));
      u.searchParams.set("limit", "1000");
      if (cursor) u.searchParams.set("cursor", cursor);
      const d = await fetchJson<{ markets: TennisMarket[]; cursor?: string }>(u.toString());
      out.push(...(d.markets ?? []));
      if (!d.cursor || (d.markets ?? []).length < 1000) break;
      cursor = d.cursor;
    }
    return out;
  });
}

/** Markets for the given series, one request each (in turn, to stay under Kalshi's rate limit). */
export async function marketsForSeries(series: TennisSeries[], dateKey: string): Promise<TennisMarket[]> {
  const minClose = etMidnightTs(addDays(dateKey, -1));
  const out: TennisMarket[] = [];
  for (const s of series) out.push(...(await fetchSeriesMarkets(s, minClose).catch(() => [] as TennisMarket[])));
  return out;
}

// ---- Players ---------------------------------------------------------------

export interface PlayerInfo {
  id: string;
  name: string;
  first: string;
  last: string;
  abbr: string;
  country: string | null; // as Kalshi gives it: "CZ" or "BRA"
  flag: string | null;
  gender: "men" | "women" | null;
  srId: string | null; // Sportradar competitor id
}

export function parsePlayer(t: any): PlayerInfo {
  const d = t.details ?? {};
  const g = String(d.gender ?? "").toLowerCase();
  return {
    id: t.id,
    name: String(t.name ?? `${d.first_name ?? ""} ${d.last_name ?? ""}`).trim(),
    first: String(d.first_name ?? ""),
    last: String(d.last_name ?? t.name ?? ""),
    abbr: String(d.abbreviation ?? ""),
    country: d.country_code ?? null,
    flag: d.image_url ?? null,
    // Kalshi sometimes says "unknown"; the match's series (men's or women's tour) is authoritative.
    gender: g.startsWith("f") || g.startsWith("w") ? "women" : g.startsWith("m") ? "men" : null,
    srId: t.source_ids?.source_3_id ?? t.source_id ?? null,
  };
}

const PLAYERS_KEY = "tennis:players:v1";
type PlayerDoc = Record<string, PlayerInfo>;

function playerDoc(env: Env): Promise<PlayerDoc> {
  return cached("tennis:playerdoc", 10 * 60_000, async () => (await env.KV.get<PlayerDoc>(PLAYERS_KEY, "json")) ?? {});
}

/** Player profiles by id. Unknown ids are fetched from Kalshi (100 per request) and saved. */
export async function getPlayers(env: Env, ids: string[]): Promise<Map<string, PlayerInfo>> {
  const doc = await playerDoc(env);
  const missing = [...new Set(ids)].filter((id) => !doc[id]);
  if (missing.length) {
    for (let i = 0; i < missing.length; i += 100) {
      const qs = missing
        .slice(i, i + 100)
        .map((id) => `ids=${encodeURIComponent(id)}`)
        .join("&");
      try {
        const d = await fetchJson<{ structured_targets: any[] }>(`${PROD_DATA}/structured_targets?${qs}&page_size=2000`);
        for (const t of d.structured_targets ?? []) doc[t.id] = parsePlayer(t);
      } catch (e) {
        console.error("tennis players fetch failed", e);
        break;
      }
    }
    // Keep the saved doc to recently seen players so it doesn't grow forever.
    const ids2 = Object.keys(doc);
    if (ids2.length > 6000) for (const id of ids2.slice(0, ids2.length - 6000)) delete doc[id];
    await env.KV.put(PLAYERS_KEY, JSON.stringify(doc)).catch((e) => console.error("tennis players save failed", e));
  }
  return new Map(ids.flatMap((id) => (doc[id] ? [[id, doc[id]] as const] : [])));
}

// ---- Live scores -----------------------------------------------------------

const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0);
const pctOf = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : null);

function parseStats(s: any): TennisStats {
  const firstIn = n(s.first_serve_successful);
  const secondIn = n(s.second_serve_successful);
  // Serve points = first serves in + second serves played (in) + double faults.
  const servePts = n(s.service_points_won) + n(s.service_points_lost);
  return {
    aces: n(s.aces),
    doubleFaults: n(s.double_faults),
    firstServeIn: firstIn,
    firstServePct: pctOf(firstIn, servePts),
    firstServeWonPct: pctOf(n(s.first_serve_points_won), firstIn),
    secondServeWonPct: pctOf(n(s.second_serve_points_won), secondIn + n(s.double_faults)),
    breakPointsWon: n(s.breakpoints_won),
    breakPoints: n(s.total_breakpoints),
    serviceGamesWon: n(s.service_games_won),
    pointsWon: n(s.points_won),
    last10: n(s.points_won_from_last_10),
  };
}

/** Kalshi live data -> scores in our player order ([first, second] from the milestone). */
export function parseLive(x: any, playerIds: [string, string]): TennisLive {
  const d = x.details ?? {};
  // Kalshi's competitor1/2 may be in either order relative to the milestone.
  const swap = d.competitor1_id && d.competitor1_id === playerIds[1];
  const k = swap ? (["competitor2", "competitor1"] as const) : (["competitor1", "competitor2"] as const);
  const r0: any[] = d[`${k[0]}_round_scores`] ?? [];
  const r1: any[] = d[`${k[1]}_round_scores`] ?? [];
  const sets: TennisSetScore[] = [];
  for (let i = 0; i < Math.max(r0.length, r1.length); i++) {
    const a = r0[i] ?? {};
    const b = r1[i] ?? {};
    const set: TennisSetScore = { games: [n(a.score), n(b.score)] };
    if (a.tiebreak_score != null || b.tiebreak_score != null) set.tb = [n(a.tiebreak_score), n(b.tiebreak_score)];
    sets.push(set);
  }
  const idx = (id: unknown) => (id && id === playerIds[0] ? 0 : id && id === playerIds[1] ? 1 : null);
  const inPlay = d.status === "live" || d.status === "started" || d.status === "interrupted";
  let game: [string, string] | null = null;
  if (inPlay && (d[`${k[0]}_current_round_score`] != null || d[`${k[1]}_current_round_score`] != null)) {
    game = [String(n(d[`${k[0]}_current_round_score`])), String(n(d[`${k[1]}_current_round_score`]))];
    const adv = idx(d.advantage);
    if (adv !== null) game[adv] = "A";
  }
  const s0 = d[`${k[0]}_statistics`];
  const s1 = d[`${k[1]}_statistics`];
  return {
    milestoneId: x.milestone_id,
    status: String(d.status ?? ""),
    matchStatus: String(d.match_status ?? ""),
    delayed: !!d.live_data_delayed,
    sets,
    game,
    server: inPlay ? idx(d.server) : null,
    winner: idx(d.winner) ?? (d.status === "closed" && d.round_winners?.length ? lastWinner(d.round_winners, playerIds) : null),
    stats: s0 && s1 ? [parseStats(s0), parseStats(s1)] : null,
  };
}

/** For a retirement there's no `winner`; the player who won the last completed set is a reasonable read. */
function lastWinner(rw: string[], ids: [string, string]): 0 | 1 | null {
  const last = rw[rw.length - 1];
  return last === ids[0] ? 0 : last === ids[1] ? 1 : null;
}

/** Live data for the given milestones (100 per request), cached 5s by default. */
export function liveFor(milestoneIds: string[], ttlMs = 5000): Promise<Map<string, any>> {
  const ids = [...new Set(milestoneIds)].sort();
  if (!ids.length) return Promise.resolve(new Map());
  return cachedWithFallback(`tennis:live:${ids.join(",")}`, ttlMs, async () => {
    const out = new Map<string, any>();
    for (let i = 0; i < ids.length; i += 100) {
      const qs = ids
        .slice(i, i + 100)
        .map((id) => `milestone_ids=${encodeURIComponent(id)}`)
        .join("&");
      const d = await fetchJson<{ live_datas: any[] }>(`${PROD_DATA}/live_data/batch?${qs}`);
      for (const x of d.live_datas ?? []) out.set(x.milestone_id, x);
    }
    return out;
  });
}
