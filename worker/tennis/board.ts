// Builds the tennis board: today's singles matches with prices, players,
// rankings, live scores and opening/closing prices.
import { TENNIS_SERIES, type TennisSeries } from "../kalshi.ts";
import { addDays, type Env, etDateKey, etMidnightTs, num, toCents } from "../util.ts";
import { getPx, type PxTarget } from "../prices.ts";
import { feedStatus, tradingStatus } from "../access.ts";
import { getWatchlist } from "../watchlist.ts";
import { sortTennis } from "../../shared/order.ts";
import type { MarketQuote, TennisBoard, TennisLive, TennisMatch, TennisPlayer } from "../../shared/types.ts";
import {
  getPlayers,
  liveFor,
  type MatchInfo,
  marketsForSeries,
  matchesSince,
  parseLive,
  type PlayerInfo,
  type TennisMarket,
} from "./kalshiTennis.ts";
import { getTennisRanks, getUtr, getUtrStatus, officialRank, type TennisRankDoc, type UtrEntry } from "./ranks.ts";
import { getElo, type EloDoc } from "./elo.ts";
import { noteStarts, type StartsDoc } from "./starts.ts";

/** Price doc key for tennis, kept apart from basketball's. */
export const pxKey = (dateKey: string) => `tennis-${dateKey}`;

const IN_PLAY = new Set(["live", "started", "interrupted", "postponed", "suspended", "delayed"]);
const CLOSED_MARKET = new Set(["finalized", "settled", "determined"]);
const DONE = new Set(["closed", "cancelled", "ended", "finished", "complete", "completed"]);

/**
 * Today's matches (ET): those starting today, plus earlier ones still unfinished
 * (a late match from last night, or one that hasn't settled yet).
 */
export function inWindow(m: MatchInfo, dateKey: string, finished: boolean, nowS = Date.now() / 1000): boolean {
  const start = etMidnightTs(dateKey);
  const end = etMidnightTs(addDays(dateKey, 1));
  if (m.startTs >= start && m.startTs < end) return true;
  // Earlier, unfinished, and not stale (started within the last 36 hours).
  return m.startTs < start && !finished && m.startTs > nowS - 36 * 3600;
}

/** Match state from live data, falling back to the markets. */
export function matchState(live: TennisLive | null, markets: TennisMarket[]): { state: TennisMatch["state"]; detail: string } {
  const settled = markets.length > 0 && markets.every((m) => m.result === "yes" || m.result === "no");
  // Kalshi voids a match (e.g. a walkover before it starts) by settling both sides at a fixed value.
  const voided = markets.length > 0 && markets.every((m) => m.result === "scalar" || (CLOSED_MARKET.has(m.status) && !m.result));
  if (voided && !settled) return { state: "post", detail: "Void" };
  if (live) {
    if (live.status === "cancelled") return { state: "post", detail: "Cancelled" };
    if (DONE.has(live.status)) {
      const ms = live.matchStatus;
      return { state: "post", detail: ms === "retired" ? "Retired" : ms === "walkover" ? "Walkover" : "Final" };
    }
    if (IN_PLAY.has(live.status)) {
      // Stopped part-way (rain, darkness, suspended overnight) and resuming later.
      if (live.status === "interrupted") return { state: "interrupted", detail: "Interrupted" };
      if (live.status !== "live" && live.status !== "started" && live.sets.length)
        return { state: "interrupted", detail: live.status === "delayed" ? "Delayed" : "Suspended" };
      if (live.status !== "live" && live.status !== "started") return { state: "pre", detail: "Delayed" };
      const set = live.matchStatus.match(/^(\d)(?:st|nd|rd|th)_set$/);
      return { state: "in", detail: set ? `Set ${set[1]}` : live.sets.length ? `Set ${live.sets.length}` : "Live" };
    }
  }
  if (settled) return { state: "post", detail: "Final" };
  return { state: "pre", detail: "" };
}

function quote(m: TennisMarket | undefined): MarketQuote | null {
  if (!m) return null;
  return {
    ticker: m.ticker,
    yesAsk: toCents(m.yes_ask_dollars),
    yesBid: toCents(m.yes_bid_dollars),
    last: toCents(m.last_price_dollars),
    status: m.status,
    result: m.result,
    shard: m.exchange_index,
  };
}

/** Which market belongs to which player: by Kalshi's competitor id, then ticker suffix. */
export function marketFor(markets: TennisMarket[], p: PlayerInfo | undefined, id: string): TennisMarket | undefined {
  return (
    markets.find((m) => m.custom_strike?.tennis_competitor === id) ??
    (p?.abbr ? markets.find((m) => m.ticker.endsWith(`-${p.abbr}`)) : undefined)
  );
}

export interface TennisToday {
  dateKey: string;
  matches: MatchInfo[];
  markets: Map<string, TennisMarket[]>; // by event ticker
  players: Map<string, PlayerInfo>;
  live: Map<string, TennisLive>; // by milestone id
  /** Actual start (unix s) by milestone id, for matches seen in play. */
  starts: StartsDoc;
}

/** Gather today's matches with their markets, players and live data. */
export async function tennisToday(env: Env, dateKey = etDateKey()): Promise<TennisToday> {
  const all = await matchesSince(dateKey);
  const nowS = Date.now() / 1000;
  // Candidates: anything starting today or earlier-but-recent; finished ones are pruned below.
  const cand = all.filter((m) => inWindow(m, dateKey, false, nowS));
  const series = [...new Set(cand.map((m) => m.series))].filter((s): s is TennisSeries => s in TENNIS_SERIES);
  const [mkts, players] = await Promise.all([
    marketsForSeries(series, dateKey),
    getPlayers(env, cand.flatMap((m) => m.playerIds)),
  ]);
  const markets = new Map<string, TennisMarket[]>();
  for (const m of mkts) markets.set(m.event_ticker, [...(markets.get(m.event_ticker) ?? []), m]);

  // Live data for anything that should have started (or will within 30 minutes).
  const liveIds = cand.filter((m) => m.startTs <= nowS + 30 * 60).map((m) => m.milestoneId);
  const raw = await liveFor(liveIds).catch((e) => {
    console.error("tennis live failed", e);
    return new Map<string, any>();
  });
  const live = new Map<string, TennisLive>();
  for (const m of cand) {
    const x = raw.get(m.milestoneId);
    if (x) live.set(m.milestoneId, parseLive(x, m.playerIds));
  }

  const matches = cand.filter((m) => {
    const ms = markets.get(m.eventTicker) ?? [];
    if (ms.length < 2) return false; // no tradable pair (yet)
    const finished = matchState(live.get(m.milestoneId) ?? null, ms).state === "post";
    return inWindow(m, dateKey, finished, nowS);
  });
  const starts = await noteStarts(env, live, new Map(cand.map((m) => [m.milestoneId, m.startTs]))).catch((e) => {
    console.error("tennis starts failed", e);
    return {} as StartsDoc;
  });
  return { dateKey, matches, markets, players, live, starts };
}

/** Today's players in UTR lookup order: live and upcoming matches by start time, finished ones last. */
export function utrOrder(t: TennisToday): PlayerInfo[] {
  const rank = (m: MatchInfo) => {
    const st = matchState(t.live.get(m.milestoneId) ?? null, t.markets.get(m.eventTicker) ?? []).state;
    return (st === "post" ? 1e11 : 0) + m.startTs;
  };
  const out = new Map<string, PlayerInfo>();
  for (const m of [...t.matches].sort((a, b) => rank(a) - rank(b)))
    for (const id of m.playerIds) {
      const p = t.players.get(id);
      if (p && !out.has(id)) out.set(id, { ...p, gender: m.gender }); // the series says men or women
    }
  return [...out.values()];
}

/** Opening/closing price targets: tip is the scheduled start. */
export function tennisPxTargets(t: TennisToday): Map<string, PxTarget> {
  const out = new Map<string, PxTarget>();
  for (const m of t.matches) {
    const ms = t.markets.get(m.eventTicker) ?? [];
    const ordered = m.playerIds.map((id) => marketFor(ms, t.players.get(id), id)).filter(Boolean) as TennisMarket[];
    if (ordered.length !== 2) continue;
    const st = matchState(t.live.get(m.milestoneId) ?? null, ms).state;
    out.set(m.eventTicker, {
      tickers: ordered.map((x) => x.ticker),
      openTime: Math.min(...ordered.map((x) => Date.parse(x.open_time) / 1000)),
      // Close is the last trade before the actual start (scheduled starts are often "not before").
      tipTs: st === "pre" ? null : (t.starts[m.milestoneId] ?? m.startTs),
    });
  }
  return out;
}

export function buildPlayer(
  id: string,
  info: PlayerInfo | undefined,
  market: TennisMarket | undefined,
  px: { open: Record<string, number | null>; close: Record<string, number | null> },
  ranks: TennisRankDoc,
  utr: UtrEntry | undefined,
  elo: EloDoc | null,
  gender: "men" | "women",
): TennisPlayer {
  const name = info?.name ?? market?.yes_sub_title ?? "TBD";
  const g = gender; // from the series; Kalshi's player record can say "unknown"
  const off = officialRank(ranks, utr, { name, gender: g });
  const e = elo?.players[id];
  const year = new Date().getUTCFullYear();
  return {
    id,
    name,
    short: info?.last || name.split(" ").pop() || name,
    abbr: info?.abbr || market?.ticker.split("-").pop() || "",
    country: info?.country ?? null,
    logo: info?.flag ?? undefined,
    market: quote(market),
    open: market ? (px.open[market.ticker] ?? null) : null,
    close: market ? (px.close[market.ticker] ?? null) : null,
    rank: off.rank,
    rankSource: off.source,
    utr: utr?.utr ?? null,
    utrBand: utr?.utr ? null : (utr?.band ?? null),
    elo: e && e[1] >= 5 ? Math.round(e[0]) : null,
    eloRank: e && e[1] >= 5 ? (elo?.rank[id] ?? null) : null,
    record: e && e[4] === year ? `${e[2]}-${e[3]}` : null,
    seed: null,
  };
}

export async function buildTennisBoard(env: Env): Promise<TennisBoard> {
  const dateKey = etDateKey();
  const [t, px, ranks, utr, elo, watchlist, utrStatus] = await Promise.all([
    tennisToday(env, dateKey),
    getPx(env, pxKey(dateKey)),
    getTennisRanks(env),
    getUtr(env),
    getElo(env).catch(() => null),
    getWatchlist(env).catch(() => [] as string[]),
    getUtrStatus(env).catch(() => null),
  ]);

  const matches: TennisMatch[] = t.matches.map((m) => {
    const ms = t.markets.get(m.eventTicker) ?? [];
    const live = t.live.get(m.milestoneId) ?? null;
    const { state, detail } = matchState(live, ms);
    const teams = m.playerIds.map((id) =>
      buildPlayer(id, t.players.get(id), marketFor(ms, t.players.get(id), id), px, ranks, utr[id], elo, m.gender),
    ) as [TennisPlayer, TennisPlayer];
    if (live?.winner != null) teams.forEach((p, i) => (p.winner = live.winner === i));
    else
      teams.forEach((p) => {
        if (p.market?.result === "yes") p.winner = true;
        else if (p.market?.result === "no") p.winner = false;
      });
    return {
      eventTicker: m.eventTicker,
      milestoneId: m.milestoneId,
      series: m.series,
      tour: m.tour,
      gender: m.gender,
      tournament: m.tournament,
      round: m.round,
      bestOf: m.bestOf,
      tip: new Date(m.startTs * 1000).toISOString(),
      started: t.starts[m.milestoneId] ? new Date(t.starts[m.milestoneId] * 1000).toISOString() : null,
      state,
      detail,
      volume: ms.reduce((s, x) => s + (num(x.volume_fp) ?? 0), 0),
      teams,
      live,
    };
  });

  const ids = new Set(matches.flatMap((m) => m.teams.map((p) => p.id)));
  const utrCov = { players: ids.size, checked: 0, rated: 0, banded: 0, ranked: 0 };
  for (const id of ids) {
    const e = utr[id];
    if (!e) continue;
    utrCov.checked++;
    if (e.utr) utrCov.rated++;
    else if (e.band) utrCov.banded++;
    if (e.rank) utrCov.ranked++;
  }

  const ts = tradingStatus(env);
  return {
    date: dateKey,
    updated: new Date().toISOString(),
    matches: sortTennis(matches),
    ranks: { updated: ranks.updated, sources: ranks.sources },
    elo: elo ? { updated: elo.updated, matches: elo.matches, through: elo.through } : null,
    utr: { ...utrCov, lastError: utrStatus?.lastError ?? null, lastErrorAt: utrStatus?.lastErrorAt ?? null },
    kalshiEnv: env.KALSHI_ENV === "prod" ? "prod" : "demo",
    tradingEnabled: ts.enabled,
    tradingDisabledReason: ts.reason,
    feedEnabled: feedStatus(env).enabled,
    maxOrderDollars: Number(env.MAX_ORDER_DOLLARS || 0),
    watchlist,
  };
}

/** Most matches whose scores the app may poll quickly (live and followed). */
export const FAST_LIVE_MAX = 12;

/**
 * Scores for a few followed matches, fresher than the board's (2.5s cache instead of 5s).
 * Unknown milestone ids are ignored.
 */
export async function fastLive(milestoneIds: string[], dateKey = etDateKey()): Promise<TennisLive[]> {
  const byId = new Map((await matchesSince(dateKey)).map((m) => [m.milestoneId, m]));
  const known = [...new Set(milestoneIds)].filter((id) => byId.has(id)).slice(0, FAST_LIVE_MAX);
  const raw = await liveFor(known, 2500);
  return known.flatMap((id) => {
    const x = raw.get(id);
    return x ? [parseLive(x, byId.get(id)!.playerIds)] : [];
  });
}
