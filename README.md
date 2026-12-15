# CBB Terminal

A phone-first terminal for trading Kalshi men's college basketball game-winner markets and tennis match-winner markets. It runs as one Cloudflare Worker, which serves both the API and the app. A **Basketball | Tennis** switch at the top changes boards. The portfolio, trade sheet, $ cap, watchlist and Access lock are shared, and the app remembers the last board you used.

**What it shows for each of today's games (US Eastern date):**

- Tip-off time, or a LIVE badge with the clock and half
- YES ask for each team (tap it to trade), plus opening price, closing price and a price chart
- KenPom, Barttorvik and ESPN BPI ranks, and a composite rank (simple average of whichever ranks are available, then ranked)
- Record, best win (beaten opponent with the best composite rank) and worst loss (opponent lost to with the worst composite rank; a loss to a non-D1 team counts as the worst)
- Live: score, clock, rebounds, fouls (total and this half), FG%, 3PT, bonus / double-bonus indicator, score over the last 4:00 of game time, and a full box score
- Portfolio: total value, positions value and free cash. Any game with a resting order shows it with a Cancel button.

**What it shows for each of today's tennis matches** (starting today in US Eastern time, plus any match from last night that's still going):

- Singles match-winner markets from Kalshi's ATP, WTA, ATP Challenger, WTA 125 and ITF (men's and women's) series
- Start time, LIVE · Set N, or Suspended / Interrupted / Delayed / Final / Retired / Void
- Flag, name, official ATP or WTA rank, UTR rating (pros only), Elo and season record
- YES ask for each player (tap to trade), opening and closing prices, price chart
- Live: set scores with tiebreak points, current game score, server, and when Kalshi has them aces, double faults, first-serve %, break points, points won and the last 10 points. A *Delayed data* tag shows when Kalshi marks the feed delayed.
- Filters: Live / Upcoming / Watchlist / Active, plus a second row ATP / WTA / Challenger / ITF. The rows combine; tap a selected chip to clear it.

**Watchlist:** tap ☆ on any game or match. The list is shared across devices. A game leaves it on its own as soon as its card shows Won / Lost (Kalshi has a result for every market in the event). The boards remove it when they load, and a 5-minute check catches the rest, such as when the app is closed. A voided game leaves once Kalshi finalizes it, and anything older than 3 days is dropped as well.

**Trading:** buy YES with limit orders only, sized in dollars. Contracts are floored to Kalshi's 0.01 granularity. You can choose *Good until cancelled* or *Fill now or cancel*. Each order needs a second tap to confirm and is capped at `MAX_ORDER_DOLLARS`. MAX (and Optimize Fees) use only the cash on the market's exchange shard, because API orders can't draw on other shards the way Kalshi's own app does. Cash on other shards isn't used; move it at kalshi.com → Account → Exchange indexes.

## Setup

You need Node 20+, a Cloudflare account and a Kalshi account.

```bash
npm install
npx wrangler login
```

### 1. Kalshi API keys (start with demo)

Create a key at [demo.kalshi.co](https://demo.kalshi.co) → Account & security → API Keys. Demo has the same college basketball markets with play money. Then:

```bash
npx wrangler secret put KALSHI_KEY_ID
```

```bash
npx wrangler secret put KALSHI_PRIVATE_KEY < path/to/your-kalshi-key.pem
```

Both RSA keys (PKCS#1 or PKCS#8 PEM) and Ed25519 keys work.

### 2. Deploy

```bash
npm run deploy
```

Wrangler creates the KV namespace on first deploy. If yours doesn't, run `npx wrangler kv namespace create KV` and add the `id` to `kv_namespaces` in `wrangler.jsonc`.

The app is now at `https://kalshi-cbb-terminal.<your-subdomain>.workers.dev`. It shows market data, but **trading stays disabled until Cloudflare Access is set up.**

### 3. Lock it down with Cloudflare Access (required for trading)

1. Cloudflare dashboard → **Workers & Pages** → `kalshi-cbb-terminal` → **Settings** → **Domains & Routes**. On the `workers.dev` row, turn on **Cloudflare Access**. If you haven't used Zero Trust before, pick a team name; the free plan is fine.
2. Edit the Access application's policy so only your email can sign in.
3. Copy the application's **Audience (AUD) tag** and your **team domain** (`<team>.cloudflareaccess.com`) into `wrangler.jsonc`:
   ```jsonc
   "ACCESS_TEAM_DOMAIN": "yourteam.cloudflareaccess.com",
   "ACCESS_AUD": "the-long-aud-tag"
   ```
4. Run `npm run deploy` again.

The Worker checks the Access token itself on every `/api` call, so trading stays locked even if Access is later turned off by mistake.

If the home-screen icon doesn't show after Access is on, add a second Access application with a *Bypass* policy for the paths `/manifest.webmanifest`, `/icon-*.png` and `/icon.svg`.

### 4. Add to your home screen

Open the URL in Safari → Share → **Add to Home Screen**. It opens full-screen like a native app.

### 5. KenPom

KenPom blocks automated requests, so the app can't fetch it daily the way it does Torvik and BPI. Instead:

1. Open kenpom.com on your phone and select the ratings table from "1" down to the last team.
2. Copy it, then in the app go to Settings (sliders icon) → **Import KenPom** and paste.

Until you import it, the composite uses Torvik and BPI only.

### 6. Going live

Create a production key at kalshi.com, set it with the two `wrangler secret put` commands above, change `"KALSHI_ENV": "prod"` in `wrangler.jsonc`, and redeploy. The badge in the header switches from DEMO to LIVE.

Market prices always come from production. `KALSHI_ENV` only decides where orders and the portfolio go.

## Plan / costs

The **Workers Paid plan ($5/month) is recommended.** The free plan allows 10 ms of CPU per request, and parsing ESPN's full-day scoreboard (~1 MB) and the season results backfill can go over that. Expect occasional errors on the free plan.

## Live feed and refresh rates

Games you follow closely get faster data: **live games on your watchlist, and live or upcoming games you hold a position in** (basketball and tennis). Interrupted tennis matches aren't followed until play resumes. An open trade ticket's market is included too, except for an interrupted match.

- **Prices stream.** The app opens a WebSocket to `/api/feed`. A Durable Object (`Feed`, in `worker/feed.ts`) keeps one signed WebSocket to Kalshi for all your devices. It subscribes to `ticker` for the followed markets only, plus your account's `fill` and `market_positions`. Kalshi pushes a market's prices at most once a second when they change, and those prices replace the polled ones on the cards and in the trade ticket. A blue ● marks a streaming card.
- **Fills update the portfolio at once.** A fill or position change triggers a portfolio reload that skips the server's short cache, then a second reload a couple of seconds later in case Kalshi's REST view trails.
- **Scores refresh every 3 s** for followed live games (ESPN for basketball, Kalshi live data for tennis), with a 2.5 s server cache, instead of 8 s / 5 s.
- Everything else polls as before: board every 5 s, basketball live stats every 8 s, portfolio every 10 s.

**When the feed runs.** It needs trading enabled (keys and Access) and `KALSHI_ENV` set to `prod`. It connects only while the app is open, visible and following something, and drops 15 s after the last followed game ends. The Durable Object closes Kalshi's socket a minute after the last device leaves. If Kalshi's connection drops, or goes 40 s without answering a check, it reconnects with backoff (1 s → 30 s). Meanwhile the cards fall back to the polled prices. Settings → Trading shows the feed's state, the number of markets followed and the last tick.

**Kill switch:** set `"LIVE_FEED": "off"` in `wrangler.jsonc` and redeploy. Polling carries on as before.

**Cost:** the Durable Object is billed for the time it holds sockets: 4 hours a day with the app open is about 1,850 GB-s a day (128 MB × 14,400 s), or about 55,000 a month against the paid plan's 400,000 included. Pushed messages are free, and the subscription messages count 1/20 of a request each. The 3 s score poll covers all followed games in one request, so it adds about 1,200 Worker requests an hour per sport while something is followed.

## How the numbers are computed

| Item | Source / rule |
|---|---|
| Markets | Kalshi `KXNCAAMBGAME` series, filtered to today's ET date in the ticker |
| Tip-off, score, clock, stats | ESPN scoreboard + game summary (unofficial API) |
| Opening price | First trade after the market listed (hourly candles) |
| Closing price | Last trade at or before ESPN's tip-off time (1-minute candles). Stored once the game starts. |
| Composite rank | Mean of available KenPom / Torvik / BPI ranks, then ranked 1…N |
| Best win / worst loss | Season results from ESPN scoreboards (backfilled from Nov 1, updated daily), using composite ranks |
| Bonus | Opponent team fouls this half: 7+ = BONUS (1-and-1), 10+ = 2X BONUS. Second-half fouls carry into OT. Thresholds are in `worker/espn.ts`. |
| Run | Points per team over the last 4:00 of game time, from play-by-play |
| Portfolio | Kalshi `GET /portfolio/balance`: cash = `balance_dollars`, positions = `portfolio_value_dollars`, total = sum. Each is rounded *down* to the cent, like Kalshi shows it (balances can carry $0.0001 digits). Cash per exchange shard comes from `balance_breakdown` |

Schedules (`wrangler.jsonc`): every 5 minutes, opening/closing prices and any missing results days; daily at 11:00 UTC, rankings, team list and yesterday's results.

### Tennis

| Item | Source / rule |
|---|---|
| Matches | Kalshi milestones (`type=tennis_tournament_singles`), one call for all tours; exhibitions are skipped. The day comes from the scheduled start, not the ticker date. |
| Markets | `KXATPMATCH`, `KXWTAMATCH`, `KXATPCHALLENGERMATCH`, `KXWTACHALLENGERMATCH`, `KXITFMATCH`, `KXITFWMATCH` |
| Players, flags | Kalshi structured targets, cached in KV |
| Live score and stats | Kalshi `live_data/batch` (public). ITF feeds often have scores but no stats; the stats grid hides then. |
| ATP rank | ESPN rankings (top 150) |
| WTA rank | WTA's own rankings API (about 1,500 deep), with ESPN's top 150 as a backup |
| Rank outside those lists | The ATP/WTA rank on the player's UTR profile, labelled "via UTR" |
| UTR | UTR player search (unofficial). About 40 players every 5 minutes, soonest matches first; ratings re-checked weekly, misses after 2 days. Names are matched across word order, middle names, punctuation (St-Hilaire / St. Hillaire / Sthilaire) and spellings (Møller / Moller), preferring the rated pro profile and, among namesakes, the player's own country. Close-but-not-quite names (shortened words like Abd / Abdul, spelling variants like Sergey / Sergei by Jaro-Winkler) are accepted only with an exact word alongside, the same country (Kalshi's ISO codes mapped to UTR's Olympic codes) and a pro profile. UTR hides the decimals on non-pro profiles (no ATP/WTA ranking); for those the whole number is read from the player's public profile page and shown as e.g. "8.xx". Only word-for-word name matches are used for that (UTR often has duplicate profiles of one player, and common names have namesakes), and anything under 5 is ignored. Coverage is in Settings. |
| Elo | Every Kalshi-settled singles match since June 2025 (all six series), backfilled from Kalshi's historical markets and updated every 5 minutes. A player starts at 2100, 1750 or 1500 depending on whether their first match was tour level, Challenger / WTA 125 or ITF, since those pools rarely meet. K = 250 / (matches + 5)^0.4. Shown after 5 matches. The starting values were tuned on the results themselves; see `SEED_ELO` in `worker/tennis/elo.ts`. |
| Record | Wins and losses this calendar year from the same Kalshi results |
| Actual start | Kalshi only publishes the scheduled start, so the app notes when a match is first seen in play (board polls every 5 s while the app is open, plus the 5-minute cron). A match first seen mid-way is dated back about 4 minutes per game played; one first seen interrupted uses its scheduled start. |
| Opening / closing price | Opening: first trade. Closing: last trade before the actual start. |
| Interrupted | A match that started and then stopped (Kalshi status interrupted, or suspended / postponed / delayed after a set has begun: rain, light, overnight). It's listed under Live, below the matches in play, with the reason in amber. Its score stays on the card, but it isn't streamed (not even from an open trade ticket) or fast-polled until play resumes. |
| Order | Live matches by the set being played (3rd before 2nd before 1st), then the favorite's current price, highest first. Interrupted next, ordered the same way. Upcoming by the favorite's current price, highest first, except in the Watchlist filter, where upcoming matches go by start time (as basketball does everywhere). Finished last, by the favorite's closing price. Ties go to the earlier start. The order is set when you open tennis or tap a filter chip, and then holds: prices moving or matches changing state don't move cards, and new matches are added at the bottom. Tap a chip (or tap it again to clear it) to re-sort. |
| Favorite | Each card shows the favorite (higher current price) on the bottom row, decided when the order is set. |

The Elo backfill takes about 100 minutes after the first deploy (around 70,000 matches, a few pages every 5 minutes). Until then the Elo column shows "—".

## Development

```bash
npm test
```

Unit tests run against real captured data in `test/fixtures`.

```bash
npm run typecheck
```

```bash
npm run dev
```

`npm run dev` builds the app and runs `wrangler dev` on :8787.

For local trading without Access, create `.dev.vars` with `DEV_ALLOW_NO_ACCESS=true` (local only; never set this in production). `test/devserver.ts` runs the same Worker code under Node, which helps where `wrangler dev` can't reach the network.

```
worker/          API, Kalshi client + request signing, ESPN parsing, ranks, prices, Access check,
                 live feed (feed.ts = Durable Object, feedHub.ts = its logic)
worker/tennis/   Tennis matches, live scores, rankings + UTR, Elo
web/             Preact app (Vite), PWA manifest, service worker, icons
shared/          Types and ordering shared by Worker and app
test/            Tests, fixtures, Node dev server
```
