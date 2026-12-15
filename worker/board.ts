import { type KalshiMarket, marketsForDate } from "./kalshi.ts";
import { type Game, scoreboard } from "./espn.ts";
import { finals, getRanks, getResults, getTeamIndex, resumeFor } from "./ranks.ts";
import { getPx, type PxTarget } from "./prices.ts";
import { resolveTeam, type TeamIndex } from "./teams.ts";
import { type Env, etDateKey, num, toCents } from "./util.ts";
import type { Board, BoardGame, BoardTeam } from "../shared/types.ts";
import { feedStatus, tradingStatus } from "./access.ts";
import { finalsLast, sortGames } from "../shared/order.ts";
import { getWatchlist } from "./watchlist.ts";

export interface MatchedEvent {
  eventTicker: string;
  markets: KalshiMarket[]; // one per team
  game: Game | null;
  /** markets ordered [away, home] (or Kalshi title order when no ESPN match) */
  ordered: [KalshiMarket, KalshiMarket];
  teamIds: [string | null, string | null];
}

/** Group Kalshi markets into games and attach the ESPN game for each. */
export function matchEvents(markets: KalshiMarket[], games: Game[], idx: TeamIndex): MatchedEvent[] {
  const byEvent = new Map<string, KalshiMarket[]>();
  for (const m of markets) byEvent.set(m.event_ticker, [...(byEvent.get(m.event_ticker) ?? []), m]);
  const gameByTeam = new Map<string, Game>();
  for (const g of games) for (const t of g.teams) gameByTeam.set(t.id, g);

  const out: MatchedEvent[] = [];
  for (const [eventTicker, ms] of byEvent) {
    if (ms.length !== 2) continue;
    const ids = ms.map((m) => resolveTeam(idx, m.yes_sub_title));
    let game: Game | null = null;
    for (const id of ids) if (id && gameByTeam.has(id)) game = gameByTeam.get(id)!;
    let ordered: [KalshiMarket, KalshiMarket] = [ms[0], ms[1]];
    let teamIds: [string | null, string | null] = [ids[0], ids[1]];
    if (game) {
      const awayId = game.teams[0].id;
      const homeId = game.teams[1].id;
      if (ids[1] === awayId || ids[0] === homeId) {
        ordered = [ms[1], ms[0]];
        teamIds = [ids[1], ids[0]];
      }
      // Fill in a non-D1 side from the ESPN game.
      if (!teamIds[0]) teamIds[0] = awayId;
      if (!teamIds[1]) teamIds[1] = homeId;
    } else {
      const evTitle = eventTitleOrder(ms);
      if (evTitle) {
        ordered = evTitle;
        teamIds = [resolveTeam(idx, evTitle[0].yes_sub_title), resolveTeam(idx, evTitle[1].yes_sub_title)];
      }
    }
    out.push({ eventTicker, markets: ms, game, ordered, teamIds });
  }
  return out;
}

/** Without ESPN, order by the event ticker suffix (Kalshi puts away team first). */
function eventTitleOrder(ms: KalshiMarket[]): [KalshiMarket, KalshiMarket] | null {
  const tail = ms[0].event_ticker.split("-")[1] ?? ""; // 26DEC01DUKEFLA
  const codes = ms.map((m) => m.ticker.split("-").pop() ?? "");
  const body = tail.slice(7);
  if (body.startsWith(codes[0]) && body.endsWith(codes[1])) return [ms[0], ms[1]];
  if (body.startsWith(codes[1]) && body.endsWith(codes[0])) return [ms[1], ms[0]];
  return null;
}

export function pxTargets(events: MatchedEvent[]): Map<string, PxTarget> {
  const out = new Map<string, PxTarget>();
  for (const e of events) {
    out.set(e.eventTicker, {
      tickers: e.ordered.map((m) => m.ticker),
      openTime: Math.min(...e.markets.map((m) => Date.parse(m.open_time) / 1000)),
      tipTs: e.game ? Date.parse(e.game.date) / 1000 : null,
    });
  }
  return out;
}

export async function todaysEvents(env: Env, dateKey = etDateKey()) {
  const [markets, games, idx] = await Promise.all([marketsForDate(dateKey), scoreboard(dateKey), getTeamIndex(env)]);
  return { events: matchEvents(markets, games, idx), games, idx };
}

export async function buildBoard(env: Env): Promise<Board> {
  const dateKey = etDateKey();
  const [{ events, games, idx }, ranks, results, px, watchlist] = await Promise.all([
    todaysEvents(env, dateKey),
    getRanks(env),
    getResults(env),
    getPx(env, dateKey),
    getWatchlist(env).catch(() => [] as string[]),
  ]);

  const rankTeams = ranks?.teams ?? {};
  const allResults = [...Object.values(results).flat(), ...finals(games)];
  // Index results by team so each lookup is cheap.
  const byTeam = new Map<string, [string, string][]>();
  for (const r of allResults) {
    for (const id of r) {
      const list = byTeam.get(id);
      if (list) list.push(r);
      else byTeam.set(id, [r]);
    }
  }
  const nameOf = (id: string) => idx.byId.get(id)?.location ?? id;
  const isD1 = (id: string) => idx.byId.has(id);

  const boardGames: BoardGame[] = events.map((e) => {
    const g = e.game;
    const teams = e.ordered.map((m, i) => {
      const id = e.teamIds[i];
      const gt = g?.teams[i];
      const espn = id ? idx.byId.get(id) : undefined;
      const rk = id ? rankTeams[id] : undefined;
      const res = id && isD1(id) ? resumeFor(id, byTeam.get(id) ?? [], rankTeams, isD1) : null;
      const team: BoardTeam = {
        espnId: id,
        name: m.yes_sub_title,
        abbr: gt?.abbr ?? espn?.abbreviation ?? m.ticker.split("-").pop() ?? "",
        logo: gt?.logo ?? espn?.logo,
        record: gt?.record,
        score: g && g.state !== "pre" ? (gt?.score ?? null) : null,
        winner: gt?.winner,
        market: {
          ticker: m.ticker,
          yesAsk: toCents(m.yes_ask_dollars),
          yesBid: toCents(m.yes_bid_dollars),
          last: toCents(m.last_price_dollars),
          status: m.status,
          result: m.result,
          shard: m.exchange_index,
        },
        open: px.open[m.ticker] ?? null,
        close: px.close[m.ticker] ?? null,
        ranks: { kp: rk?.kp, tv: rk?.tv, bpi: rk?.bpi, comp: rk?.comp },
        bestWin: res?.bestWin ? { name: nameOf(res.bestWin.oppId), comp: res.bestWin.comp } : null,
        worstLoss: res?.worstLoss
          ? { name: isD1(res.worstLoss.oppId) ? nameOf(res.worstLoss.oppId) : "Non-D1", comp: res.worstLoss.comp }
          : null,
        stats: gt?.stats,
      };
      return team;
    }) as [BoardTeam, BoardTeam];

    const settled = e.markets.every((m) => m.result === "yes" || m.result === "no" || m.status === "finalized");
    return {
      eventTicker: e.eventTicker,
      espnId: g?.id ?? null,
      tip: g?.date ?? null,
      state: g?.state ?? (settled ? "post" : "pre"),
      detail: g?.detail ?? (settled ? "Final" : ""),
      clock: g?.clock ?? "",
      period: g?.period ?? 0,
      volume: e.markets.reduce((s, m) => s + (num(m.volume_fp) ?? 0), 0),
      teams,
    };
  });

  // Tip time, then favorite price (closing price once tipped). The app keeps live games fixed in place.
  const sorted = finalsLast(sortGames(boardGames));

  const ts = tradingStatus(env);
  return {
    date: dateKey,
    updated: new Date().toISOString(),
    games: sorted,
    ranks: { updated: ranks?.updated ?? null, sources: (ranks?.sources ?? {}) as Board["ranks"]["sources"] },
    kalshiEnv: env.KALSHI_ENV === "prod" ? "prod" : "demo",
    tradingEnabled: ts.enabled,
    tradingDisabledReason: ts.reason,
    feedEnabled: feedStatus(env).enabled,
    maxOrderDollars: Number(env.MAX_ORDER_DOLLARS || 0),
    watchlist,
  };
}
