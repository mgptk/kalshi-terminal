// Tennis rankings: official ATP/WTA singles ranks (ESPN top 150, the WTA's own
// list deeper) and UTR ratings, looked up a few players at a time and cached.
import { cached, clearCached, type Env, fetchJson } from "../util.ts";
import type { PlayerInfo } from "./kalshiTennis.ts";

/** "Fábio Zavalaga-Uculmana" -> "fabio zavalaga uculmana" */
export function normName(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z]+/g, " ")
    .trim();
}

/** Looser key: last word + first initial ("zverev a"). */
function shortKey(full: string): string {
  const p = normName(full).split(" ");
  return p.length > 1 ? `${p[p.length - 1]} ${p[0][0]}` : p[0] ?? "";
}

export interface RankEntry {
  rank: number;
  name: string;
}

/** Name -> rank, keyed by full name and by "last f" (only when that key is unique). */
export interface RankList {
  full: Record<string, number>;
  short: Record<string, number>;
}

export function buildRankList(entries: RankEntry[]): RankList {
  const full: Record<string, number> = {};
  const shortCount: Record<string, number> = {};
  const short: Record<string, number> = {};
  for (const e of entries) {
    const f = normName(e.name);
    if (!(f in full)) full[f] = e.rank;
    const s = shortKey(e.name);
    shortCount[s] = (shortCount[s] ?? 0) + 1;
    short[s] = e.rank;
  }
  for (const s of Object.keys(short)) if (shortCount[s] > 1) delete short[s];
  return { full, short };
}

export function lookupRank(list: RankList | undefined, name: string): number | null {
  if (!list) return null;
  return list.full[normName(name)] ?? list.short[shortKey(name)] ?? null;
}

// ---- Sources -----------------------------------------------------------------

export function parseEspnRankings(d: any): RankEntry[] {
  const ranks = d?.rankings?.[0]?.ranks ?? [];
  return ranks
    .map((r: any) => ({ rank: Number(r.current), name: String(r.athlete?.displayName ?? "") }))
    .filter((r: RankEntry) => r.rank > 0 && r.name);
}

async function fetchEspn(tour: "atp" | "wta"): Promise<RankEntry[]> {
  const d = await fetchJson(`https://site.api.espn.com/apis/site/v2/sports/tennis/${tour}/rankings`, undefined, 15000);
  const out = parseEspnRankings(d);
  if (out.length < 50) throw new Error(`ESPN ${tour.toUpperCase()} rankings: only ${out.length} players`);
  return out;
}

export function parseWtaPage(rows: any[]): RankEntry[] {
  return (rows ?? [])
    .map((r) => ({ rank: Number(r.ranking), name: String(r.player?.fullName ?? `${r.player?.firstName ?? ""} ${r.player?.lastName ?? ""}`) }))
    .filter((r) => r.rank > 0 && r.name.trim());
}

/** The WTA's own singles rankings, 100 per page. */
async function fetchWta(maxPages = 15): Promise<RankEntry[]> {
  const out: RankEntry[] = [];
  for (let page = 0; page < maxPages; page++) {
    const rows = await fetchJson<any[]>(
      `https://api.wtatennis.com/tennis/players/ranked?page=${page}&pageSize=100&type=rankSingles&sort=asc&metric=SINGLES&name=`,
      undefined,
      15000,
    );
    const got = parseWtaPage(rows);
    out.push(...got);
    if (got.length < 100) break;
  }
  if (out.length < 100) throw new Error(`WTA rankings: only ${out.length} players`);
  return out;
}

// ---- Stored rankings -----------------------------------------------------------

export interface TennisRankDoc {
  updated: string | null;
  sources: Record<string, { updated: string; via: string; count: number; error?: string }>;
  atp?: RankList;
  wta?: RankList;
  espnWta?: RankList;
}

const RANKS_KEY = "tennis:ranks:v1";

export function getTennisRanks(env: Env): Promise<TennisRankDoc> {
  return cached("tennis:ranks", 5 * 60_000, async () => (await env.KV.get<TennisRankDoc>(RANKS_KEY, "json")) ?? { updated: null, sources: {} });
}

/** Refresh each source on its own; a failure keeps that source's previous list. */
export async function refreshTennisRanks(env: Env): Promise<TennisRankDoc> {
  const doc: TennisRankDoc = (await env.KV.get<TennisRankDoc>(RANKS_KEY, "json")) ?? { updated: null, sources: {} };
  const now = new Date().toISOString();
  const run = async (key: string, via: string, fn: () => Promise<RankEntry[]>, set: (l: RankList) => void) => {
    try {
      const entries = await fn();
      set(buildRankList(entries));
      doc.sources[key] = { updated: now, via, count: entries.length };
    } catch (e: any) {
      console.error(`tennis ranks ${key} failed`, e);
      doc.sources[key] = { ...(doc.sources[key] ?? { updated: "", via, count: 0 }), error: String(e?.message ?? e) };
    }
  };
  await run("atp", "ESPN (top 150)", () => fetchEspn("atp"), (l) => (doc.atp = l));
  await run("wta", "WTA", () => fetchWta(), (l) => (doc.wta = l));
  await run("espnWta", "ESPN (top 150)", () => fetchEspn("wta"), (l) => (doc.espnWta = l));
  doc.updated = now;
  await env.KV.put(RANKS_KEY, JSON.stringify(doc));
  clearCached("tennis:ranks");
  return doc;
}

/** Retry missing or stale (>26h) ranking lists, at most every 15 minutes. */
export async function retryTennisRanks(env: Env): Promise<void> {
  const doc = await getTennisRanks(env);
  const stale = (k: string) => !doc.sources[k]?.updated || Date.now() - Date.parse(doc.sources[k].updated) > 26 * 3600_000;
  if (!["atp", "wta", "espnWta"].some(stale)) return;
  const last = Number((await env.KV.get("tennis:ranks:lastRetry")) ?? 0);
  if (Date.now() - last < 15 * 60_000) return;
  await env.KV.put("tennis:ranks:lastRetry", String(Date.now()));
  await refreshTennisRanks(env);
}

// ---- UTR ------------------------------------------------------------------------

export interface UtrEntry {
  utr: number | null; // null = hidden (non-pro) or not found
  rank: number | null; // ATP/WTA rank UTR shows for pros
  checked: number; // ms
}

const UTR_KEY = "tennis:utr:v1";
const UTR_MAX_AGE = 7 * 86400_000;
type UtrDoc = Record<string, UtrEntry>;

export function getUtr(env: Env): Promise<UtrDoc> {
  return cached("tennis:utr", 2 * 60_000, async () => (await env.KV.get<UtrDoc>(UTR_KEY, "json")) ?? {});
}

/** Pick the search hit for this player: same name (and gender when known). */
export function pickUtrHit(hits: any[], p: Pick<PlayerInfo, "name" | "gender">): UtrEntry | null {
  const want = normName(p.name);
  const sameName = (hits ?? []).map((h) => h.source ?? h).filter((s) => normName(s.displayName ?? `${s.firstName} ${s.lastName}`) === want);
  const g = p.gender === "women" ? "female" : p.gender === "men" ? "male" : null;
  const pool = g ? sameName.filter((s) => !s.gender || String(s.gender).toLowerCase() === g) : sameName;
  if (pool.length === 0) return null;
  // Prefer a pro / ranked profile when there are namesakes.
  const s = pool.find((x) => x.isPro) ?? pool[0];
  const display = String(s.singlesUtrDisplay ?? "");
  const rated = typeof s.singlesUtr === "number" && s.singlesUtr > 0 && !/x/i.test(display);
  const tour = p.gender === "women" ? "WTA" : "ATP";
  const tr = (s.thirdPartyRankings ?? []).find((r: any) => r.source === tour && r.type === "Singles" && r.rank > 0);
  return { utr: rated ? Math.round(s.singlesUtr * 100) / 100 : null, rank: tr ? Number(tr.rank) : null, checked: Date.now() };
}

/**
 * Look up UTR for players we haven't checked in a week, a few per run so we
 * never hammer UTR. Returns how many players are still waiting.
 */
export async function updateUtr(env: Env, players: PlayerInfo[], perRun = 25): Promise<number> {
  const doc: UtrDoc = (await env.KV.get<UtrDoc>(UTR_KEY, "json")) ?? {};
  const due = players.filter((p) => !doc[p.id] || Date.now() - doc[p.id].checked > UTR_MAX_AGE);
  let done = 0;
  for (const p of due.slice(0, perRun)) {
    try {
      const d = await fetchJson<{ hits: any[] }>(
        `https://api.utrsports.net/v2/search/players?query=${encodeURIComponent(p.name)}&top=10`,
        undefined,
        10000,
      );
      doc[p.id] = pickUtrHit(d.hits, p) ?? { utr: null, rank: null, checked: Date.now() };
      done++;
    } catch (e) {
      console.error("UTR lookup failed", p.name, e);
      break; // likely rate limited; try again next run
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  if (done) {
    // Forget players not checked in a month.
    for (const [id, e] of Object.entries(doc)) if (Date.now() - e.checked > 30 * 86400_000) delete doc[id];
    await env.KV.put(UTR_KEY, JSON.stringify(doc));
    clearCached("tennis:utr");
  }
  return Math.max(0, due.length - done);
}

/** Official rank for a player, best source first. */
export function officialRank(
  doc: TennisRankDoc,
  utr: UtrEntry | undefined,
  p: Pick<PlayerInfo, "name" | "gender">,
): { rank: number | null; source: string | null } {
  if (p.gender === "women") {
    const r = lookupRank(doc.wta, p.name) ?? lookupRank(doc.espnWta, p.name);
    if (r) return { rank: r, source: "WTA" };
    if (utr?.rank) return { rank: utr.rank, source: "WTA (via UTR)" };
  } else {
    const r = lookupRank(doc.atp, p.name);
    if (r) return { rank: r, source: "ATP" };
    if (utr?.rank) return { rank: utr.rank, source: "ATP (via UTR)" };
  }
  return { rank: null, source: null };
}
