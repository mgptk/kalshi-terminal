import { useState } from "preact/hooks";
import type { TennisMatch, TennisPlayer, TennisSetScore, TennisStats } from "../../../shared/types.ts";
import { cents, compactNum, tipTime } from "../format.ts";
import { PriceChart } from "./Chart.tsx";
import { ExpandButton, type Order, OrderPill, type Position, PositionLine, Star } from "./CardBits.tsx";

const TOUR_LABEL: Record<TennisMatch["tour"], string> = { atp: "ATP", wta: "WTA", challenger: "Challenger", itf: "ITF" };

/** "#12 ATP" — the source label minus any "(via …)" note. */
function rankText(p: TennisPlayer) {
  if (!p.rank) return null;
  const tour = (p.rankSource ?? "").split(" ")[0];
  return `#${p.rank}${tour ? ` ${tour}` : ""}`;
}

/** "14.22", or "8.xx" when UTR hides the decimals. */
const utrValue = (p: TennisPlayer) => (p.utr ? p.utr.toFixed(2) : p.utrBand ? `${p.utrBand}.xx` : null);
const utrText = (p: TennisPlayer) => (utrValue(p) ? `UTR ${utrValue(p)}` : null);

export function TennisCard(props: {
  match: TennisMatch;
  orders: Order[];
  positions: Position[];
  watched: boolean;
  onToggleWatch: () => void;
  tradingEnabled: boolean;
  onBuy: (p: TennisPlayer) => void;
  onCancel: (order: Order) => Promise<void>;
  /** Prices are streaming for this match. */
  streaming?: boolean;
}) {
  const { match: m } = props;
  const [open, setOpen] = useState(false);
  const [chartKey, setChartKey] = useState(0);
  const [a, b] = m.teams;
  const live = m.live;
  const sets = m.state === "pre" ? [] : (live?.sets ?? []);
  // The tour tag already says "Challenger".
  const where = [m.tournament.replace(/^(ATP|WTA) Challenger /, ""), m.round].filter(Boolean).join(" · ");

  return (
    <div class="card">
      <div class="card-head">
        {m.state === "in" || m.state === "interrupted" ? (
          <span class={m.detail.startsWith("Set") ? "live-dot" : "amber"}>
            {m.detail.startsWith("Set") ? `LIVE · ${m.detail}` : m.detail}
          </span>
        ) : m.state === "post" ? (
          <span>{m.detail || "Final"}</span>
        ) : (
          <span>
            {tipTime(m.tip)}
            {m.detail === "Delayed" ? <span class="amber"> · Delayed</span> : null}
          </span>
        )}
        <span class="where">
          <span class="tour-tag">{TOUR_LABEL[m.tour]}</span> {where}
        </span>
{props.streaming && <span class="stream-dot" title="Prices streaming live" aria-label="Prices streaming live" />}
        <span class="num vol">{compactNum(m.volume)} vol</span>
        <Star on={props.watched} onToggle={props.onToggleWatch} />
      </div>

      {m.teams.map((p, i) => (
        <PlayerRow
          player={p}
          match={m}
          idx={i as 0 | 1}
          sets={sets}
          tradingEnabled={props.tradingEnabled}
          onBuy={() => props.onBuy(p)}
        />
      ))}

      {props.positions.map((p) => (
        <PositionLine position={p} sides={m.teams} />
      ))}
      {props.orders.map((o) => (
        <OrderPill order={o} sides={m.teams} onCancel={props.onCancel} />
      ))}

      {m.state !== "pre" && live?.stats && hasStats(live.stats) && <StatsBlock match={m} stats={live.stats} delayed={live.delayed} />}

      {open && (
        <div class="details">
          {a.market && b.market && (
            <div>
              <div class="section-title">Price movement</div>
              <PriceChart
                path="/api/tennis/chart"
                eventTicker={m.eventTicker}
                tickers={[a.market.ticker, b.market.ticker]}
                labels={[a.short, b.short]}
                refreshKey={chartKey}
                started={m.state !== "pre"}
              />
            </div>
          )}
          <div>
            <div class="section-title">Prices (YES)</div>
            <table class="mini-table">
              <thead>
                <tr>
                  <th style="width:34%">Player</th>
                  <th>Open</th>
                  <th>Close</th>
                  <th>Bid</th>
                  <th>Ask</th>
                </tr>
              </thead>
              <tbody>
                {m.teams.map((p) => (
                  <tr>
                    <td>{p.short}</td>
                    <td class="num">{cents(p.open)}</td>
                    <td class="num">{m.state === "pre" ? "—" : cents(p.close)}</td>
                    <td class="num">{cents(p.market?.yesBid)}</td>
                    <td class="num">{cents(p.market?.yesAsk)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div>
            <div class="section-title">Ratings</div>
            <table class="mini-table">
              <thead>
                <tr>
                  <th style="width:34%">Player</th>
                  <th>Rank</th>
                  <th>UTR</th>
                  <th>Elo</th>
                  <th>{new Date().getFullYear()}</th>
                </tr>
              </thead>
              <tbody>
                {m.teams.map((p) => (
                  <tr>
                    <td>{p.short}</td>
                    <td class="num">{p.rank ?? "—"}</td>
                    <td class="num">{utrValue(p) ?? "—"}</td>
                    <td class="num">{p.elo ?? "—"}</td>
                    <td class="num">{p.record ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p class="help" style="margin-top:6px">
              Rank: {[...new Set(m.teams.map((p) => p.rankSource).filter(Boolean))].join(", ") || "unranked"}. Elo and record come
              from Kalshi-settled matches.
              {m.bestOf ? ` Best of ${m.bestOf}.` : ""}
            </p>
          </div>
        </div>
      )}

      <ExpandButton
        open={open}
        onClick={() => {
          if (!open) setChartKey((k) => k + 1);
          setOpen(!open);
        }}
      />
    </div>
  );
}

function PlayerRow(props: {
  player: TennisPlayer;
  match: TennisMatch;
  idx: 0 | 1;
  sets: TennisSetScore[];
  tradingEnabled: boolean;
  onBuy: () => void;
}) {
  const { player: p, match, idx, sets } = props;
  const live = match.live;
  const mk = p.market;
  const settled = mk && (mk.result === "yes" || mk.result === "no");
  const tradable = mk && mk.status === "active" && mk.yesAsk !== null && mk.yesAsk < 100;
  const inPlay = match.state === "in" && match.detail.startsWith("Set");
  const serving = inPlay && live?.server === idx;
  const lost = match.state === "post" && p.winner === false;

  const sub = [rankText(p), utrText(p), p.elo ? `Elo ${p.elo}` : null, p.record].filter(Boolean).join(" · ");
  const pxBits: string[] = [];
  if (p.open !== null) pxBits.push(`Open ${cents(p.open)}`);
  if (p.close !== null && match.state !== "pre") pxBits.push(`Close ${cents(p.close)}`);

  return (
    <div class="team-row tennis-row">
      {p.logo ? <img class="logo flag" src={p.logo} alt="" loading="lazy" onError={(e) => ((e.currentTarget as HTMLImageElement).style.visibility = "hidden")} /> : <div class="logo ph" />}
      <div class="team-main">
        <div class="team-name">
          <span class={`nm ${lost ? "muted" : ""}`}>{p.name}</span>
          {p.seed ? <span class="rank num">({p.seed})</span> : null}
          {serving && <span class="serve-dot" aria-label="Serving" />}
        </div>
        <div class="team-sub num">{sub || (p.country ?? " ")}</div>
        {pxBits.length > 0 && <div class="team-px num">{pxBits.join(" · ")}</div>}
      </div>
      <div class="sets num">
        {sets.map((s, i) => {
          const mine = s.games[idx];
          const won = mine > s.games[1 - idx] && (i < sets.length - 1 || match.state === "post");
          return (
            <span class={`set ${won ? "won" : ""}`}>
              {mine}
              {s.tb && s.games[idx] < s.games[1 - idx] ? <sup>{s.tb[idx]}</sup> : null}
            </span>
          );
        })}
        {inPlay && live?.game ? <span class="pts">{live.game[idx]}</span> : null}
      </div>
      {settled ? (
        <button class={`buy ${mk!.result === "yes" ? "settled-yes" : "settled-no"}`} disabled>
          {mk!.result === "yes" ? "Won" : "Lost"}
        </button>
      ) : (
        <button class="buy num" disabled={!tradable || !props.tradingEnabled} onClick={props.onBuy}>
          {cents(mk?.yesAsk)}
          <small>Yes</small>
        </button>
      )}
    </div>
  );
}

/** Lower-tier feeds often send all-zero stats; skip the grid then. */
const hasStats = (s: [TennisStats, TennisStats]) => s.some((x) => x.pointsWon + x.aces + x.doubleFaults + x.firstServeIn > 0);

const pctOr = (v: number | null) => (v === null ? "—" : `${Math.round(v)}%`);

function StatsBlock(props: { match: TennisMatch; stats: [TennisStats, TennisStats]; delayed: boolean }) {
  const { match: m, stats } = props;
  const last10 = m.state === "in" && stats[0].last10 + stats[1].last10 > 0;
  return (
    <div class="live">
      <div class="stat-grid tennis-stats num">
        <span />
        <span class="hd">Aces</span>
        <span class="hd">DF</span>
        <span class="hd">1st in</span>
        <span class="hd">BP</span>
        <span class="hd">Pts</span>
        {m.teams.map((p, i) => {
          const s = stats[i];
          return (
            <>
              <span class="tm">{p.short}</span>
              <span class="v">{s.aces}</span>
              <span class="v">{s.doubleFaults}</span>
              <span class="v">{pctOr(s.firstServePct)}</span>
              <span class="v">
                {s.breakPointsWon}/{s.breakPoints}
              </span>
              <span class="v">{s.pointsWon}</span>
            </>
          );
        })}
      </div>
      {(last10 || props.delayed) && (
        <div class="live-foot">
          {last10 && (
            <span class="run num">
              Last 10 points: {m.teams[0].short} {stats[0].last10}–{stats[1].last10} {m.teams[1].short}
            </span>
          )}
          {props.delayed && <span class="bonus">DELAYED DATA</span>}
        </div>
      )}
    </div>
  );
}
