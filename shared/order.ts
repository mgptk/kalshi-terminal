// Game ordering: by tip-off time, then by the favorite's price (highest first).
// Once a game has tipped, its price stops affecting the order so cards don't jump around.
import type { TennisMatch, TradeSide } from "./types.ts";

/** The bits of a game or match that ordering needs (basketball games and tennis matches both fit). */
export interface Orderable {
  eventTicker: string;
  tip: string | null;
  /** "interrupted" is tennis only. */
  state: "pre" | "in" | "interrupted" | "post";
  teams: TradeSide[];
}
type BoardGame = Orderable;

/** A team's current YES price: ask, falling back to last trade, then bid. */
function teamPrice(t: TradeSide): number | null {
  const m = t.market;
  return m?.yesAsk ?? m?.last ?? m?.yesBid ?? null;
}

/** Current price of the favorite (the higher-priced team), or -1 if unknown. */
export function currentFavPrice(g: BoardGame): number {
  const p = g.teams.map(teamPrice).filter((v): v is number => v !== null);
  return p.length ? Math.max(...p) : -1;
}

/** Favorite's closing (pre-tip) price, or null if not recorded yet. */
export function closingFavPrice(g: BoardGame): number | null {
  const c = g.teams.map((t) => t.close).filter((v): v is number => v !== null);
  return c.length ? Math.max(...c) : null;
}

/**
 * Price used for ordering, without memory: current price before tip,
 * closing price after tip (falling back to current until it is recorded).
 */
export function favSortPrice(g: BoardGame): number {
  if (g.state === "pre") return currentFavPrice(g);
  return closingFavPrice(g) ?? currentFavPrice(g);
}

const tipMs = (g: BoardGame) => (g.tip ? Date.parse(g.tip) : Number.POSITIVE_INFINITY);

/** Sort by tip time, then favorite price descending, then ticker for stability. */
export function sortGames<G extends Orderable>(games: G[], priceOf: (g: G) => number = favSortPrice): G[] {
  return [...games].sort(
    (a, b) => tipMs(a) - tipMs(b) || priceOf(b) - priceOf(a) || a.eventTicker.localeCompare(b.eventTicker),
  );
}

/** Keep the given order but move finished games to the bottom. */
export function finalsLast<G extends Orderable>(games: G[]): G[] {
  return [...games.filter((g) => g.state !== "post"), ...games.filter((g) => g.state === "post")];
}

/**
 * Remembers each game's ordering price across polls. Before tip it tracks the
 * live favorite price; once the game starts, the last pre-tip value is frozen
 * for the rest of the session, so live games never move.
 */
export class FrozenOrder {
  private pre = new Map<string, number>();
  private frozen = new Map<string, number>();

  priceOf = (g: BoardGame): number => {
    if (g.state === "pre") {
      const p = currentFavPrice(g);
      this.pre.set(g.eventTicker, p);
      return p;
    }
    let f = this.frozen.get(g.eventTicker);
    if (f === undefined) {
      f = this.pre.get(g.eventTicker) ?? favSortPrice(g);
      this.frozen.set(g.eventTicker, f);
    }
    return f;
  };

  sort<G extends Orderable>(games: G[]): G[] {
    // Evaluate every game once per poll so pre-tip prices are recorded before freezing.
    const keys = new Map(games.map((g) => [g.eventTicker, this.priceOf(g)]));
    return finalsLast(sortGames(games, (g) => keys.get(g.eventTicker)!));
  }
}

// ---------------------------------------------------------------- Tennis

export interface TennisOrderable extends Orderable {
  /** ISO actual start, once seen in play. */
  started: string | null;
  /** Live score: the number of sets started is the set being played. */
  live: { sets: unknown[] } | null;
}

const maxOf = (vals: (number | null)[]): number | null => {
  const v = vals.filter((n): n is number => n !== null);
  return v.length ? Math.max(...v) : null;
};
/** Favorite's opening price (the higher of the two players'). */
export const favOpen = (m: Orderable) => maxOf(m.teams.map((t) => t.open));
/** Favorite's closing price, taken at the actual start. */
export const favClose = (m: Orderable) => maxOf(m.teams.map((t) => t.close));

const ms = (iso: string | null) => (iso ? Date.parse(iso) : Number.POSITIVE_INFINITY);

/** The set being played (or where play stopped); 0 before the start. */
const setNo = (m: TennisOrderable) => (m.state === "in" || m.state === "interrupted" ? (m.live?.sets.length ?? 0) : 0);

const GROUP = { in: 0, interrupted: 1, pre: 2, post: 3 } as const;

/**
 * Tennis order:
 * - live matches first: latest set first (3rd before 2nd before 1st), then the favorite's
 *   current price, highest first;
 * - interrupted next, ordered the same way;
 * - upcoming: the favorite's current price, highest first (`upcomingByStart`: by start time,
 *   earliest first, as in the watchlist view);
 * - finished last, by the favorite's closing price.
 * Ties go to the earlier start, then the ticker.
 */
export function sortTennis<G extends TennisOrderable>(matches: G[], upcomingByStart = false): G[] {
  const price = (m: G) => (m.state === "post" ? (favClose(m) ?? currentFavPrice(m)) : currentFavPrice(m));
  const start = (m: G) => (m.state === "pre" ? ms(m.tip) : ms(m.started ?? m.tip));
  const key = new Map(matches.map((m) => [m.eventTicker, price(m)]));
  return [...matches].sort(
    (a, b) =>
      GROUP[a.state] - GROUP[b.state] ||
      setNo(b) - setNo(a) ||
      (upcomingByStart && a.state === "pre" ? start(a) - start(b) : 0) ||
      key.get(b.eventTicker)! - key.get(a.eventTicker)! ||
      start(a) - start(b) ||
      a.eventTicker.localeCompare(b.eventTicker),
  );
}

/** Which player is the favorite (higher current price), or null when level or unpriced. */
export function favoriteIdx(m: Orderable): 0 | 1 | null {
  const [a, b] = m.teams.map(teamPrice);
  if (a === null && b === null) return null;
  if (b === null || (a !== null && a > b)) return 0;
  if (a === null || b > a) return 1;
  return null;
}

/**
 * Tennis order that changes only when you ask for it. It's re-sorted (sortTennis) when the
 * view changes, i.e. a filter chip is tapped; otherwise cards keep their places, new
 * matches are added at the bottom and gone ones dropped, so nothing moves under your
 * thumb. Which player is shown on the bottom row (the favorite) is fixed at the same time.
 */
export class TennisSnapshot {
  private view: string | null = null;
  private order: string[] = [];
  private flip = new Map<string, boolean>();

  arrange<G extends TennisOrderable>(matches: G[], view: string, upcomingByStart = false): G[] {
    if (view !== this.view) {
      this.view = view;
      this.order = [];
      this.flip.clear();
    }
    const byEv = new Map(matches.map((m) => [m.eventTicker, m]));
    const kept = this.order.filter((ev) => byEv.has(ev));
    const known = new Set(kept);
    const fresh = sortTennis(
      matches.filter((m) => !known.has(m.eventTicker)),
      upcomingByStart,
    );
    const flip = new Map<string, boolean>();
    for (const ev of kept) flip.set(ev, this.flip.get(ev)!);
    for (const m of fresh) flip.set(m.eventTicker, favoriteIdx(m) === 0);
    this.flip = flip;
    this.order = [...kept, ...fresh.map((m) => m.eventTicker)];
    return this.order.map((ev) => byEv.get(ev)!);
  }

  /** Show this match's players swapped, so the favorite is on the bottom row. */
  flipped(eventTicker: string): boolean {
    return this.flip.get(eventTicker) ?? false;
  }
}

/** The same match with its players swapped, live score and stats included. */
export function flipMatch(m: TennisMatch): TennisMatch {
  const sw = <T,>(x: [T, T]): [T, T] => [x[1], x[0]];
  const other = (i: 0 | 1 | null) => (i === null ? null : ((1 - i) as 0 | 1));
  const l = m.live;
  return {
    ...m,
    teams: sw(m.teams),
    live: l && {
      ...l,
      sets: l.sets.map((s) => ({ ...s, games: sw(s.games), ...(s.tb ? { tb: sw(s.tb) } : {}) })),
      game: l.game && sw(l.game),
      server: other(l.server),
      winner: other(l.winner),
      stats: l.stats && sw(l.stats),
    },
  };
}
