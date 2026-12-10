// Actual start times of tennis matches. Kalshi only publishes the scheduled
// start (often a "not before" or "followed by" estimate), so we note when a
// match is first seen in play. Board polls (every few seconds while the app is
// open) and the 5-minute cron both call this.
import { cached, clearCached, type Env } from "../util.ts";
import type { TennisLive } from "../../shared/types.ts";

const KEY = "tennis:starts:v1";
/** Rough length of a game including changeovers, for matches first seen mid-way. */
export const GAME_SEC = 4 * 60;
const KEEP_SEC = 3 * 86400;

/** milestone id -> actual start (unix s). */
export type StartsDoc = Record<string, number>;

export function getStarts(env: Env): Promise<StartsDoc> {
  return cached("tennis:starts", 10_000, async () => (await env.KV.get<StartsDoc>(KEY, "json")) ?? {});
}

/** Has play begun? (Not just "live" status during the warm-up.) */
const inPlay = (l: TennisLive) => l.status === "live" || l.status === "started" || l.status === "interrupted";

/**
 * Best guess at when a match started, given its first sighting in play:
 * now, minus about four minutes per game already played. A match first seen
 * interrupted (rain, or suspended overnight) gives no clue, so its scheduled
 * start is used.
 */
export function estimateStart(l: TennisLive, nowS: number, scheduledS: number): number {
  if (l.status === "interrupted") return Math.min(scheduledS, Math.floor(nowS));
  const games = l.sets.reduce((n, s) => n + s.games[0] + s.games[1], 0);
  return Math.floor(nowS - games * GAME_SEC);
}

/**
 * Note the start of every match now in play that we haven't seen before, and
 * return all known starts. Existing entries are never moved later: when two
 * sightings disagree, the earlier one wins.
 */
export async function noteStarts(
  env: Env,
  live: Map<string, TennisLive>,
  scheduled: Map<string, number>,
  nowS = Date.now() / 1000,
): Promise<StartsDoc> {
  const known = await getStarts(env);
  const fresh: StartsDoc = {};
  for (const [id, l] of live)
    if (inPlay(l) && known[id] === undefined) fresh[id] = estimateStart(l, nowS, scheduled.get(id) ?? nowS);
  if (!Object.keys(fresh).length) return known;

  // Merge with the latest stored copy (another poll may have written meanwhile), keep the earliest.
  const doc: StartsDoc = (await env.KV.get<StartsDoc>(KEY, "json")) ?? {};
  for (const [id, ts] of Object.entries(fresh)) doc[id] = doc[id] === undefined ? ts : Math.min(doc[id], ts);
  for (const [id, ts] of Object.entries(doc)) if (ts < nowS - KEEP_SEC) delete doc[id];
  await env.KV.put(KEY, JSON.stringify(doc));
  clearCached("tennis:starts");
  return doc;
}
