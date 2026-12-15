import { accessConfigured, feedStatus, requireAccess, tradingStatus } from "./access.ts";
import { buildBoard, pxTargets, todaysEvents } from "./board.ts";
import { summary } from "./espn.ts";
import { cancelOrder, getPortfolio, placeOrder } from "./kalshi.ts";
import { chart, updatePx } from "./prices.ts";
import { backfillResults, getRanks, getTeams, importKenpom, refreshRanks, retryMissingRanks } from "./ranks.ts";
import { clearCached, type Env, etDateKey, HttpError, json } from "./util.ts";
import { decidedOnBoard, pruneDecided, setWatched, unwatch } from "./watchlist.ts";
import { buildTennisBoard, FAST_LIVE_MAX, fastLive, utrOrder, pxKey, tennisPxTargets, tennisToday } from "./tennis/board.ts";
import { getTennisRanks, refreshTennisRanks, retryTennisRanks, updateUtr } from "./tennis/ranks.ts";
import { eloStep } from "./tennis/elo.ts";
import { TENNIS_SERIES } from "./kalshi.ts";

const WATCHABLE = new RegExp(`^(KXNCAAMBGAME|${Object.keys(TENNIS_SERIES).join("|")})-[A-Z0-9]+$`);

async function route(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;

  // With Access configured, every API call must carry a valid Access token.
  if (accessConfigured(env)) await requireAccess(req, env);

  // Block cross-site writes.
  if (method !== "GET" && method !== "HEAD") {
    const origin = req.headers.get("origin");
    if (origin && origin !== url.origin) throw new HttpError(403, "Cross-origin request blocked");
  }

  if (method === "GET" && path === "/api/board") {
    const board = await buildBoard(env);
    // First run after deploy: kick off rankings/results in the background.
    if (!board.ranks.updated) ctx.waitUntil(initialLoad(env));
    board.watchlist = dropDecided(env, ctx, board.watchlist, board.games);
    return json(board);
  }

  if (method === "GET" && path === "/api/live") {
    const ids = (url.searchParams.get("ids") ?? "").split(",").filter((x) => /^\d+$/.test(x)).slice(0, 40);
    // ?fast: a few followed games, polled every 3s, so a shorter cache (ESPN updates every few seconds).
    const ttl = url.searchParams.has("fast") && ids.length <= FAST_LIVE_MAX ? 2500 : 8000;
    const settled = await Promise.allSettled(ids.map((id) => summary(id, false, ttl)));
    return json({ games: settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])) });
  }

  let m: RegExpMatchArray | null;
  if (method === "GET" && (m = path.match(/^\/api\/box\/(\d+)$/))) {
    return json(await summary(m[1], true));
  }

  if (method === "GET" && (m = path.match(/^\/api\/chart\/([A-Z0-9-]+)$/))) {
    const dateKey = etDateKey();
    const { events } = await todaysEvents(env, dateKey);
    const target = pxTargets(events).get(m[1]);
    if (!target) throw new HttpError(404, "Game not found");
    return json(await chart(env, m[1], target, dateKey));
  }

  if (method === "GET" && path === "/api/tennis/board") {
    const board = await buildTennisBoard(env);
    // First run after deploy: load rankings in the background.
    if (!board.ranks.updated) ctx.waitUntil(tennisInitialLoad(env));
    board.watchlist = dropDecided(env, ctx, board.watchlist, board.matches);
    return json(board);
  }

  if (method === "GET" && path === "/api/tennis/live") {
    const ids = (url.searchParams.get("ids") ?? "").split(",").filter((x) => /^[A-Za-z0-9-]{1,64}$/.test(x));
    return json({ updated: new Date().toISOString(), live: await fastLive(ids.slice(0, FAST_LIVE_MAX)) });
  }

  if (method === "GET" && (m = path.match(/^\/api\/tennis\/chart\/([A-Z0-9-]+)$/))) {
    const dateKey = etDateKey();
    const target = tennisPxTargets(await tennisToday(env, dateKey)).get(m[1]);
    if (!target) throw new HttpError(404, "Match not found");
    return json(await chart(env, m[1], target, pxKey(dateKey)));
  }

  if (method === "GET" && path === "/api/portfolio") {
    await requireTrading(req, env);
    return json(await getPortfolio(env, url.searchParams.has("fresh")));
  }

  // Live feed: a WebSocket to the Feed Durable Object, which streams prices and fills from Kalshi.
  if (method === "GET" && path === "/api/feed") {
    await requireTrading(req, env);
    // WebSocket handshakes skip CORS, so only our own pages may open one.
    if (req.headers.get("origin") !== url.origin) throw new HttpError(403, "Cross-origin feed blocked");
    const fs = feedStatus(env);
    if (!fs.enabled) throw new HttpError(404, fs.reason ?? "Live feed off", "feed_off");
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") throw new HttpError(426, "Expected a WebSocket");
    const ns = env.FEED_DO!;
    return ns.get(ns.idFromName("feed")).fetch(req);
  }

  if (method === "POST" && path === "/api/order") {
    await requireTrading(req, env);
    const body = (await req.json()) as { ticker: string; priceCents: number; dollars: number; tif: "gtc" | "ioc" };
    const result = await placeOrder(env, {
      ticker: String(body.ticker ?? ""),
      priceCents: Number(body.priceCents),
      dollars: Number(body.dollars),
      tif: body.tif === "ioc" ? "ioc" : "gtc",
    });
    clearCached("kalshi:portfolio:");
    return json(result);
  }

  if (method === "DELETE" && (m = path.match(/^\/api\/order\/([A-Za-z0-9-]+)$/))) {
    await requireTrading(req, env);
    const res = await cancelOrder(env, m[1], url.searchParams.get("ticker") ?? "");
    clearCached("kalshi:portfolio:");
    return json(res);
  }

  if (method === "POST" && path === "/api/watchlist") {
    await requireAccess(req, env);
    const body = (await req.json()) as { eventTicker?: string; on?: boolean };
    const t = String(body.eventTicker ?? "");
    if (!WATCHABLE.test(t)) throw new HttpError(400, "Not a game or match");
    return json({ watchlist: await setWatched(env, t, !!body.on) });
  }

  if (method === "POST" && path === "/api/kenpom") {
    await requireAccess(req, env);
    const text = await req.text();
    if (text.length > 500_000) throw new HttpError(413, "Too much text");
    const res = await importKenpom(env, text);
    clearCached("ranks");
    return json(res, res.ok ? 200 : 400);
  }

  if (method === "POST" && path === "/api/refresh") {
    await requireAccess(req, env);
    const doc = await refreshRanks(env);
    const left = await backfillResults(env, 8);
    clearCached("ranks");
    clearCached("results");
    return json({ sources: doc.sources, resultDatesRemaining: left });
  }

  if (method === "POST" && path === "/api/tennis/refresh") {
    await requireAccess(req, env);
    const doc = await refreshTennisRanks(env);
    return json({ sources: doc.sources });
  }

  if (method === "GET" && path === "/api/ranks") {
    return json(await getRanks(env));
  }

  throw new HttpError(404, "Not found");
}

/**
 * Take games off the watchlist the moment the board shows them as Won / Lost: drop them from this
 * response and remove them from the stored list in the background.
 */
function dropDecided(env: Env, ctx: ExecutionContext, watchlist: string[], games: Parameters<typeof decidedOnBoard>[1]): string[] {
  const done = decidedOnBoard(watchlist, games);
  if (!done.length) return watchlist;
  ctx.waitUntil(
    unwatch(env, done).then(
      () => console.log(`watchlist: removed decided ${done.join(", ")}`),
      (e) => console.error("watchlist: removing decided games failed", e),
    ),
  );
  return watchlist.filter((t) => !done.includes(t));
}

async function requireTrading(req: Request, env: Env) {
  await requireAccess(req, env);
  const ts = tradingStatus(env);
  if (!ts.enabled) throw new HttpError(503, ts.reason ?? "Trading disabled", "trading_disabled");
}

let tennisLoadRunning = false;
async function tennisInitialLoad(env: Env) {
  if (tennisLoadRunning) return;
  tennisLoadRunning = true;
  try {
    const doc = await getTennisRanks(env);
    if (!doc.updated) await refreshTennisRanks(env);
  } finally {
    tennisLoadRunning = false;
  }
}

let initialLoadRunning = false;
async function initialLoad(env: Env) {
  if (initialLoadRunning) return;
  initialLoadRunning = true;
  try {
    await getTeams(env);
    await refreshRanks(env);
    clearCached("ranks");
  } finally {
    initialLoadRunning = false;
  }
}

async function every5min(env: Env) {
  // Each step runs on its own so one failure (e.g. a Kalshi rate limit) doesn't skip the rest.
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      console.error(`5-min job: ${name} failed`, e);
    }
  };
  const dateKey = etDateKey();
  await step("prices", async () => {
    const { events } = await todaysEvents(env, dateKey);
    await updatePx(env, dateKey, [...pxTargets(events).values()]);
  });
  // Keep filling in season results until the backfill is complete.
  await step("results", () => backfillResults(env, 4));
  // Retry Torvik/BPI if either is missing or stale.
  await step("ranks", () => retryMissingRanks(env));

  // Tennis: opening/closing prices, UTR lookups for today's players, rankings retry, Elo results.
  let today: Awaited<ReturnType<typeof tennisToday>> | null = null;
  await step("tennis prices", async () => {
    today = await tennisToday(env, dateKey);
    await updatePx(env, pxKey(dateKey), [...tennisPxTargets(today).values()]);
  });
  await step("tennis utr", async () => {
    if (!today) return;
    const waiting = await updateUtr(env, utrOrder(today), 40);
    if (waiting) console.log(`tennis utr: ${waiting} players still to look up`);
  });
  await step("tennis ranks", () => retryTennisRanks(env));
  await step("tennis elo", async () => console.log(await eloStep(env, 6)));

  // Both sports: drop watched games once Kalshi has settled them.
  await step("watchlist", async () => {
    const removed = await pruneDecided(env);
    if (removed.length) console.log(`watchlist: removed decided ${removed.join(", ")}`);
  });
}

async function daily(env: Env) {
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      console.error(`daily job: ${name} failed`, e);
    }
  };
  await step("teams", () => getTeams(env, true));
  await step("ranks", () => refreshRanks(env));
  await step("results", () => backfillResults(env, 6));
  await step("tennis ranks", () => refreshTennisRanks(env));
}

export { Feed } from "./feed.ts";

export default {
  async fetch(req, env, ctx): Promise<Response> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);
    try {
      return await route(req, env, ctx);
    } catch (e: any) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status >= 500) console.error(e);
      return json({ error: e?.message ?? String(e), code: e?.code }, status);
    }
  },

  async scheduled(event, env, ctx) {
    const job = event.cron === "0 11 * * *" ? daily(env) : every5min(env);
    ctx.waitUntil(job.catch((e) => console.error(`cron ${event.cron} failed`, e)));
  },
} satisfies ExportedHandler<Env>;
