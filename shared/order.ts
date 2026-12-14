// Game ordering: by tip-off time, then by the favorite's price (highest first).
// Once a game has tipped, its price stops affecting the order so cards don't jump around.
import type { TradeSide } from "./types.ts";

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

/**
 * Tennis order:
 * - live matches first, by the favorite's closing price (highest first), then actual start;
 * - interrupted next, ordered like live ones;
 * - upcoming next, by the favorite's opening price (highest first), then scheduled start;
 * - finished last, ordered like live ones.
 * Opening and closing prices don't change, so cards stay put. `fallback` prices a match
 * whose open/close isn't recorded yet (the close lands a minute or so after the start).
 */
const GROUP = { in: 0, interrupted: 1, pre: 2, post: 3 } as const;

export function sortTennis<G extends TennisOrderable>(matches: G[], fallback: (m: G) => number = currentFavPrice): G[] {
  const group = (m: G) => GROUP[m.state];
  const price = (m: G) => (m.state === "pre" ? favOpen(m) : favClose(m)) ?? fallback(m);
  const start = (m: G) => (m.state === "pre" ? ms(m.tip) : ms(m.started ?? m.tip));
  return [...matches].sort(
    (a, b) => group(a) - group(b) || price(b) - price(a) || start(a) - start(b) || a.eventTicker.localeCompare(b.eventTicker),
  );
}

/**
 * sortTennis with memory: for a live match whose closing price isn't recorded
 * yet, use the favorite's last price seen before it started instead of the
 * moving live price.
 */
export class TennisOrder {
  private lastPre = new Map<string, number>();

  sort<G extends TennisOrderable>(matches: G[]): G[] {
    for (const m of matches) if (m.state === "pre") this.lastPre.set(m.eventTicker, currentFavPrice(m));
    return sortTennis(matches, (m) => this.lastPre.get(m.eventTicker) ?? currentFavPrice(m));
  }
}
