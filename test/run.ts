// Minimal test runner: `npm test`. Uses real ESPN/Kalshi/Torvik/BPI samples in test/fixtures.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generateKeyPairSync, createPublicKey, verify as nodeVerify, constants } from "node:crypto";
import { buildTeamIndex, resolveTeam } from "../worker/teams.ts";
import { parseScoreboard, parseSummary, elapsedSec, scoringRun, halfFouls } from "../worker/espn.ts";
import { composite, parseBpi, parseKenpomPaste, parseTorvik, resumeFor, finals } from "../worker/ranks.ts";
import { contractsFor, estimateFee, floorCents, parseBalance, pkcs1ToPkcs8 } from "../worker/kalshi.ts";
import { matchEvents } from "../worker/board.ts";
import { closeFrom, openFrom } from "../worker/prices.ts";
import { addDays, etDateKey, etMidnightTs, kalshiDateCode } from "../worker/util.ts";
import { requireAccess } from "../worker/access.ts";
import { roundLabel } from "../web/src/format.ts";
import { decidedOnBoard, eventDecided, pruneDecided, setWatched } from "../worker/watchlist.ts";
import { favoriteIdx, flipMatch, FrozenOrder, sortGames, sortTennis, TennisSnapshot } from "../shared/order.ts";
import { estimateStart, GAME_SEC, noteStarts } from "../worker/tennis/starts.ts";
import { feeOptimizedDollars, maxOrderDollars } from "../shared/orderMath.ts";
import { parseLive, parseMatches, parsePlayer } from "../worker/tennis/kalshiTennis.ts";
import { inWindow, matchState } from "../worker/tennis/board.ts";
import { buildRankList, lookupRank, nameScore, normName, officialRank, parseEspnRankings, parseWtaPage, pickUtrHit, betterUtr, parseUtrProfile, utrCandidates, UTR_MATCHER, utrDue, utrQueries, jaroWinkler, kalshiCountry, utrCountry, sameCountry } from "../worker/tennis/ranks.ts";
import { computeElo, pairHalves, SEED_ELO, tierOf, windowCut } from "../worker/tennis/elo.ts";
import { dollarsToCents, FEED_MAX_TICKERS, parseSubscribe, priceFromKalshi } from "../shared/feed.ts";
import { FeedHub, HEALTH_EVERY_MS, HEALTH_TIMEOUT_MS, IDLE_CLOSE_MS, type KalshiSocket } from "../worker/feedHub.ts";
import { followedEvents, feedTickers, liveSides } from "../web/src/feed.ts";

const fx = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const tests: [string, () => void | Promise<void>][] = [];
const test = (name: string, fn: () => void | Promise<void>) => tests.push([name, fn]);

const teams = fx("teams.json");
const idx = buildTeamIndex(teams);

test("team names: every Torvik team resolves to a distinct ESPN team", () => {
  const tv = parseTorvik(fx("torvik.json"), idx);
  assert.equal(tv.unmatched?.length, 0, `unmatched: ${tv.unmatched}`);
  assert.equal(Object.keys(tv.ranks).length, 365);
});

test("team names: tricky spellings", () => {
  const cases: [string, string][] = [
    ["UConn", "UConn"],
    ["Connecticut", "UConn"],
    ["Ole Miss", "Ole Miss"],
    ["Miami (FL)", "Miami"],
    ["Miami OH", "Miami (OH)"],
    ["N.C. State", "NC State"],
    ["Saint Mary's", "Saint Mary's"],
    ["St. John's", "St. John's"],
    ["Hawai'i", "Hawai'i"],
    ["Boston University", "Boston University"],
    ["Boston College", "Boston College"],
    ["Texas A&M Corpus Chris", "Texas A&M-Corpus Christi"],
    ["Louisiana Monroe", "UL Monroe"],
    ["Cal St. Bakersfield", "Cal State Bakersfield"],
    ["Tennessee Martin", "UT Martin"],
    ["New Orleans", "LSU New Orleans"],
    ["Southern University", "Southern"],
    ["Seattle", "Seattle U"],
  ];
  for (const [input, espnLocation] of cases) {
    const id = resolveTeam(idx, input);
    const t = teams.find((x: any) => x.location === espnLocation);
    assert.ok(t, `fixture has no ESPN team "${espnLocation}"`);
    assert.equal(id, t.id, `${input} -> ${id ? idx.byId.get(id)?.location : null}, expected ${espnLocation}`);
  }
});

test("BPI: ranks for all D1 teams", () => {
  const b = parseBpi(fx("bpi.json"));
  assert.equal(Object.keys(b.ranks).length, 365);
  assert.ok(Object.values(b.ranks).includes(1));
});

test("composite: average of available ranks, then ranked", () => {
  const c = composite({
    kp: { updated: "", via: "", ranks: { a: 1, b: 3, c: 2 } },
    tv: { updated: "", via: "", ranks: { a: 2, b: 1, c: 3 } },
    bpi: { updated: "", via: "", ranks: { a: 1, b: 2 } }, // c missing from BPI
  });
  assert.equal(c.a.avg, 1.3);
  assert.equal(c.a.comp, 1);
  assert.equal(c.b.avg, 2);
  assert.equal(c.b.comp, 2);
  assert.equal(c.c.avg, 2.5);
  assert.equal(c.c.comp, 3);
});

test("best win / worst loss", () => {
  const ranks = { x: { comp: 5 }, y: { comp: 200 }, z: { comp: 50 }, w: { comp: 120 } };
  const results: [string, string][] = [
    ["t", "y"], // beat #200
    ["t", "x"], // beat #5  <- best win
    ["z", "t"], // lost to #50
    ["w", "t"], // lost to #120 <- worst loss
  ];
  const r = resumeFor("t", results, ranks, () => true);
  assert.deepEqual(r.bestWin, { oppId: "x", comp: 5 });
  assert.deepEqual(r.worstLoss, { oppId: "w", comp: 120 });
  // A loss to a non-D1 team is the worst possible.
  const r2 = resumeFor("t", [...results, ["nond1", "t"]], ranks, (id) => id !== "nond1");
  assert.deepEqual(r2.worstLoss, { oppId: "nond1", comp: null });
  // Unbeaten: no worst loss.
  assert.equal(resumeFor("t", [["t", "x"]], ranks, () => true).worstLoss, undefined);
});

test("KenPom paste parsing", () => {
  const text = [
    "Rk\tTeam\tConf\tW-L\tNetRtg",
    "1\tHouston\tB12\t8-0\t+32.51",
    "2\tDuke 1\tACC\t7-1\t+30.10", // with seed
    "3 Connecticut BE 6-1 +29.0",
    "4\tSaint Mary's\tWCC\t7-0\t+25.3",
    "5\tTexas A&M Corpus Chris\tSlnd\t3-4\t+1.0",
    "junk line",
  ].join("\n");
  const r = parseKenpomPaste(text, idx);
  assert.equal(Object.keys(r.ranks).length, 5, `unmatched: ${r.unmatched}`);
  const id = (loc: string) => teams.find((t: any) => t.location === loc)?.id;
  assert.equal(r.ranks[id("Houston")], 1);
  assert.equal(r.ranks[id("Duke")], 2);
  assert.equal(r.ranks[id("UConn")], 3);
});

test("ESPN scoreboard parsing", () => {
  const games = parseScoreboard(fx("scoreboard.json"));
  assert.ok(games.length > 30);
  for (const g of games) {
    assert.equal(g.teams.length, 2);
    assert.equal(g.teams[0].homeAway, "away");
    assert.equal(g.teams[1].homeAway, "home");
  }
  const live = games.find((g) => g.state === "in");
  if (live) assert.ok(live.teams[0].stats?.reb !== undefined, "live game has rebounds");
  assert.ok(Array.isArray(finals(games)));
});

test("ESPN summary: stats, half fouls, bonus, run", () => {
  const live = parseSummary(fx("summary.json"), true);
  assert.equal(live.teams.length, 2);
  for (const t of live.teams) {
    assert.ok(typeof t.reb === "number");
    assert.ok(typeof t.fouls === "number");
    assert.ok(t.fg && /^\d+-\d+$/.test(t.fg));
    assert.ok(t.halfFouls >= 0 && t.halfFouls <= (t.fouls ?? 0));
  }
  assert.ok(live.run, "run computed");
  assert.ok(live.box && live.box.labels.includes("PTS") && live.box.teams[0].players.length > 0);
});

test("game clock + scoring run math", () => {
  assert.equal(elapsedSec(1, 1200), 0);
  assert.equal(elapsedSec(2, 1200), 1200);
  assert.equal(elapsedSec(2, 0), 2400);
  assert.equal(elapsedSec(3, 300), 2400);
  assert.equal(elapsedSec(3, 0), 2700);
  const plays = [
    { period: 2, clock: 600, type: "JumpShot", teamId: "h", home: 50, away: 50 },
    { period: 2, clock: 400, type: "JumpShot", teamId: "h", home: 52, away: 50 }, // 240s before "now"
    { period: 2, clock: 300, type: "JumpShot", teamId: "a", home: 52, away: 55 },
    { period: 2, clock: 200, type: "LayUpShot", teamId: "a", home: 52, away: 57 },
    { period: 2, clock: 170, type: "MadeFreeThrow", teamId: "h", home: 53, away: 57 },
  ];
  const run = scoringRun(plays, 2, 160, "h", "a")!;
  assert.deepEqual(run.points, { h: 1, a: 7 });
  // Fouls: 1st half counts alone; 2nd half carries into OT.
  const f = [
    { period: 1, clock: 10, type: "PersonalFoul", teamId: "h", home: 0, away: 0 },
    { period: 2, clock: 10, type: "Shooting Foul", teamId: "h", home: 0, away: 0 },
    { period: 3, clock: 10, type: "PersonalFoul", teamId: "h", home: 0, away: 0 },
    { period: 3, clock: 10, type: "Foul Shot", teamId: "a", home: 0, away: 0 },
  ];
  assert.deepEqual(halfFouls(f, 1, ["h", "a"]), { h: 1, a: 0 });
  assert.deepEqual(halfFouls(f, 3, ["h", "a"]), { h: 2, a: 0 });
});

test("Kalshi markets match ESPN games", () => {
  const markets = fx("kalshi_markets.json").markets;
  const games = parseScoreboard(fx("scoreboard.json"));
  const events = matchEvents(markets, games, idx);
  assert.equal(events.length, markets.length / 2);
  const matched = events.filter((e) => e.game);
  const unmatched = events.filter((e) => !e.game).map((e) => e.eventTicker);
  assert.ok(matched.length >= events.length - 2, `unmatched: ${unmatched}`);
  for (const e of matched) {
    // ordered [away, home] like ESPN
    assert.equal(e.teamIds[0], e.game!.teams[0].id, e.eventTicker);
    assert.equal(e.teamIds[1], e.game!.teams[1].id, e.eventTicker);
  }
});

test("open / close prices from candles", () => {
  const c = (ts: number, close?: string, prev?: string, open?: string) => ({
    end_period_ts: ts,
    price: { close_dollars: close, previous_dollars: prev, open_dollars: open },
  });
  const candles = [c(100), c(160, "0.55", undefined, "0.52"), c(220, undefined, "0.55"), c(280, "0.61"), c(340, "0.70")];
  assert.equal(openFrom(candles), 52);
  assert.equal(closeFrom(candles, 300), 61);
  assert.equal(closeFrom(candles, 250), 55);
});

test("order sizing and fee estimate", () => {
  assert.equal(contractsFor(50, 62), 80.64);
  assert.equal(contractsFor(10, 33), 30.3);
  assert.equal(contractsFor(0, 50), 0);
  assert.equal(estimateFee(100, 50), 1.75);
  assert.ok(contractsFor(50, 62) * 0.62 <= 50);
});

test("ET dates and Kalshi date code", () => {
  assert.equal(kalshiDateCode("20261201"), "26DEC01");
  assert.equal(addDays("20261130", 1), "20261201");
  assert.equal(etDateKey(new Date("2026-12-02T04:30:00Z")), "20261201"); // 11:30pm ET
  assert.equal(etMidnightTs("20261201"), Date.parse("2026-12-01T05:00:00Z") / 1000);
  assert.equal(etMidnightTs("20260701"), Date.parse("2026-07-01T04:00:00Z") / 1000);
});

test("Kalshi request signing: PKCS#1 key wraps to PKCS#8 and signs RSA-PSS", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pkcs1 = privateKey.export({ type: "pkcs1", format: "der" });
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pkcs1ToPkcs8(new Uint8Array(pkcs1)),
    { name: "RSA-PSS", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const msg = new TextEncoder().encode("1703123456789GET/trade-api/v2/portfolio/balance");
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "RSA-PSS", saltLength: 32 }, key, msg));
  const ok = nodeVerify(
    "sha256",
    msg,
    { key: createPublicKey(publicKey.export({ type: "spki", format: "pem" })), padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
    sig,
  );
  assert.ok(ok);
});

test("Cloudflare Access JWT verification", async () => {
  const team = "autumn-brook-6d16.cloudflareaccess.com";
  const aud = "b11032c8be686476fadaa9e68e8294919cd882098d9473cc944acef3969825ef";
  const kp = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = { ...(await crypto.subtle.exportKey("jwk", kp.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const b64u = (b: Uint8Array | string) =>
    Buffer.from(b).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  const sign = async (payload: object, kid = "k1") => {
    const h = b64u(JSON.stringify({ alg: "RS256", kid, typ: "JWT" }));
    const p = b64u(JSON.stringify(payload));
    const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, new TextEncoder().encode(`${h}.${p}`)));
    return `${h}.${p}.${b64u(sig)}`;
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any) => {
    assert.equal(String(url), `https://${team}/cdn-cgi/access/certs`);
    return new Response(JSON.stringify({ keys: [jwk] }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const env: any = { ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: aud };
    const now = Math.floor(Date.now() / 1000);
    const good = { aud: [aud], iss: `https://${team}`, exp: now + 3600, iat: now, email: "me@example.com" };
    const req = (tok: string, viaCookie = false) =>
      new Request("https://x.workers.dev/api/board", {
        headers: viaCookie ? { cookie: `foo=1; CF_Authorization=${tok}` } : { "cf-access-jwt-assertion": tok },
      });
    assert.equal((await requireAccess(req(await sign(good)), env)).email, "me@example.com");
    assert.equal((await requireAccess(req(await sign(good), true), env)).email, "me@example.com");
    const rejects = async (r: Request, status: number) =>
      assert.rejects(() => requireAccess(r, env), (e: any) => e.status === status);
    await rejects(new Request("https://x.workers.dev/api/board"), 401); // no token
    await rejects(req(await sign({ ...good, aud: ["other"] })), 403); // wrong app
    await rejects(req(await sign({ ...good, exp: now - 10 })), 401); // expired
    await rejects(req(await sign({ ...good, iss: "https://evil.cloudflareaccess.com" })), 403); // wrong team
    const tok = await sign(good);
    await rejects(req(tok.slice(0, -4) + (tok.endsWith("AAAA") ? "BBBB" : "AAAA")), 401); // tampered signature
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("game order: tip time, then favorite price; live games stay put", () => {
  const team = (ask: number | null, close: number | null = null) =>
    ({ market: { ticker: "", yesAsk: ask, yesBid: null, last: null, status: "active", result: "" }, close }) as any;
  const game = (id: string, tip: string, a: number, h: number, state = "pre", closes: (number | null)[] = [null, null]) =>
    ({ eventTicker: id, tip, state, teams: [team(a, closes[0]), team(h, closes[1])] }) as any;
  const ids = (gs: any[]) => gs.map((g) => g.eventTicker).join(",");

  const seven = "2026-12-02T00:00:00Z";
  const eight = "2026-12-02T01:00:00Z";
  // Same tip: 99¢ favorite before 56¢ favorite; earlier tip first regardless of price.
  assert.equal(
    ids(sortGames([game("B", seven, 44, 56), game("C", eight, 1, 99), game("A", seven, 99, 1)])),
    "A,B,C",
  );
  // Started games sort by closing price, not the live price.
  assert.equal(ids(sortGames([game("A", seven, 50, 50, "in", [90, 10]), game("B", seven, 70, 30)])), "A,B");

  // FrozenOrder: once live, a game's position doesn't change as prices swing.
  const fo = new FrozenOrder();
  assert.equal(ids(fo.sort([game("A", seven, 80, 20), game("B", seven, 60, 40)])), "A,B");
  // Both tip; A's favorite collapses to 30/70... still keyed on 80 -> still first.
  assert.equal(ids(fo.sort([game("A", seven, 5, 95, "in"), game("B", seven, 99, 1, "in")])), "A,B");
  assert.equal(ids(fo.sort([game("A", seven, 50, 50, "post"), game("B", seven, 99, 1, "post")])), "A,B");
  // Finished games drop to the bottom, keeping their relative order.
  assert.equal(
    ids(new FrozenOrder().sort([game("F", seven, 99, 1, "post"), game("L", eight, 60, 40, "in"), game("U", eight, 80, 20)])),
    "U,L,F",
  );
});

test("balance: sub-cent cash rounds down, never up; cash per exchange shard", () => {
  assert.equal(floorCents("100.0058"), 100); // nearest-cent rounding would show $100.01
  assert.equal(floorCents("100.0100"), 100.01);
  assert.equal(floorCents("0.29"), 0.29); // float noise (0.29 * 100 = 28.999…) doesn't lose a cent
  assert.equal(floorCents("1234.567891"), 1234.56);
  assert.equal(floorCents(""), null);
  const b = parseBalance({
    balance: 10000,
    balance_dollars: "100.0058",
    portfolio_value: 4999,
    portfolio_value_dollars: "49.9973",
    balance_breakdown: [
      { exchange_index: 0, balance: "0.0105" },
      { exchange_index: 3, balance: "99.9953" },
    ],
  });
  assert.deepEqual(b, { cash: 100, cashByShard: { "0": 0.01, "3": 99.99 }, positionsValue: 49.99, total: 150 });
  // Older shape: whole cents only.
  assert.deepEqual(parseBalance({ balance: 1234, portfolio_value: 500 }), { cash: 12.34, cashByShard: {}, positionsValue: 5, total: 17.34 });
});

test("MAX never needs more than the cash, using Kalshi's fill rounding", () => {
  // Kalshi: trade fee = ceil to $0.000001 of 0.07·C·P·(1−P); the balance change is then
  // aligned (rounded against you) to $0.0001 for direct members.
  const kalshiCost = (c: number, pc: number) => {
    const micro = Math.round(c * pc * 1e4); // C × P in $0.000001
    const fee = Math.ceil(0.07 * c * (pc / 100) * (1 - pc / 100) * 1e6 - 1e-6);
    return Math.ceil((micro + fee) / 100 - 1e-9) / 1e4;
  };
  let checked = 0;
  for (let cashC = 1; cashC <= 5000; cashC += 7)
    for (const pc of [1, 2, 7, 33, 50, 51, 77, 93, 98, 99]) {
      const cash = cashC / 100;
      const d = maxOrderDollars(cash, 0, pc);
      const c = contractsFor(d, pc);
      if (c < 0.01) continue;
      checked++;
      assert.ok(kalshiCost(c, pc) <= cash + 1e-9, `cash ${cash} at ${pc}¢: MAX ${d} costs ${kalshiCost(c, pc)}`);
    }
  assert.ok(checked > 3000);
});

test("MAX amount: lesser of cash (minus fee room) and order cap", () => {
  // Cap binds.
  assert.equal(maxOrderDollars(5000, 1000, 60), 1000);
  // Cash binds: amount + estimated fee must fit in cash.
  for (const [cash, price] of [[250, 60], [37.42, 12], [1000, 99], [10, 50], [0.5, 30]] as [number, number][]) {
    const d = maxOrderDollars(cash, 1000, price);
    assert.ok(d > 0 && d <= cash, `${cash}@${price} -> ${d}`);
    assert.ok(d + estimateFee(contractsFor(d, price), price) <= cash + 1e-9, `fee overflow ${cash}@${price}`);
    // ...and it's the largest such amount to the cent.
    const up = Math.round((d + 0.01) * 100) / 100;
    assert.ok(up + estimateFee(contractsFor(up, price), price) > cash, `not maximal ${cash}@${price} -> ${d}`);
  }
  assert.equal(maxOrderDollars(0, 1000, 50), 0);
});

test("fee optimizer: adds contracts up to the next fee step", () => {
  // The example: 10 contracts at 99¢ pay 1¢; so does anything up to 14.43.
  const r = feeOptimizedDollars(9.9, 99, 1000, null)!;
  assert.equal(r.contracts, 14.43);
  assert.equal(r.added, 4.43);
  assert.equal(estimateFee(r.contracts, 99), 0.01);
  assert.equal(estimateFee(14.44, 99), 0.02);

  const fee = (d: number, p: number) => Math.round(estimateFee(contractsFor(d, p), p) * 100);
  for (let p = 1; p <= 99; p += 7)
    for (const d of [0.37, 1, 4.2, 10, 25, 63.5, 100, 240.15, 999]) {
      const r = feeOptimizedDollars(d, p, 0, null);
      if (!r) continue;
      assert.ok(r.dollars >= d, `shrank ${d}@${p}`);
      assert.equal(fee(r.dollars, p), fee(d, p), `fee changed ${d}@${p} -> ${r.dollars}`);
      // One more cent of amount either buys nothing more or costs more fee.
      const up = Math.round((r.dollars + 0.01) * 100) / 100;
      assert.ok(contractsFor(up, p) === r.contracts || fee(up, p) > fee(d, p), `not maximal ${d}@${p} -> ${r.dollars}`);
    }

  // Capped by the order cap and by cash (amount + fee).
  const capped = feeOptimizedDollars(999.5, 99, 1000, null)!;
  assert.ok(capped.dollars <= 1000);
  const tight = feeOptimizedDollars(9.9, 99, 1000, 11)!;
  assert.ok(tight.limited && tight.dollars + estimateFee(tight.contracts, 99) <= 11);
  // Never lowers an amount that's already over the limit.
  assert.equal(feeOptimizedDollars(50, 50, 1000, 20)!.dollars, 50);
});

// ---------------------------------------------------------------- Tennis

test("tennis: milestones -> singles matches (exhibitions dropped)", () => {
  const ms = fx("tennis_milestones.json").milestones;
  const matches = parseMatches(ms);
  assert.equal(matches.length, 43);
  assert.ok(matches.every((m) => m.tour in { atp: 1, wta: 1, challenger: 1, itf: 1 }));
  assert.equal(matches.filter((m) => m.tour === "itf").length, 12);
  const m = matches.find((x) => x.eventTicker === "KXATPCHALLENGERMATCH-26DEC10HONCUI")!;
  assert.equal(m.series, "KXATPCHALLENGERMATCH");
  assert.equal(m.tournament, "ATP Challenger Nonthaburi");
  assert.equal(m.bestOf, 3);
  assert.equal(m.playerIds.length, 2);
  // Every fixture ITF match is on the women's series.
  assert.ok(matches.filter((x) => x.tour === "itf").every((x) => x.gender === "women" && x.series === "KXITFWMATCH"));
});

test("tennis: live scores follow milestone player order (swap, tiebreak, advantage)", () => {
  const ids: [string, string] = ["P1", "P2"];
  const raw = {
    milestone_id: "M",
    details: {
      status: "live",
      match_status: "2nd_set",
      competitor1_id: "P2", // Kalshi lists the milestone's second player first
      competitor2_id: "P1",
      competitor1_round_scores: [{ outcome: "won", score: 7, tiebreak_score: 7 }, { outcome: "ongoing", score: 3 }],
      competitor2_round_scores: [{ outcome: "lost", score: 6, tiebreak_score: 4 }, { outcome: "ongoing", score: 4 }],
      competitor1_current_round_score: 40,
      competitor2_current_round_score: 40,
      advantage: "P1",
      server: "P2",
      winner: "",
      competitor1_statistics: { aces: 5, double_faults: 1, first_serve_successful: 30, service_points_won: 35, service_points_lost: 15, points_won: 60, points_won_from_last_10: 6, breakpoints_won: 1, total_breakpoints: 3 },
      competitor2_statistics: { aces: 2, double_faults: 4, first_serve_successful: 20, service_points_won: 25, service_points_lost: 25, points_won: 50, points_won_from_last_10: 4, breakpoints_won: 0, total_breakpoints: 2 },
    },
  };
  const l = parseLive(raw, ids);
  assert.deepEqual(l.sets, [
    { games: [6, 7], tb: [4, 7] },
    { games: [4, 3] },
  ]);
  assert.deepEqual(l.game, ["A", "40"]);
  assert.equal(l.server, 1);
  assert.equal(l.winner, null);
  assert.equal(l.stats![0].aces, 2);
  assert.equal(l.stats![1].aces, 5);
  assert.equal(l.stats![1].firstServePct, 60); // 30 of 50 serve points
  assert.equal(l.stats![1].last10, 6);

  // Retired: no winner field, the last set winner is taken. No game points once closed.
  const ret = parseLive(
    { milestone_id: "M", details: { status: "closed", match_status: "retired", competitor1_id: "P1", competitor2_id: "P2", round_winners: ["P2", "P1"], competitor1_current_round_score: 15 } },
    ids,
  );
  assert.equal(ret.winner, 0);
  assert.equal(ret.game, null);
  assert.equal(ret.server, null);

  // Every real fixture entry parses.
  for (const x of fx("tennis_live.json").live_datas) {
    const p = parseLive(x, [x.details.competitor1_id, x.details.competitor2_id]);
    assert.ok(Array.isArray(p.sets));
    if (x.details.status === "closed" && x.details.winner) assert.notEqual(p.winner, null);
  }
});

const liveOf = (status: string, sets = 0, matchStatus = "") =>
  ({ milestoneId: "M", status, matchStatus, delayed: false, sets: Array.from({ length: sets }, () => ({ games: [1, 1] })), game: null, server: null, winner: null, stats: null }) as any;
const mkt = (result: string, status = "finalized") => ({ result, status }) as any;

test("tennis: match state from live data and markets", () => {
  assert.deepEqual(matchState(liveOf("live", 2, "2nd_set"), []), { state: "in", detail: "Set 2" });
  assert.deepEqual(matchState(liveOf("not_started"), [mkt("", "active"), mkt("", "active")]), { state: "pre", detail: "" });
  assert.equal(matchState(liveOf("closed", 2, "ended"), []).detail, "Final");
  assert.equal(matchState(liveOf("closed", 2, "retired"), []).detail, "Retired");
  assert.deepEqual(matchState(liveOf("interrupted", 1), []), { state: "interrupted", detail: "Interrupted" });
  assert.deepEqual(matchState(liveOf("postponed", 1), []), { state: "interrupted", detail: "Suspended" });
  assert.deepEqual(matchState(liveOf("suspended", 2), []), { state: "interrupted", detail: "Suspended" });
  assert.deepEqual(matchState(liveOf("delayed", 1), []), { state: "interrupted", detail: "Delayed" });
  // Play resumes: live again.
  assert.deepEqual(matchState(liveOf("live", 1, "1st_set"), []), { state: "in", detail: "Set 1" });
  assert.deepEqual(matchState(liveOf("postponed"), []), { state: "pre", detail: "Delayed" });
  assert.deepEqual(matchState(liveOf("cancelled"), []), { state: "post", detail: "Cancelled" });
  // Voided (walkover before it starts): Kalshi settles both sides as "scalar".
  assert.deepEqual(matchState(liveOf("not_started"), [mkt("scalar"), mkt("scalar")]), { state: "post", detail: "Void" });
  // No live data but settled.
  assert.deepEqual(matchState(null, [mkt("yes"), mkt("no")]), { state: "post", detail: "Final" });
});

test("tennis: day window is today in ET plus last night's unfinished matches", () => {
  const day = "20261210";
  const mid = etMidnightTs(day);
  const at = (ts: number) => ({ startTs: ts }) as any;
  const now = mid + 15 * 3600;
  assert.ok(inWindow(at(mid + 60), day, true, now));
  assert.ok(!inWindow(at(mid + 25 * 3600), day, false, now)); // tomorrow
  assert.ok(inWindow(at(mid - 2 * 3600), day, false, now)); // last night, still going
  assert.ok(!inWindow(at(mid - 2 * 3600), day, true, now)); // last night, finished
  assert.ok(!inWindow(at(mid - 30 * 3600), day, false, now)); // stale
});

test("tennis: rankings by name (ESPN ATP, WTA), accents and short names", () => {
  const atp = buildRankList(parseEspnRankings(fx("espn_tennis_rank_atp.json")));
  const wta = buildRankList(parseWtaPage(fx("wta_rank_page0.json")));
  assert.equal(Object.keys(atp.full).length, 150);
  assert.equal(Object.keys(wta.full).length, 100);
  assert.equal(lookupRank(atp, "Jannik Sinner"), 2);
  assert.equal(lookupRank(atp, "JANNIK SINNER"), 2);
  assert.equal(lookupRank(wta, "Elena Rybakina"), 1);
  assert.equal(lookupRank(wta, "E. Rybakina"), 1); // "last f" key
  assert.equal(normName("Fábio Zavalaga-Uculmana"), "fabio zavalaga uculmana");
  assert.equal(lookupRank(atp, "Nobody Atall"), null);
  // Women use WTA; men fall back to UTR's ATP rank, labelled as such.
  const doc = { updated: "x", sources: {}, atp, wta };
  assert.deepEqual(officialRank(doc, undefined, { name: "Elena Rybakina", gender: "women" }), { rank: 1, source: "WTA" });
  assert.deepEqual(officialRank(doc, { utr: 14.68, rank: 163, checked: 0 }, { name: "Jan Kumstat", gender: "men" }), {
    rank: 163,
    source: "ATP (via UTR)",
  });
});

test("tennis: UTR search hit picking", () => {
  const hits = fx("utr_search_kumstat.json").hits;
  const k = pickUtrHit(hits, { name: "Jan Kumstat", gender: "men" })!;
  assert.equal(k.utr, 14.68);
  assert.equal(k.rank, 163);
  assert.equal(pickUtrHit(hits, { name: "Jan Kumstat", gender: "women" }), null);
  assert.equal(pickUtrHit(hits, { name: "Someone Else", gender: "men" }), null);
  // Unrated / non-pro display ("0.xx") gives no rating.
  const amateur = [{ source: { displayName: "Ann Bee", gender: "Female", singlesUtr: 4.2, singlesUtrDisplay: "4.xx", thirdPartyRankings: [] } }];
  assert.deepEqual({ ...pickUtrHit(amateur, { name: "Ann Bee", gender: "women" })!, checked: 0 }, { utr: null, rank: null, checked: 0, v: UTR_MATCHER });

  // Real namesake cases: the rated pro wins over same-spelled non-pro profiles.
  const ns = fx("utr_search_namesakes.json");
  assert.equal(pickUtrHit(ns["Elmer Moller"], { name: "Elmer Moller", gender: "men" })!.utr, 14.51); // "Elmer Møller"
  const miy = pickUtrHit(ns["Kenta (2004) Miyoshi"], { name: "Kenta (2004) Miyoshi", gender: "men" })!; // UTR: "Miyoshi Kenta"
  assert.equal(miy.utr, 14.22);
  assert.equal(miy.rank, 459);

  // Punctuation: Kalshi "Maxime St-Hilaire". The full-name search finds nobody; the run-together
  // query finds UTR's "Maxime Sthilaire" (pro, ATP rank, no rating yet) and "Maxime St. Hillaire".
  const max = { name: "Maxime St-Hilaire", gender: "men" as const };
  assert.equal(pickUtrHit(ns["query: Maxime St-Hilaire"], max), null);
  const found = pickUtrHit(ns["query: Maxime StHilaire"], max)!;
  assert.ok(found && found.rank! > 0, "should pick the ranked pro profile");
  assert.deepEqual(betterUtr(null, found), found);
  // Both of UTR's profiles for this player are candidates, ranked pro first.
  assert.deepEqual(utrCandidates(ns["query: Maxime StHilaire"], max).slice(0, 2), [4666418, 4898522]);
  assert.deepEqual(betterUtr(found, null), found);

  // Kalshi lists Silvana Fajardo's gender as "unknown"; it must not become "men" (which would
  // filter out her female profiles). UTR has two exact-name profiles; both are page candidates.
  const sf = parsePlayer({ id: "x", name: "Silvana Fajardo", details: { first_name: "Silvana", last_name: "Fajardo", gender: "unknown" } });
  assert.equal(sf.gender, null);
  assert.equal(parsePlayer({ id: "y", name: "A B", details: { gender: "male" } }).gender, "men");
  assert.equal(parsePlayer({ id: "z", name: "C D", details: { gender: "women" } }).gender, "women");
  const sfw = { name: "Silvana Fajardo", gender: "women" as const };
  assert.ok(pickUtrHit(ns["Silvana Fajardo"], sfw));
  assert.deepEqual(utrCandidates(ns["Silvana Fajardo"], sfw).sort(), [5460029, 5673492]);
  assert.deepEqual(utrCandidates(ns["Silvana Fajardo"], { ...sfw, gender: "men" }), []);

  // Hidden rating: the public profile page shows the whole number ("8.xx").
  const page = readFileSync(new URL("./fixtures/utr_profile_hidden.html", import.meta.url), "utf8");
  assert.deepEqual(parseUtrProfile(page), { band: 8, utr: null });
  assert.deepEqual(parseUtrProfile('{"singlesUtrDisplay":"14.22"}'), { band: null, utr: 14.22 });
  assert.deepEqual(parseUtrProfile('{"singlesUtrDisplay":"0.xx"}'), { band: null, utr: null });
  assert.deepEqual(parseUtrProfile("<html>no data</html>"), { band: null, utr: null });
  assert.deepEqual(parseUtrProfile('{"singlesUtrDisplay":"2.xx"}'), { band: null, utr: null }); // too low for a pro event
  // A hidden-but-banded result beats a bare match.
  assert.equal(betterUtr({ utr: null, rank: null, checked: 0 }, { utr: null, rank: null, checked: 0, band: 8 })!.band, 8);
});

test("tennis: close-but-not-quite names, backed by country and a pro profile", () => {
  assert.equal(jaroWinkler("martha", "marhta").toFixed(3), "0.961"); // textbook value
  assert.equal(jaroWinkler("abc", "xyz"), 0);
  // Shortened words need two exact words alongside; close spellings need one.
  assert.equal(nameScore("Imran Daniel Abdul Hazli", "Imran Daniel Abd Hazli"), 1);
  assert.equal(nameScore("Aleksandr Vukic", "Alexandr Vukic"), 1);
  assert.equal(nameScore("Sergey Fomin", "Sergei Fomin"), 1);
  assert.equal(nameScore("Ana Sanchez", "Anabel Sanchez"), 0);
  assert.equal(nameScore("Max Purcell", "Maximilian Purcell"), 0);
  assert.equal(nameScore("Karolina Pliskova", "Kristyna Pliskova"), 0);
  assert.equal(nameScore("Silvana Fajardo", "Isabella Fajardo"), 0);

  // Countries: Kalshi flags are ISO alpha-3, UTR uses Olympic codes.
  assert.equal(kalshiCountry({ country: "MY", flag: "https://assets.kalshi.com/structured_targets/FLAG_MYS.webp" }), "MYS");
  assert.equal(kalshiCountry({ country: "NZL", flag: null }), "NZL");
  assert.equal(kalshiCountry({ country: "NZ", flag: null }), null);
  assert.equal(utrCountry({ nationality: "MAS" }), "MYS");
  assert.equal(utrCountry({ nationality: "GER" }), "DEU");
  assert.equal(utrCountry({ nationality: "BRA" }), "BRA");
  assert.ok(sameCountry("NEU", "RUS"));
  assert.ok(!sameCountry("MYS", null));

  // Real case: Kalshi "Imran Daniel Abdul Hazli" (Malaysia). The "Imran Hazli" search returns two
  // unrated Malaysian profiles and his rated pro profile "Imran Daniel Abd Hazli".
  const hits = fx("utr_search_namesakes.json")["query: Imran Hazli"];
  const imran = { name: "Imran Daniel Abdul Hazli", gender: "men" as const, country: "MY", flag: "https://assets.kalshi.com/structured_targets/FLAG_MYS.webp" };
  const got = pickUtrHit(hits, imran)!;
  assert.equal(got.uid, 2742362);
  assert.equal(got.utr, 12.74);
  assert.equal(got.rank, 1739);
  // The looser match needs the country: elsewhere, or unknown, it isn't taken.
  assert.notEqual(pickUtrHit(hits, { ...imran, flag: "https://assets.kalshi.com/structured_targets/FLAG_IDN.webp" })?.uid, 2742362);
  assert.notEqual(pickUtrHit(hits, { name: imran.name, gender: "men" })?.uid, 2742362);
  // Hidden-rating pages are read only from word-for-word matches.
  assert.deepEqual(utrCandidates(hits, imran), []);
});

test("tennis: name matching and UTR lookup scheduling", () => {
  assert.equal(normName("Elmer Møller"), "elmer moller");
  assert.equal(normName("Kenta (2004) Miyoshi"), "kenta miyoshi");
  assert.equal(nameScore("Kenta Miyoshi", "Miyoshi Kenta"), 3);
  assert.equal(nameScore("Elmer Moeller", "Elmer Møller"), 3);
  assert.equal(nameScore("Luciano Emanuel Ambrogi", "Luciano Ambrogi"), 2);
  assert.equal(nameScore("Fabio Zavalaga-Uculmana", "Fabio Zavalaga"), 2);
  assert.equal(nameScore("Luciano Darderi", "Luciano Ambrogi"), 0);
  assert.equal(nameScore("Ambrogi", "Luciano Ambrogi"), 0); // one word isn't enough
  assert.equal(nameScore("Maxime St-Hilaire", "Maxime St. Hillaire"), 3); // punctuation + doubled letter
  assert.equal(nameScore("Maxime St-Hilaire", "Maxime Sthilaire"), 3); // run together
  assert.equal(nameScore("Maxime Saint-Hilaire", "Maxime St Hilaire"), 3);
  assert.equal(nameScore("Thiago Seyboth Wild", "Thiago Seyboth-Wild"), 3);
  assert.equal(nameScore("Mary O'Brien", "Mary OBrien"), 3);
  assert.equal(nameScore("Beatriz Nahmias Melo Rodrigues", "Beatriz Nahmias Melo Rodr Bia Nahmias"), 2); // truncated + nickname
  assert.equal(nameScore("Ana Rodrigues", "Ana Rodr"), 0); // truncation needs 3+ words
  assert.deepEqual(utrQueries("Maxime St-Hilaire"), ["Maxime St-Hilaire", "Maxime StHilaire"]);
  assert.deepEqual(utrQueries("Mary St. O'Brien"), ["Mary St. O'Brien", "Mary O'Brien", "Mary StOBrien"]);
  assert.deepEqual(utrQueries("Luciano Emanuel Ambrogi"), ["Luciano Emanuel Ambrogi", "Luciano Ambrogi"]);
  assert.deepEqual(utrQueries("Kenta (2004) Miyoshi"), ["Kenta Miyoshi"]);
  // Accents and ø don't break official-rank lookups either.
  assert.equal(lookupRank(buildRankList([{ rank: 187, name: "Elmer Møller" }]), "Elmer Moller"), 187);

  const now = 1_800_000_000_000;
  const day = 86400_000;
  assert.ok(utrDue(undefined, now));
  assert.ok(!utrDue({ utr: 14.2, rank: 300, checked: now - 3 * day, v: UTR_MATCHER }, now));
  assert.ok(utrDue({ utr: 14.2, rank: 300, checked: now - 8 * day, v: UTR_MATCHER }, now)); // weekly refresh
  assert.ok(!utrDue({ utr: null, rank: null, checked: now - day, v: UTR_MATCHER }, now));
  assert.ok(utrDue({ utr: null, rank: null, checked: now - 3 * day, v: UTR_MATCHER }, now)); // misses retried after 2 days
  assert.ok(utrDue({ utr: null, rank: null, checked: now - 60_000 }, now)); // missed by the old matcher
});

test("tennis: Elo pairs settled halves across pages and rates winners up", () => {
  const h = (ev: string, id: string, yes: boolean, ts = 100) => ({ ev, id, yes, ts, tier: 0 as const });
  const first = pairHalves([h("E1", "A", true), h("E1", "B", false), h("E2", "C", false)], {});
  assert.deepEqual(first.matches, [[100, "A", "B", 0]]);
  assert.deepEqual(Object.keys(first.pending), ["E2"]);
  const second = pairHalves([h("E2", "D", true, 120)], first.pending);
  assert.deepEqual(second.matches, [[120, "D", "C", 0]]);
  assert.deepEqual(second.pending, {});
  // Both "no" (void-like) pairs are dropped.
  assert.deepEqual(pairHalves([h("E3", "A", false), h("E3", "B", false)], {}).matches, []);

  // Catch-up window: stop before a recent lone half, and never split a match across the cut.
  const hb = 10_000;
  assert.equal(windowCut([h("A", "x", true, 5000), h("A", "y", false, 5001)], hb), hb);
  assert.equal(windowCut([h("L", "x", true, 9000)], hb), 8999);
  assert.equal(windowCut([h("L", "x", true, 9000), h("S", "a", true, 8990), h("S", "b", false, 9005)], hb), 8989);
  assert.equal(windowCut([h("Old", "x", true, 100)], hb), hb); // stale lone half (voided opponent) doesn't block

  const y = 2026;
  const t = Date.UTC(y, 5, 1) / 1000;
  const flat = { 0: 1500, 1: 1500, 2: 1500 } as const;
  const doc = { players: ["A", "B", "C"], recs: [] as [number, number, number, 0 | 1 | 2][] };
  for (let i = 0; i < 6; i++) doc.recs.push([t + i, 0, 1, 0]); // A beats B 6 times
  doc.recs.push([t + 10, 2, 0, 0]); // C upsets A
  const e = computeElo(doc, y, flat);
  assert.ok(e.players.A[0] > 1500 && e.players.B[0] < 1500);
  assert.equal(e.players.A[1], 7);
  assert.deepEqual([e.players.A[2], e.players.A[3]], [6, 1]);
  assert.equal(e.rank.A, 1); // C has 1 match: unranked
  assert.equal(e.rank.C, undefined);
  assert.equal(e.matches, 7);

  // Tier seeding: a player starts at the level of their first match.
  assert.deepEqual([tierOf("KXATPMATCH-26DEC10AB"), tierOf("KXWTACHALLENGERMATCH-26DEC10AB"), tierOf("KXITFWMATCH-26DEC10AB")], [0, 1, 2]);
  const seeded = computeElo({ players: ["T", "I", "J"], recs: [[t, 0, 1, 0], [t + 1, 2, 1, 2]] }, y);
  assert.ok(seeded.players.T[0] > SEED_ELO[0] && seeded.players.J[0] > SEED_ELO[2]);
  assert.ok(seeded.players.T[0] - seeded.players.J[0] > 400); // tour starter stays well above an ITF starter
});

test("tennis order: live by set then favorite price, interrupted next, upcoming by favorite price, finished last", () => {
  const side = (ask: number | null, close: number | null = null) =>
    ({ name: "", abbr: "", market: ask === null ? null : { ticker: "", yesAsk: ask, yesBid: null, last: null, status: "active", result: null }, open: null, close }) as any;
  const m = (ev: string, state: string, sets: number, tip: string, a: any, b: any) =>
    ({ eventTicker: ev, state, tip, started: state === "pre" ? null : tip, live: sets ? { sets: Array(sets).fill({ games: [0, 0] }) } : null, teams: [a, b] }) as any;
  const T = (h: number) => `2026-12-10T${String(h).padStart(2, "0")}:00:00Z`;
  const list = [
    m("PRE-55", "pre", 0, T(12), side(55), side(47)),
    m("PRE-80-LATE", "pre", 0, T(15), side(22), side(80)),
    m("PRE-80-EARLY", "pre", 0, T(14), side(80), side(22)),
    m("SET1-95", "in", 1, T(9), side(95), side(6)),
    m("SET2-60", "in", 2, T(9), side(60), side(42)),
    m("SET2-85", "in", 2, T(10), side(15), side(85)),
    m("SET3-51", "in", 3, T(8), side(51), side(50)),
    m("INT-90", "interrupted", 1, T(8), side(90), side(11)),
    m("DONE", "post", 2, T(7), side(null, 99), side(null, 2)),
  ];
  assert.deepEqual(
    sortTennis(list).map((x) => x.eventTicker),
    ["SET3-51", "SET2-85", "SET2-60", "SET1-95", "INT-90", "PRE-80-EARLY", "PRE-80-LATE", "PRE-55", "DONE"],
  );
  // Watchlist view: upcoming by start time instead; the rest unchanged.
  assert.deepEqual(
    sortTennis(list, true).map((x) => x.eventTicker),
    ["SET3-51", "SET2-85", "SET2-60", "SET1-95", "INT-90", "PRE-55", "PRE-80-EARLY", "PRE-80-LATE", "DONE"],
  );
  assert.equal(favoriteIdx(list[0]), 0);
  assert.equal(favoriteIdx(list[1]), 1);
  assert.equal(favoriteIdx(m("X", "pre", 0, T(1), side(50), side(50))), null);
  assert.equal(favoriteIdx(m("X", "pre", 0, T(1), side(null), side(30))), 1);
});

test("tennis round labels: Round of N -> RN, QF, SF; others as sent", () => {
  assert.deepEqual(
    ["Round of 16", "Round Of 16", "Round of 32", "Round Of 64", "round of 128", "Quarterfinal", "Quarterfinals", "Semifinal", "Final", "Qualification Round 1", "Qualification Final", "Round", ""].map(roundLabel),
    ["R16", "R16", "R32", "R64", "R128", "QF", "QF", "SF", "Final", "Qualification Round 1", "Qualification Final", "Round", ""],
  );
});

test("tennis order only changes when the view changes; new matches join at the bottom; favorite on the bottom row", () => {
  const side = (ask: number) => ({ name: "", abbr: "", market: { ticker: "", yesAsk: ask, yesBid: null, last: null, status: "active", result: null }, open: null, close: null }) as any;
  const m = (ev: string, a: number, b: number) => ({ eventTicker: ev, state: "pre", tip: "2026-12-10T12:00:00Z", started: null, live: null, teams: [side(a), side(b)] }) as any;
  const s = new TennisSnapshot();
  const ids = (xs: any[]) => xs.map((x) => x.eventTicker);
  assert.deepEqual(ids(s.arrange([], "null|null")), []); // board not loaded yet
  assert.deepEqual(ids(s.arrange([m("A", 60, 41), m("B", 20, 81)], "null|null")), ["B", "A"]);
  assert.equal(s.flipped("A"), true); // favorite listed first: show it on the bottom
  assert.equal(s.flipped("B"), false);
  // Prices move and a match is added: nothing moves, the new one goes last.
  assert.deepEqual(ids(s.arrange([m("A", 90, 11), m("B", 20, 81), m("C", 95, 6)], "null|null")), ["B", "A", "C"]);
  assert.equal(s.flipped("A"), true);
  // A match drops off: the rest keep their places.
  assert.deepEqual(ids(s.arrange([m("A", 90, 11), m("C", 95, 6)], "null|null")), ["A", "C"]);
  // A new view re-sorts everything and re-picks favorites.
  assert.deepEqual(ids(s.arrange([m("A", 10, 91), m("B", 20, 81), m("C", 95, 6)], "pre|null")), ["C", "A", "B"]);
  assert.equal(s.flipped("A"), false);
  assert.equal(s.flipped("C"), true);
});

test("tennis: flipping a match swaps players, score, server, winner and stats together", () => {
  const st = (n: number) => ({ aces: n }) as any;
  const match = {
    teams: [{ name: "Fav" }, { name: "Dog" }],
    live: { sets: [{ games: [6, 7], tb: [5, 7] }, { games: [3, 1] }], game: ["40", "15"], server: 0, winner: null, stats: [st(5), st(1)] },
  } as any;
  const f = flipMatch(match);
  assert.deepEqual(f.teams.map((t: any) => t.name), ["Dog", "Fav"]);
  assert.deepEqual(f.live!.sets, [{ games: [7, 6], tb: [7, 5] }, { games: [1, 3] }]);
  assert.deepEqual(f.live!.game, ["15", "40"]);
  assert.equal(f.live!.server, 1);
  assert.equal(f.live!.winner, null);
  assert.deepEqual(f.live!.stats!.map((x) => x.aces), [1, 5]);
  assert.equal(flipMatch({ teams: [1, 2], live: null } as any).live, null);
});

test("tennis starts: first sighting in play, estimated back by games played, earliest wins", async () => {
  const live = (status: string, sets: [number, number][]) => ({ milestoneId: "M", status, matchStatus: "", delayed: false, sets: sets.map((g) => ({ games: g })), game: null, server: null, winner: null, stats: null }) as any;
  const now = 1_800_000_000;
  const sched = now - 3600;
  assert.equal(estimateStart(live("live", []), now, sched), now);
  assert.equal(estimateStart(live("live", [[6, 4], [2, 1]]), now, sched), now - 13 * GAME_SEC);
  // First seen interrupted (e.g. suspended overnight): fall back to the scheduled start.
  assert.equal(estimateStart(live("interrupted", [[6, 2]]), now, now - 14 * 3600), now - 14 * 3600);

  const store = new Map<string, string>();
  const env: any = { KV: { get: async (k: string, t?: string) => (store.has(k) ? (t === "json" ? JSON.parse(store.get(k)!) : store.get(k)) : null), put: async (k: string, v: string) => void store.set(k, v) } };
  const sm = new Map([["A", sched], ["B", sched]]);
  const d1 = await noteStarts(env, new Map([["A", live("live", [[1, 0]])], ["B", live("not_started", [])]]), sm, now);
  assert.deepEqual(d1, { A: now - GAME_SEC }); // B hasn't started
  const d2 = await noteStarts(env, new Map([["A", live("live", [[5, 5]])]]), sm, now + 3000);
  assert.equal(d2.A, now - GAME_SEC); // never moved later
});

test("watchlist: games drop off when they show Won / Lost; undecided and future games stay", async () => {
  // Same rule as the cards' Won / Lost buttons: a yes/no result on every market.
  assert.equal(eventDecided([{ status: "determined", result: "yes" }, { status: "determined", result: "no" }]), true);
  assert.equal(eventDecided([{ status: "closed", result: "" }, { status: "closed", result: "" }]), false); // over, no result yet
  assert.equal(eventDecided([{ status: "active", result: "yes" }, { status: "active", result: "" }]), false);
  assert.equal(eventDecided([{ status: "finalized", result: "void" }, { status: "finalized", result: "void" }]), true); // voided
  assert.equal(eventDecided([]), false);

  const side = (result?: string) => ({ market: { result } });
  const boardGames = [
    { eventTicker: "A", teams: [side("yes"), side("no")] }, // Won / Lost: removed
    { eventTicker: "B", teams: [side(""), side("")] }, // in play
    { eventTicker: "C", teams: [side("yes"), side("no")] }, // decided but not watched
    { eventTicker: "D", teams: [side("yes"), { market: null }] }, // a side has no market
  ];
  assert.deepEqual(decidedOnBoard(["A", "B", "D"], boardGames), ["A"]);

  const store = new Map<string, string>();
  const env: any = { KV: { get: async (k: string) => (store.has(k) ? JSON.parse(store.get(k)!) : null), put: async (k: string, v: string) => void store.set(k, v) } };
  const now = Date.parse("2026-12-15T18:00:00Z");
  const markets: Record<string, { status: string; result: string }[]> = {
    "KXNCAAMBGAME-26DEC14DUKEUNC": [{ status: "finalized", result: "yes" }, { status: "finalized", result: "no" }], // removed
    "KXITFMATCH-26DEC15AAABBB": [{ status: "determined", result: "no" }, { status: "determined", result: "yes" }], // removed
    "KXATPMATCH-26DEC15CCCDDD": [{ status: "active", result: "" }, { status: "active", result: "" }], // in play: kept
  };
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const ev = new URL(url).searchParams.get("event_ticker")!;
    asked.push(ev);
    return new Response(JSON.stringify({ markets: markets[ev] ?? [] }), { status: 200 });
  }) as any;
  try {
    for (const t of [...Object.keys(markets), "KXNCAAMBGAME-26DEC20FUTURE", "KXNCAAMBGAME-26DEC01OLDGAME"]) store.set("watchlist:v1", JSON.stringify([...(JSON.parse(store.get("watchlist:v1") ?? "[]")), t]));
    const removed = await pruneDecided(env, now);
    assert.deepEqual(removed, ["KXNCAAMBGAME-26DEC14DUKEUNC", "KXITFMATCH-26DEC15AAABBB"]);
    assert.deepEqual(JSON.parse(store.get("watchlist:v1")!), ["KXATPMATCH-26DEC15CCCDDD", "KXNCAAMBGAME-26DEC20FUTURE"]);
    assert.ok(!asked.includes("KXNCAAMBGAME-26DEC20FUTURE")); // not checked: can't have settled
  } finally {
    globalThis.fetch = realFetch;
  }
  // Toggling still works through the same path.
  assert.ok((await setWatched(env, "KXATPMATCH-26DEC15CCCDDD", false)).every((t) => t !== "KXATPMATCH-26DEC15CCCDDD"));
});

// ---- Live feed ------------------------------------------------------------------

test("feed: Kalshi ticker message -> price in cents; subscribe messages validated", () => {
  assert.equal(dollarsToCents("0.4500"), 45);
  assert.equal(dollarsToCents("0.0150"), 1.5);
  assert.equal(dollarsToCents("0.0000"), 0);
  assert.equal(dollarsToCents(undefined), null);
  const p = priceFromKalshi({ market_ticker: "KXNCAAMBGAME-26DEC14DUKEUNC-DUKE", price_dollars: "0.4800", yes_bid_dollars: "0.4500", yes_ask_dollars: "0.5300", ts: 1669149841, ts_ms: 1669149841000 });
  assert.deepEqual(p, { t: "px", k: "KXNCAAMBGAME-26DEC14DUKEUNC-DUKE", b: 45, a: 53, l: 48, ts: 1669149841000 });
  assert.equal(priceFromKalshi({}), null);

  const ok = (k: string) => k.startsWith("KX");
  assert.deepEqual(parseSubscribe('{"t":"sub","tickers":["KXB-1","KXA-1","KXA-1","OTHER-1","bad ticker",7]}', ok), ["KXA-1", "KXB-1"]);
  assert.deepEqual(parseSubscribe('{"t":"sub","tickers":[]}', ok), []);
  assert.equal(parseSubscribe('{"t":"nope"}', ok), null);
  assert.equal(parseSubscribe("not json", ok), null);
  const many = JSON.stringify({ t: "sub", tickers: Array.from({ length: 300 }, (_, i) => `KXT-${i}`) });
  assert.equal(parseSubscribe(many, ok)!.length, FEED_MAX_TICKERS);
});

/** A FeedHub with fake sockets and a fake clock. */
function hubRig() {
  let now = 1_000_000;
  let timers: { at: number; fn: () => void; id: number }[] = [];
  let tid = 0;
  const kalshi: { sent: any[]; closed: boolean; answer: boolean; sock: KalshiSocket }[] = [];
  let pending: { resolve: (s: KalshiSocket) => void; reject: (e: any) => void }[] = [];
  const hub = new FeedHub({
    connect: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
    now: () => now,
    setTimer: (fn, ms) => (timers.push({ at: now + ms, fn, id: ++tid }), tid),
    clearTimer: (t) => (timers = timers.filter((x) => x.id !== t)),
    allowed: (k) => k.startsWith("KX"),
  });
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const rig = {
    hub,
    kalshi,
    /** Let the pending connect succeed with a fresh fake socket. */
    async accept() {
      const k = { sent: [] as any[], closed: false, answer: false, sock: null as any };
      k.sock = {
        send: (d: string) => {
          const m = JSON.parse(d);
          k.sent.push(m);
          // A healthy Kalshi answers health checks.
          if (k.answer && m.cmd === "list_subscriptions") queueMicrotask(() => hub.kalshiMessage(JSON.stringify({ id: m.id, type: "ok" }), k.sock));
        },
        close: () => void (k.closed = true),
      };
      kalshi.push(k);
      pending.shift()!.resolve(k.sock);
      await flush();
      return k;
    },
    async refuse(msg: string) {
      pending.shift()!.reject(new Error(msg));
      await flush();
    },
    pendingConnects: () => pending.length,
    client() {
      const got: any[] = [];
      const id = hub.addClient({ send: (d) => got.push(JSON.parse(d)), close: () => {} });
      return { id, got, sub: (tickers: string[]) => hub.clientMessage(id, JSON.stringify({ t: "sub", tickers })) };
    },
    /** Advance the clock, firing due timers in order. */
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter((t) => t !== due);
        now = due.at;
        due.fn();
        await flush();
      }
      now = end;
    },
  };
  return rig;
}
const tick = (k: string, bid: string, ts: number) => JSON.stringify({ type: "ticker", sid: 3, msg: { market_ticker: k, yes_bid_dollars: bid, yes_ask_dollars: "0.6000", price_dollars: "0.5500", ts_ms: ts } });

test("feed hub: one Kalshi subscription for every device's markets, never empty", async () => {
  const r = hubRig();
  const a = r.client();
  assert.deepEqual(a.got[0], { t: "status", kalshi: "connecting" });
  a.sub(["KXA-1", "KXB-1"]);
  const k = await r.accept();
  assert.deepEqual(a.got.at(-1), { t: "status", kalshi: "live" });
  // Fills and positions for the account, then prices for the wanted markets.
  assert.deepEqual(k.sent.map((m) => [m.cmd, m.params?.channels?.[0], m.params?.market_tickers]), [
    ["subscribe", "fill", undefined],
    ["subscribe", "market_positions", undefined],
    ["subscribe", "ticker", ["KXA-1", "KXB-1"]],
  ]);
  const subId = k.sent[2].id;

  // Changes while the subscribe is in flight wait for its answer.
  const b = r.client();
  b.sub(["KXB-1", "KXC-1"]);
  assert.equal(k.sent.length, 3);
  r.hub.kalshiMessage(JSON.stringify({ id: subId, type: "subscribed", msg: { channel: "ticker", sid: 3 } }));
  assert.deepEqual(k.sent.at(-1), { id: k.sent.at(-1).id, cmd: "update_subscription", params: { sids: [3], market_tickers: ["KXC-1"], action: "add_markets" } });

  // Prices go only to devices that asked, newest first wins.
  r.hub.kalshiMessage(tick("KXA-1", "0.5000", 10));
  r.hub.kalshiMessage(tick("KXA-1", "0.4000", 5)); // older: dropped
  r.hub.kalshiMessage(tick("KXZ-1", "0.4000", 11)); // not subscribed: dropped
  assert.deepEqual(a.got.filter((m) => m.t === "px").map((m) => [m.k, m.b]), [["KXA-1", 50]]);
  assert.equal(b.got.filter((m) => m.t === "px").length, 0);

  // A device that (re)subscribes gets the latest cached prices at once.
  const c = r.client();
  c.sub(["KXA-1"]);
  assert.deepEqual(c.got.filter((m) => m.t === "px").map((m) => m.b), [50]);
  r.hub.removeClient(c.id);

  // Dropping a market: removed after any adds.
  a.sub(["KXB-1"]);
  assert.deepEqual(k.sent.at(-1).params, { sids: [3], market_tickers: ["KXA-1"], action: "delete_markets" });

  // Fills and position changes reach every device (untraded markets ignored).
  r.hub.kalshiMessage(JSON.stringify({ type: "fill", sid: 1, msg: { market_ticker: "KXB-1" } }));
  r.hub.kalshiMessage(JSON.stringify({ type: "market_positions", sid: 2, msg: { market_ticker: "OTHER-1" } }));
  assert.deepEqual(a.got.at(-1), { t: "pf", k: "KXB-1" });
  assert.deepEqual(b.got.at(-1), { t: "pf", k: "KXB-1" });

  // Nobody wants prices: unsubscribe (an empty filter would mean every market).
  a.sub([]);
  b.sub([]);
  assert.deepEqual(k.sent.at(-1), { id: k.sent.at(-1).id, cmd: "unsubscribe", params: { sids: [3] } });
  const n = k.sent.length;
  a.sub(["KXD-1"]);
  assert.equal(k.sent.length, n + 1);
  assert.deepEqual(k.sent.at(-1).params, { channels: ["ticker"], market_tickers: ["KXD-1"] });
});

test("feed hub: reconnects with backoff, health check, closes 60s after the last device", async () => {
  const r = hubRig();
  const a = r.client();
  a.sub(["KXA-1"]);
  await r.refuse("Kalshi refused the connection (401)");
  assert.equal(r.hub.kalshiState, "down");
  assert.match(a.got.at(-1).error, /401/);
  await r.advance(999);
  assert.equal(r.pendingConnects(), 0);
  await r.advance(1);
  assert.equal(r.pendingConnects(), 1); // retried after 1s
  const k1 = await r.accept();
  assert.equal(r.hub.kalshiState, "live");
  r.hub.kalshiMessage(JSON.stringify({ id: k1.sent[2].id, type: "subscribed", msg: { channel: "ticker", sid: 9 } }), k1.sock);
  r.hub.kalshiMessage(tick("KXA-1", "0.5000", 10), k1.sock);

  // Quiet for 30s: ask Kalshi something; no answer in 10s means the connection is dead.
  await r.advance(HEALTH_EVERY_MS);
  assert.equal(k1.sent.at(-1).cmd, "list_subscriptions");
  await r.advance(HEALTH_TIMEOUT_MS);
  assert.ok(k1.closed);
  assert.equal(r.hub.kalshiState, "down");
  assert.equal(a.got.at(-1).error, "no answer from Kalshi");
  // Its late close event doesn't disturb the replacement.
  await r.advance(1000);
  const k2 = await r.accept();
  r.hub.kalshiClosed("closed (4000)", k1.sock);
  assert.equal(r.hub.kalshiState, "live");
  assert.deepEqual(k2.sent[2].params, { channels: ["ticker"], market_tickers: ["KXA-1"] });
  // An answered health check keeps it open.
  await r.advance(HEALTH_EVERY_MS);
  r.hub.kalshiMessage(JSON.stringify({ id: k2.sent.at(-1).id, type: "ok" }), k2.sock);
  await r.advance(HEALTH_TIMEOUT_MS);
  assert.ok(!k2.closed);

  // Last device leaves: the Kalshi socket stays for a minute in case it comes back, then closes.
  k2.answer = true;
  r.hub.removeClient(a.id);
  await r.advance(IDLE_CLOSE_MS - 1);
  assert.ok(!k2.closed);
  const b = r.client();
  await r.advance(IDLE_CLOSE_MS);
  assert.ok(!k2.closed);
  r.hub.removeClient(b.id);
  await r.advance(IDLE_CLOSE_MS);
  assert.ok(k2.closed);
  assert.equal(r.hub.kalshiState, "idle");
});

test("feed app: followed games and their markets; streamed prices overlay the board's", () => {
  const q = (ticker: string, yesAsk: number) => ({ ticker, yesAsk, yesBid: yesAsk - 2, last: yesAsk - 1, status: "active", result: "" });
  const g = (ev: string, state: string) => ({ eventTicker: ev, state, teams: [{ market: q(`${ev}-A`, 40) }, { market: q(`${ev}-B`, 62) }] as [any, any] });
  const games = [g("E1", "in"), g("E2", "pre"), g("E3", "in"), g("E4", "post"), g("E5", "pre"), g("E6", "interrupted")];
  const followed = followedEvents(games, new Set(["E1", "E2", "E4", "E6"]), new Set(["E3", "E4", "E5", "E6"]));
  // E1 live+watched; E2 watched but not live; E3 live position; E4 finished; E5 upcoming position;
  // E6 interrupted: not streamed, even watched and with a position.
  assert.deepEqual([...followed].sort(), ["E1", "E3", "E5"]);
  assert.deepEqual(feedTickers(games, followed), ["E1-A", "E1-B", "E3-A", "E3-B", "E5-A", "E5-B"]);

  const px = { "E1-A": { t: "px" as const, k: "E1-A", b: 44, a: 45, l: null, ts: 1 } };
  const shown = liveSides(games[0], px);
  assert.deepEqual(shown.teams[0].market, { ticker: "E1-A", yesAsk: 45, yesBid: 44, last: 39, status: "active", result: "" });
  assert.equal(shown.teams[1].market, games[0].teams[1].market);
  assert.equal(liveSides(games[1], px), games[1]); // nothing streamed: same object
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e: any) {
    failed++;
    console.log(`FAIL ${name}\n     ${e?.message ?? e}`);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
