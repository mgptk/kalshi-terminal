// Game ordering: by tip-off time, then by the favorite's price (highest first).
// Once a game has tipped, its price stops affecting the order so cards don't jump around.
import type { TradeSide } from "./types.ts";

/** The bits of a game or match that ordering needs (basketball games and tennis matches both fit). */
export interface Orderable {
  eventTicker: string;
  tip: string | null;
  state: "pre" | "in" | "post";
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
