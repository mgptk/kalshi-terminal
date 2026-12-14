import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import type { PortfolioData, TradeSide } from "../../../shared/types.ts";
import type { FeedPrice } from "../../../shared/feed.ts";
import type { Order } from "../components/CardBits.tsx";
import type { FeedInfo } from "../feed.ts";

/** What each sport's board tells the app shell. */
export interface BoardMeta {
  date: string;
  kalshiEnv: string;
  tradingEnabled: boolean;
  tradingDisabledReason?: string;
  maxOrderDollars: number;
  watchlist: string[];
  feedEnabled: boolean;
}

/** What the app shell gives each sport's view. */
export interface ViewProps {
  portfolio: PortfolioData | null;
  tradingEnabled: boolean;
  watched: Set<string>;
  toggleWatch: (eventTicker: string) => void;
  /** stream: false keeps the ticket's market off the live feed (interrupted tennis matches). */
  onBuy: (side: TradeSide, matchup: string, stream?: boolean) => void;
  onCancel: (o: Order) => Promise<void>;
  onMeta: (m: BoardMeta) => void;
  positionsByEvent: Record<string, PortfolioData["positions"]>;
  ordersByEvent: Record<string, PortfolioData["restingOrders"]>;
  activeEvents: Set<string>;
  /** Shown above the filter chips (portfolio errors, trading-off notice). */
  notices: ComponentChildren;
  settingsOpen: boolean;
  onCloseSettings: () => void;
  /** Streamed prices by market ticker (empty unless the live feed is up). */
  livePrices: Record<string, FeedPrice>;
  /** Live feed state, for Settings. */
  feed: FeedInfo;
  feedEnabled: boolean;
  /** The view reports which markets to stream (see feedTickers). */
  onFeedTargets: (tickers: string[]) => void;
}

/** How often to refresh scores for followed games (live and watched, or with a position). */
export const FAST_MS = 3000;

export const eventOf = (ticker: string) => ticker.split("-").slice(0, 2).join("-");

/** setInterval that pauses while the app is in the background and refires on return. */
export function usePoll(fn: () => void, ms: number, deps: unknown[] = []) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    let t: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      stop();
      ref.current();
      t = setInterval(() => ref.current(), ms);
    };
    const stop = () => t && clearInterval(t);
    const onVis = () => (document.visibilityState === "visible" ? start() : stop());
    start();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, deps);
}

export const updatedLabel = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
