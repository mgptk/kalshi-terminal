// Shapes shared by the Worker API and the web app.

/** A market's current prices, in cents. */
export interface MarketQuote {
  ticker: string;
  yesAsk: number | null;
  yesBid: number | null;
  last: number | null;
  status: string;
  result: string;
  /** Kalshi exchange shard (an order can only use the cash held on its market's shard). */
  shard?: number;
}

/** One side of a game or match that can be bought: a team or a player. */
export interface TradeSide {
  name: string;
  abbr: string;
  logo?: string;
  market: MarketQuote | null;
  open: number | null;
  close: number | null;
}

export interface BoardTeam {
  espnId: string | null;
  name: string;
  abbr: string;
  logo?: string;
  record?: string;
  score: number | null;
  winner?: boolean;
  market: MarketQuote | null;
  open: number | null; // cents, first trade
  close: number | null; // cents, last trade before tip
  ranks: { kp?: number; tv?: number; bpi?: number; comp?: number };
  bestWin?: { name: string; comp: number | null } | null;
  worstLoss?: { name: string; comp: number | null } | null;
  stats?: { reb?: number; fgPct?: number; fg3Pct?: number; fg3m?: number; fg3a?: number };
}

export interface BoardGame {
  eventTicker: string;
  espnId: string | null;
  tip: string | null; // ISO
  state: "pre" | "in" | "post";
  detail: string; // "9:38 - 2nd", "Final"
  clock: string;
  period: number;
  volume: number; // contracts, both markets
  teams: [BoardTeam, BoardTeam]; // [away, home]
}

export interface Board {
  date: string; // YYYYMMDD (ET)
  updated: string;
  games: BoardGame[];
  ranks: {
    updated: string | null;
    sources: Record<string, { updated: string; via: string; count: number; error?: string }>;
  };
  kalshiEnv: string;
  tradingEnabled: boolean;
  tradingDisabledReason?: string;
  /** Live price/position feed available (WebSocket /api/feed). */
  feedEnabled: boolean;
  maxOrderDollars: number;
  /** Event tickers on the watchlist. */
  watchlist: string[];
}

export interface LiveTeam {
  id: string;
  reb?: number;
  oreb?: number;
  fouls?: number;
  fg?: string;
  fgPct?: number;
  fg3?: string;
  fg3Pct?: number;
  ft?: string;
  ftPct?: number;
  to?: number;
  halfFouls: number;
  bonus: "none" | "bonus" | "double";
}

export interface LiveGame {
  id: string;
  teams: LiveTeam[];
  run: { points: Record<string, number>; windowSec: number } | null;
  box?: {
    labels: string[];
    teams: { id: string; players: { name: string; pos?: string; starter: boolean; stats: string[] }[]; totals: string[] }[];
  };
}

export interface ChartData {
  eventTicker: string;
  tip: string | null;
  /** Per market ticker: [unix seconds, cents] points (last trade). */
  series: Record<string, [number, number][]>;
  open: Record<string, number | null>;
  close: Record<string, number | null>;
}

export interface PortfolioData {
  env: string;
  /** All shards, rounded down to the cent. */
  cash: number;
  /** Cash per Kalshi exchange shard, rounded down. */
  cashByShard?: Record<string, number>;
  positionsValue: number;
  total: number;
  restingOrders: {
    orderId: string;
    ticker: string;
    side: "yes" | "no";
    priceCents: number;
    remaining: number;
    filled: number;
    createdTime: string;
  }[];
  /** Non-zero holdings in today's-series markets; contracts are signed (+YES / -NO). */
  positions: { ticker: string; contracts: number; avgPriceCents: number | null }[];
}

// ---------------------------------------------------------------- Tennis

export type TennisTour = "atp" | "wta" | "challenger" | "itf";

export interface TennisPlayer extends TradeSide {
  /** Kalshi structured-target id. */
  id: string;
  /** Last name, for tight spots. */
  short: string;
  country: string | null;
  /** Flag image URL (Kalshi). */
  logo?: string;
  /** Official ATP/WTA singles rank. */
  rank: number | null;
  rankSource: string | null;
  /** UTR singles rating (pros only; hidden for others). */
  utr: number | null;
  /** When the rating is hidden: its whole-number part ("8.xx" -> 8). */
  utrBand: number | null;
  elo: number | null;
  eloRank: number | null;
  /** Season record from Kalshi results, e.g. "12-5". */
  record: string | null;
  seed: number | null;
  winner?: boolean;
}

export interface TennisSetScore {
  games: [number, number];
  /** Tiebreak points, when the set went to one. */
  tb?: [number, number];
}

export interface TennisStats {
  aces: number;
  doubleFaults: number;
  firstServeIn: number; // count
  firstServePct: number | null; // %
  firstServeWonPct: number | null; // %
  secondServeWonPct: number | null; // %
  breakPointsWon: number;
  breakPoints: number;
  serviceGamesWon: number;
  pointsWon: number;
  last10: number; // points won of the last 10
}

export interface TennisLive {
  milestoneId: string;
  /** Kalshi status: not_started, live, started, interrupted, closed, cancelled… */
  status: string;
  /** e.g. "1st_set", "ended", "retired". */
  matchStatus: string;
  delayed: boolean;
  sets: TennisSetScore[];
  /** Current game points as shown: "0", "15", "30", "40", "A". */
  game: [string, string] | null;
  /** 0 or 1 = which player is serving. */
  server: 0 | 1 | null;
  winner: 0 | 1 | null;
  stats: [TennisStats, TennisStats] | null;
}

export interface TennisMatch {
  eventTicker: string;
  milestoneId: string;
  series: string;
  tour: TennisTour;
  gender: "men" | "women";
  tournament: string;
  round: string;
  bestOf: number | null;
  tip: string | null; // ISO scheduled (projected) start
  /** ISO actual start, once the match has been seen in play. */
  started: string | null;
  /** "interrupted": started, then stopped (rain, light, suspended overnight); resumes later. */
  state: "pre" | "in" | "interrupted" | "post";
  /** "Set 2", "Final", "Retired", "Interrupted", "Cancelled". */
  detail: string;
  volume: number;
  teams: [TennisPlayer, TennisPlayer];
  live: TennisLive | null;
}

export interface TennisBoard {
  date: string; // YYYYMMDD (ET)
  updated: string;
  matches: TennisMatch[];
  ranks: {
    updated: string | null;
    sources: Record<string, { updated: string; via: string; count: number; error?: string }>;
  };
  elo: { updated: string | null; matches: number; through: string | null } | null;
  /** UTR coverage for today's players. */
  utr: { players: number; checked: number; rated: number; banded: number; ranked: number; lastError: string | null; lastErrorAt: string | null };
  kalshiEnv: string;
  tradingEnabled: boolean;
  tradingDisabledReason?: string;
  /** Live price/position feed available (WebSocket /api/feed). */
  feedEnabled: boolean;
  maxOrderDollars: number;
  watchlist: string[];
}
