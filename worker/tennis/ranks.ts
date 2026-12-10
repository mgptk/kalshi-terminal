// Tennis rankings: official ATP/WTA singles ranks (ESPN top 150, the WTA's own
// list deeper) and UTR ratings, looked up a few players at a time and cached.
import { cached, clearCached, type Env, fetchJson } from "../util.ts";
import type { PlayerInfo } from "./kalshiTennis.ts";

// Letters that NFD doesn't split into base + accent.
const TRANSLIT: Record<string, string> = { ø: "o", æ: "ae", œ: "oe", ß: "ss", ł: "l", đ: "d", ð: "d", þ: "th", ı: "i", ŀ: "l" };

/** "Fábio Zavalaga-Uculmana" -> "fabio zavalaga uculmana"; "Elmer Møller" -> "elmer moller"; drops "(2004)". */
export function normName(s: string): string {
  return s
    .replace(/\([^)]*\)/g, " ")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[øæœßłđðþıŀ]/g, (c) => TRANSLIT[c] ?? c)
    .replace(/[^a-z]+/g, " ")
    .trim();
}

/**
 * Comparison key, looser than normName: folds German-style spellings
 * (Moeller = Möller = Moller), doubled letters (Hillaire = Hilaire) and
 * Saint/Sainte to St/Ste. Punctuation is already a word break
 * ("St-Hilaire", "St. Hilaire" -> "st hilaire").
 */
export function nameKey(s: string): string {
  return normName(s)
    .split(" ")
    .map((w) => (w === "saint" ? "st" : w === "sainte" ? "ste" : w))
    .join(" ")
    .replace(/([aou])e/g, "$1")
    .replace(/([a-z])\1+/g, "$1");
}

/**
 * How well two names match: 3 = same words (any order, e.g. "Miyoshi Kenta"),
 * 2 = one is the other minus middle names or a second surname, 0 = no match.
 */
export function nameScore(a: string, b: string): number {
  const x = nameKey(a).split(" ").filter(Boolean);
  const y = nameKey(b).split(" ").filter(Boolean);
  if (!x.length || !y.length) return 0;
  const sx = [...x].sort().join(" ");
  const sy = [...y].sort().join(" ");
  if (sx === sy) return 3;
  if (x.join("") === y.join("")) return 3; // "St Hilaire" vs "Sthilaire"
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (short.length >= 2 && short.every((t) => long.includes(t))) return 2;
  return 0;
}

/** Looser key: last word + first initial ("zverev a"). */
function shortKey(full: string): string {
  const p = nameKey(full).split(" ");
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
    const f = nameKey(e.name);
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
  return list.full[nameKey(name)] ?? list.short[shortKey(name)] ?? null;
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
  v?: number; // matcher version (UTR_MATCHER)
}

const UTR_KEY = "tennis:utr:v1";
const UTR_MAX_AGE = 7 * 86400_000;
type UtrDoc = Record<string, UtrEntry>;

export function getUtr(env: Env): Promise<UtrDoc> {
  return cached("tennis:utr", 2 * 60_000, async () => (await env.KV.get<UtrDoc>(UTR_KEY, "json")) ?? {});
}

/** Bump when matching improves, so earlier misses are looked up again. */
export const UTR_MATCHER = 3;

const isRated = (s: any) => typeof s.singlesUtr === "number" && s.singlesUtr > 0 && !/x/i.test(String(s.singlesUtrDisplay ?? ""));

/**
 * Pick the search hit for this player. Names may differ in word order, middle
 * names or spelling (Møller / Moller). Among matches, a rated pro profile wins:
 * Kalshi only lists pro events, and UTR hides ratings on non-pro profiles.
 */
export function pickUtrHit(hits: any[], p: Pick<PlayerInfo, "name" | "gender">): UtrEntry | null {
  const g = p.gender === "women" ? "female" : p.gender === "men" ? "male" : null;
  const tour = p.gender === "women" ? "WTA" : "ATP";
  const rankOf = (s: any) => (s.thirdPartyRankings ?? []).find((r: any) => r.source === tour && r.type === "Singles" && r.rank > 0);
  const pool = (hits ?? [])
    .map((h) => h.source ?? h)
    .map((s) => ({ s, score: nameScore(p.name, s.displayName ?? `${s.firstName ?? ""} ${s.lastName ?? ""}`) }))
    .filter((c) => c.score > 0 && (!g || !c.s.gender || String(c.s.gender).toLowerCase() === g));
  if (pool.length === 0) return null;
  const worth = (c: { s: any; score: number }) => (isRated(c.s) ? 100 : 0) + (rankOf(c.s) ? 10 : 0) + (c.s.isPro ? 5 : 0) + c.score;
  const { s } = pool.reduce((best, c) => (worth(c) > worth(best) ? c : best));
  const tr = rankOf(s);
  return { utr: isRated(s) ? Math.round(s.singlesUtr * 100) / 100 : null, rank: tr ? Number(tr.rank) : null, checked: Date.now(), v: UTR_MATCHER };
}

/** Keep whichever lookup result says more: a rating beats a rank beats a bare match. */
export function betterUtr(a: UtrEntry | null, b: UtrEntry | null): UtrEntry | null {
  const w = (e: UtrEntry | null) => (e ? (e.utr ? 4 : 0) + (e.rank ? 2 : 0) + 1 : 0);
  return w(b) > w(a) ? b : a;
}

/**
 * Search queries to try for a name: as listed; then first + last only (when
 * there are middle names); then, when the name has punctuation, with the
 * punctuated parts run together ("Maxime St-Hilaire" -> "Maxime StHilaire"),
 * which is how UTR's search finds some profiles.
 */
export function utrQueries(name: string): string[] {
  const clean = name.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  const w = clean.split(" ");
  const out = [clean];
  if (w.length >= 3) out.push(`${w[0]} ${w[w.length - 1]}`);
  if (/[-.'’]/.test(clean)) out.push(clean.replace(/\.\s*/g, "").replace(/[-'’]/g, ""));
  return [...new Set(out)];
}

const UTR_STATUS_KEY = "tennis:utr:status";
const MISS_RECHECK = 2 * 86400_000; // not found / hidden: try again after 2 days
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface UtrStatus {
  updated: string;
  lastError: string | null;
  lastErrorAt: string | null;
}

export function getUtrStatus(env: Env): Promise<UtrStatus | null> {
  return cached("tennis:utr:status", 2 * 60_000, async () => env.KV.get<UtrStatus>(UTR_STATUS_KEY, "json"));
}

/** Is this player due for a (re)lookup? */
export function utrDue(e: UtrEntry | undefined, now = Date.now()): boolean {
  if (!e) return true;
  if (now - e.checked > UTR_MAX_AGE) return true;
  if (e.utr === null && (e.v ?? 1) < UTR_MATCHER) return true; // missed by an older matcher
  return e.utr === null && now - e.checked > MISS_RECHECK;
}

/**
 * Look up UTR for players that are due, in the order given (put the soonest
 * matches first), a limited number per run so we never hammer UTR. Stops early
 * if UTR rate-limits or refuses us. Returns how many players are still waiting.
 */
export async function updateUtr(env: Env, players: PlayerInfo[], perRun = 40): Promise<number> {
  const doc: UtrDoc = (await env.KV.get<UtrDoc>(UTR_KEY, "json")) ?? {};
  const due = players.filter((p) => utrDue(doc[p.id]));
  let done = 0;
  let failures = 0;
  let lastError: string | null = null;
  for (const p of due.slice(0, perRun)) {
    let entry: UtrEntry | null = null;
    let ok = true;
    for (const q of utrQueries(p.name)) {
      try {
        const d = await fetchJson<{ hits: any[] }>(
          `https://api.utrsports.net/v2/search/players?query=${encodeURIComponent(q)}&top=10`,
          undefined,
          10000,
        );
        entry = betterUtr(entry, pickUtrHit(d.hits, p));
      } catch (e: any) {
        ok = false;
        lastError = `${p.name}: ${String(e?.message ?? e).slice(0, 160)}`;
        console.error("UTR lookup failed", lastError);
        if (e?.status === 429 || e?.status === 403) failures = 99; // rate limited / blocked: stop for this run
        else failures++;
        break;
      }
      await sleepMs(300);
      if (entry?.utr) break; // found a rating; no need for the shorter query
    }
    if (failures >= 3) break;
    if (!ok) continue; // leave it due; try again next run
    doc[p.id] = entry ?? { utr: null, rank: null, checked: Date.now(), v: UTR_MATCHER };
    done++;
  }
  if (done) {
    // Forget players not checked in a month.
    for (const [id, e] of Object.entries(doc)) if (Date.now() - e.checked > 30 * 86400_000) delete doc[id];
    await env.KV.put(UTR_KEY, JSON.stringify(doc));
    clearCached("tennis:utr");
  }
  const prev = await env.KV.get<UtrStatus>(UTR_STATUS_KEY, "json");
  const now = new Date().toISOString();
  await env.KV.put(
    UTR_STATUS_KEY,
    JSON.stringify({ updated: now, lastError: lastError ?? prev?.lastError ?? null, lastErrorAt: lastError ? now : (prev?.lastErrorAt ?? null) }),
  );
  clearCached("tennis:utr:status");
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
