// Live feed: a WebSocket to /api/feed that pushes prices for the games you're following
// (live and on the watchlist, or with a position) and tells us when a fill lands.
// Polling carries on underneath; streamed prices only apply while the feed is live.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { FeedPrice, FeedServerMessage } from "../../shared/feed.ts";
import type { MarketQuote } from "../../shared/types.ts";

export type FeedState = "off" | "connecting" | "live" | "down";

export interface FeedInfo {
  state: FeedState;
  /** Latest pushed prices by market ticker (empty unless the feed is live). */
  prices: Record<string, FeedPrice>;
  /** Markets requested. */
  count: number;
  lastUpdate: number | null;
  error?: string;
}

const BACKOFF_MS = [1000, 2000, 5000, 10_000, 30_000];
/** Keep the connection this long after the last followed game drops off (avoids flapping). */
const LINGER_MS = 15_000;

export function useFeed(enabled: boolean, tickers: string[], onPortfolio: () => void): FeedInfo {
  const key = tickers.join(",");
  const [state, setState] = useState<FeedState>("off");
  const [prices, setPrices] = useState<Record<string, FeedPrice>>({});
  const [lastUpdate, setLastUpdate] = useState<number | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [visible, setVisible] = useState(() => document.visibilityState === "visible");
  const [want, setWant] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const tickersRef = useRef(tickers);
  tickersRef.current = tickers;
  const onPortfolioRef = useRef(onPortfolio);
  onPortfolioRef.current = onPortfolio;

  useEffect(() => {
    const onVis = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  // Connect while there's something to follow; linger briefly once there isn't.
  useEffect(() => {
    if (enabled && visible && tickers.length) {
      setWant(true);
      return;
    }
    if (!enabled || !visible) {
      setWant(false);
      return;
    }
    const t = setTimeout(() => setWant(false), LINGER_MS);
    return () => clearTimeout(t);
  }, [enabled, visible, key]);

  useEffect(() => {
    if (!want) {
      setState("off");
      setPrices({});
      return;
    }
    let ws: WebSocket | null = null;
    let attempt = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let pfTimers: ReturnType<typeof setTimeout>[] = [];
    let stopped = false;

    const send = () => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "sub", tickers: tickersRef.current }));
    };
    const open = () => {
      setState("connecting");
      ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/feed`);
      wsRef.current = ws;
      ws.onopen = () => {
        attempt = 0;
        send();
      };
      ws.onmessage = (e) => {
        let m: FeedServerMessage;
        try {
          m = JSON.parse(String(e.data));
        } catch {
          return;
        }
        if (m.t === "status") {
          setState(m.kalshi === "live" ? "live" : m.kalshi === "down" ? "down" : "connecting");
          setError(m.kalshi === "live" ? undefined : m.error);
          if (m.kalshi !== "live") setPrices({});
        } else if (m.t === "px") {
          if (!tickersRef.current.includes(m.k)) return;
          setPrices((prev) => (prev[m.k] && prev[m.k].ts > m.ts ? prev : { ...prev, [m.k]: m }));
          setLastUpdate(Date.now());
        } else if (m.t === "pf") {
          // Kalshi's REST view can trail the fill a moment: reload now and again shortly after.
          pfTimers.forEach(clearTimeout);
          pfTimers = [setTimeout(() => onPortfolioRef.current(), 300), setTimeout(() => onPortfolioRef.current(), 2500)];
        }
      };
      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null;
        setPrices({});
        if (stopped) return;
        setState("down");
        retry = setTimeout(open, BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)]);
      };
    };
    open();
    return () => {
      stopped = true;
      clearTimeout(retry);
      pfTimers.forEach(clearTimeout);
      ws?.close(1000, "done");
      wsRef.current = null;
    };
  }, [want]);

  // New list of markets: tell the server, and drop prices we no longer follow.
  useEffect(() => {
    const ws = wsRef.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "sub", tickers }));
    setPrices((prev) => {
      const next: Record<string, FeedPrice> = {};
      for (const k of tickers) if (prev[k]) next[k] = prev[k];
      return next;
    });
  }, [key]);

  const live = state === "live";
  return useMemo(
    () => ({ state, prices: live ? prices : {}, count: tickers.length, lastUpdate, error }),
    [state, prices, live, key, lastUpdate, error],
  );
}

/** A quote with the streamed prices applied, if there are any for its market. */
export function withLive(q: MarketQuote | null, prices: Record<string, FeedPrice>): MarketQuote | null {
  const p = q ? prices[q.ticker] : undefined;
  if (!q || !p) return q;
  return { ...q, yesBid: p.b, yesAsk: p.a, last: p.l ?? q.last };
}

/** Apply streamed prices to each side of a game or match (same object back if nothing changed). */
export function liveSides<T extends { teams: [S, S] }, S extends { market: MarketQuote | null }>(
  g: T,
  prices: Record<string, FeedPrice>,
): T {
  const [a, b] = g.teams;
  const qa = withLive(a.market, prices);
  const qb = withLive(b.market, prices);
  if (qa === a.market && qb === b.market) return g;
  return { ...g, teams: [{ ...a, market: qa }, { ...b, market: qb }] };
}

type Followable = { eventTicker: string; state: string; teams: [{ market: MarketQuote | null }, { market: MarketQuote | null }] };

/**
 * Games to follow closely: live ones on the watchlist, and live or upcoming ones you hold a
 * position in. Interrupted tennis matches aren't followed until play resumes.
 */
export function followedEvents(games: Followable[], watched: Set<string>, positionEvents: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const g of games)
    if ((g.state === "in" && watched.has(g.eventTicker)) || ((g.state === "in" || g.state === "pre") && positionEvents.has(g.eventTicker))) out.add(g.eventTicker);
  return out;
}

/** Both markets of each followed game, sorted and deduped. */
export function feedTickers(games: Followable[], followed: Set<string>): string[] {
  const out = new Set<string>();
  for (const g of games) if (followed.has(g.eventTicker)) for (const t of g.teams) if (t.market?.ticker) out.add(t.market.ticker);
  return [...out].sort();
}

/** A view's followed games; also tells the shell which markets to stream (and none once the view closes). */
export function useFollowed(
  games: Followable[],
  watched: Set<string>,
  positionsByEvent: Record<string, unknown>,
  onFeedTargets: (tickers: string[]) => void,
): Set<string> {
  const posKey = Object.keys(positionsByEvent).sort().join(",");
  const followed = useMemo(() => followedEvents(games, watched, new Set(Object.keys(positionsByEvent))), [games, watched, posKey]);
  const tickers = useMemo(() => feedTickers(games, followed), [games, followed]);
  const key = tickers.join(",");
  const report = useRef(onFeedTargets);
  report.current = onFeedTargets;
  useEffect(() => report.current(tickers), [key]);
  useEffect(() => () => report.current([]), []);
  return followed;
}

/** Whether any of this game's markets is streaming. */
export const isStreaming = (g: { teams: [{ market: MarketQuote | null }, { market: MarketQuote | null }] }, prices: Record<string, FeedPrice>) =>
  g.teams.some((t) => !!(t.market && prices[t.market.ticker]));

