import { useCallback, useMemo, useState } from "preact/hooks";
import type { PortfolioData, TradeSide } from "../../shared/types.ts";
import { api } from "./api.ts";
import { usd } from "./format.ts";
import { TradeSheet } from "./components/TradeSheet.tsx";
import type { Order } from "./components/CardBits.tsx";
import { type BoardMeta, eventOf, usePoll } from "./views/common.ts";
import { useFeed, withLive } from "./feed.ts";
import { CbbView } from "./views/CbbView.tsx";
import { TennisView } from "./views/TennisView.tsx";

type Sport = "cbb" | "tennis";
const SPORTS: [Sport, string][] = [
  ["cbb", "Basketball"],
  ["tennis", "Tennis"],
];

const PORTFOLIO_MS = 10000;

function savedSport(): Sport {
  try {
    return localStorage.getItem("sport") === "tennis" ? "tennis" : "cbb";
  } catch {
    return "cbb";
  }
}

export function App() {
  const [sport, setSportState] = useState<Sport>(savedSport);
  const setSport = (s: Sport) => {
    setSportState(s);
    try {
      localStorage.setItem("sport", s);
    } catch {}
    window.scrollTo(0, 0);
  };
  const [meta, setMeta] = useState<Partial<Record<Sport, BoardMeta>>>({});
  const current = meta[sport];
  const [portfolio, setPortfolio] = useState<PortfolioData | null>(null);
  const [portfolioErr, setPortfolioErr] = useState<string | null>(null);
  const [trade, setTrade] = useState<{ side: TradeSide; matchup: string; stream: boolean } | null>(null);
  const [settings, setSettings] = useState(false);

  const tradingEnabled = !!current?.tradingEnabled;
  const loadPortfolio = useCallback((fresh = false) => {
    if (!tradingEnabled) return;
    api
      .portfolio(fresh)
      .then((p) => (setPortfolio(p), setPortfolioErr(null)))
      .catch((e) => setPortfolioErr(e.message));
  }, [tradingEnabled]);
  usePoll(loadPortfolio, PORTFOLIO_MS, [tradingEnabled]);

  // Live feed: the view says which markets to follow; an open trade ticket's market is followed too.
  const [targets, setTargets] = useState<string[]>([]);
  const onFeedTargets = useCallback((t: string[]) => setTargets((prev) => (prev.join(",") === t.join(",") ? prev : t)), []);
  const tradeTicker = trade?.stream ? trade.side.market?.ticker : undefined;
  const feedTargets = useMemo(
    () => (tradeTicker && !targets.includes(tradeTicker) ? [...targets, tradeTicker].sort() : targets),
    [targets, tradeTicker],
  );
  const feedEnabled = tradingEnabled && !!current?.feedEnabled;
  // A fill or position change: reload the portfolio, skipping the server's short cache.
  const feed = useFeed(feedEnabled, feedTargets, () => loadPortfolio(true));

  // Watchlist: server copy plus recent local taps (KV reads can lag a write by up to a minute).
  const [watchOverrides, setWatchOverrides] = useState<Record<string, { on: boolean; until: number }>>({});
  const watched = useMemo(() => {
    const s = new Set(current?.watchlist ?? []);
    const now = Date.now();
    for (const [t, o] of Object.entries(watchOverrides)) if (o.until > now) o.on ? s.add(t) : s.delete(t);
    return s;
  }, [current, watchOverrides]);
  const toggleWatch = (eventTicker: string) => {
    const on = !watched.has(eventTicker);
    setWatchOverrides((prev) => ({ ...prev, [eventTicker]: { on, until: Date.now() + 90_000 } }));
    api.watch(eventTicker, on).catch((e) => {
      setWatchOverrides((prev) => ({ ...prev, [eventTicker]: { on: !on, until: Date.now() + 90_000 } }));
      alert(`Watchlist update failed: ${e.message}`);
    });
  };

  // Games/matches with a position or a resting order.
  const activeEvents = useMemo(() => {
    const s = new Set<string>();
    for (const p of portfolio?.positions ?? []) s.add(eventOf(p.ticker));
    for (const o of portfolio?.restingOrders ?? []) s.add(eventOf(o.ticker));
    return s;
  }, [portfolio]);
  const positionsByEvent = useMemo(() => {
    const m: Record<string, PortfolioData["positions"]> = {};
    for (const p of portfolio?.positions ?? []) (m[eventOf(p.ticker)] ??= []).push(p);
    return m;
  }, [portfolio]);
  const ordersByEvent = useMemo(() => {
    const m: Record<string, PortfolioData["restingOrders"]> = {};
    for (const o of portfolio?.restingOrders ?? []) (m[eventOf(o.ticker)] ??= []).push(o);
    return m;
  }, [portfolio]);

  const onCancel = async (o: Order) => {
    try {
      await api.cancel(o.orderId, o.ticker);
    } catch (e: any) {
      alert(`Cancel failed: ${e.message}`);
    }
    loadPortfolio(true);
  };

  const notices = (
    <>
      {portfolioErr && <div class="notice red">{portfolioErr}</div>}
      {current && !tradingEnabled && <div class="notice">Trading off: {current.tradingDisabledReason}. Viewing only.</div>}
    </>
  );

  const viewProps = {
    portfolio,
    tradingEnabled,
    watched,
    toggleWatch,
    onBuy: (side: TradeSide, matchup: string, stream = true) => setTrade({ side, matchup, stream }),
    onCancel,
    onMeta: (m: BoardMeta) => setMeta((prev) => ({ ...prev, [sport]: m })),
    positionsByEvent,
    ordersByEvent,
    activeEvents,
    notices,
    settingsOpen: settings,
    onCloseSettings: () => setSettings(false),
    livePrices: feed.prices,
    feed,
    feedEnabled,
    onFeedTargets,
  };

  return (
    <div class="app">
      <div class="status-shade" />
      <header class="topbar">
        <div class="topbar-row">
          <div class="sport-switch" role="tablist" aria-label="Sport">
            {SPORTS.map(([k, label]) => (
              <button role="tab" aria-selected={sport === k} class={sport === k ? "on" : ""} onClick={() => sport !== k && setSport(k)}>
                {label}
              </button>
            ))}
          </div>
          {current && <span class={`env ${current.kalshiEnv === "prod" ? "prod" : ""}`}>{current.kalshiEnv === "prod" ? "LIVE" : "DEMO"}</span>}
          <span class="spacer" />
          <span class="muted" style="font-size:12px">
            {current ? dateLabel(current.date) : ""}
          </span>
          <button class="icon-btn" onClick={() => setSettings(true)} aria-label="Settings">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
              <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
              <circle cx="16" cy="7" r="2" />
              <circle cx="10" cy="17" r="2" />
            </svg>
          </button>
        </div>
      </header>

      {tradingEnabled && (
        <div class="portfolio-bar" ref={pinRef}>
          <div class="portfolio num">
            <div class="pstat">
              <div class="label">Portfolio</div>
              <div class="value">{usd(portfolio?.total)}</div>
            </div>
            <div class="pstat">
              <div class="label">Positions</div>
              <div class="value">{usd(portfolio?.positionsValue)}</div>
            </div>
            <div class="pstat">
              <div class="label">Cash</div>
              <div class="value green">{usd(portfolio?.cash)}</div>
            </div>
          </div>
        </div>
      )}

      {sport === "cbb" ? <CbbView key="cbb" {...viewProps} /> : <TennisView key="tennis" {...viewProps} />}

      {trade && current && (
        <TradeSheet
          team={{ ...trade.side, market: withLive(trade.side.market, feed.prices) }}
          matchup={trade.matchup}
          maxDollars={current.maxOrderDollars}
          cash={tradeCash(portfolio, trade.side.market?.shard)}
          totalCash={portfolio?.cash ?? null}
          kalshiEnv={current.kalshiEnv}
          onClose={() => setTrade(null)}
          onPlaced={() => loadPortfolio(true)}
        />
      )}
    </div>
  );
}

/**
 * Cash an order on this market can use: what's on the market's Kalshi exchange shard.
 * Orders placed through the API don't move money between shards (Kalshi's own app does).
 */
function tradeCash(p: PortfolioData | null, shard: number | undefined): number | null {
  if (!p) return null;
  const onShard = shard !== undefined ? p.cashByShard?.[String(shard)] : undefined;
  return onShard ?? p.cash;
}

/** Shade the pinned portfolio bar once it's stuck to the top. */
function pinRef(el: HTMLDivElement | null) {
  if (!el || (el as any)._pinWatch) return;
  (el as any)._pinWatch = true;
  const onScroll = () => {
    const pinAt = parseFloat(getComputedStyle(el).top) || 0;
    el.classList.toggle("stuck", el.getBoundingClientRect().top <= pinAt + 0.5 && window.scrollY > 0);
  };
  onScroll();
  window.addEventListener("scroll", onScroll, { passive: true });
}

function dateLabel(key: string) {
  const d = new Date(Date.UTC(+key.slice(0, 4), +key.slice(4, 6) - 1, +key.slice(6, 8), 12));
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
}
