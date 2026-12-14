import { useState } from "preact/hooks";
import type { BoardGame, BoardTeam, LiveGame } from "../../../shared/types.ts";
import { cents, compactNum, pct, rank, tipTime } from "../format.ts";
import { PriceChart } from "./Chart.tsx";
import { ExpandButton, type Order, OrderPill, type Position, PositionLine, Star } from "./CardBits.tsx";

export function GameCard(props: {
  game: BoardGame;
  live?: LiveGame;
  orders: Order[];
  positions: Position[];
  watched: boolean;
  onToggleWatch: (game: BoardGame) => void;
  tradingEnabled: boolean;
  onBuy: (game: BoardGame, team: BoardTeam) => void;
  onBox: (game: BoardGame) => void;
  onCancel: (order: Order) => Promise<void>;
  /** Prices are streaming for this game. */
  streaming?: boolean;
}) {
  const { game, live } = props;
  const [open, setOpen] = useState(false);
  const [chartKey, setChartKey] = useState(0);
  const [away, home] = game.teams;

  return (
    <div class="card">
      <div class="card-head">
        {game.state === "in" ? (
          <span class="live-dot">LIVE · {game.detail}</span>
        ) : game.state === "post" ? (
          <span>{game.detail || "Final"}</span>
        ) : (
          <span>{tipTime(game.tip)}</span>
        )}
        <span class="spacer" />
{props.streaming && <span class="stream-dot" title="Prices streaming live" aria-label="Prices streaming live" />}
        <span class="num">{compactNum(game.volume)} vol</span>
        <Star on={props.watched} onToggle={() => props.onToggleWatch(game)} />
      </div>

      {game.teams.map((t, i) => (
        <TeamRow
          team={t}
          game={game}
          other={game.teams[1 - i]}
          tradingEnabled={props.tradingEnabled}
          onBuy={() => props.onBuy(game, t)}
        />
      ))}

      {props.positions.map((p) => (
        <PositionLine position={p} sides={game.teams} />
      ))}

      {props.orders.map((o) => (
        <OrderPill order={o} sides={game.teams} onCancel={props.onCancel} />
      ))}

      {game.state !== "pre" && live && <LiveBlock game={game} live={live} onBox={() => props.onBox(game)} />}
      {game.state !== "pre" && !live && game.espnId && (
        <div class="live">
          <div class="live-foot">
            <span class="muted">Loading live stats…</span>
            <button class="link-btn" onClick={() => props.onBox(game)}>
              Box score ›
            </button>
          </div>
        </div>
      )}

      {open && (
        <div class="details">
          {away.market && home.market && (
            <div>
              <div class="section-title">Price movement</div>
              <PriceChart
                eventTicker={game.eventTicker}
                tickers={[away.market.ticker, home.market.ticker]}
                labels={[away.abbr || away.name, home.abbr || home.name]}
                refreshKey={chartKey}
                started={game.state !== "pre"}
              />
            </div>
          )}
          <div>
            <div class="section-title">Prices (YES)</div>
            <table class="mini-table">
              <thead>
                <tr>
                  <th style="width:34%">Team</th>
                  <th>Open</th>
                  <th>Close</th>
                  <th>Bid</th>
                  <th>Ask</th>
                </tr>
              </thead>
              <tbody>
                {game.teams.map((t) => (
                  <tr>
                    <td>{t.name}</td>
                    <td class="num">{cents(t.open)}</td>
                    <td class="num">{game.state === "pre" ? "—" : cents(t.close)}</td>
                    <td class="num">{cents(t.market?.yesBid)}</td>
                    <td class="num">{cents(t.market?.yesAsk)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div>
            <div class="section-title">Rankings</div>
            <table class="mini-table">
              <thead>
                <tr>
                  <th style="width:34%">Team</th>
                  <th>KenPom</th>
                  <th>Torvik</th>
                  <th>BPI</th>
                  <th>Comp</th>
                </tr>
              </thead>
              <tbody>
                {game.teams.map((t) => (
                  <tr>
                    <td>{t.name}</td>
                    <td class="num">{rank(t.ranks.kp)}</td>
                    <td class="num">{rank(t.ranks.tv)}</td>
                    <td class="num">{rank(t.ranks.bpi)}</td>
                    <td class="num comp">{rank(t.ranks.comp)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div>
            <div class="section-title">Résumé</div>
            <div class="resume">
              {game.teams.map((t) => (
                <div class="resume-box">
                  <div class="t">
                    {t.name} <span class="muted num">{t.record ?? ""}</span>
                  </div>
                  <div class="r">
                    <span class="green">W</span> {t.bestWin ? <ResumeOpp o={t.bestWin} /> : <span class="muted">—</span>}
                  </div>
                  <div class="r">
                    <span class="red">L</span> {t.worstLoss ? <ResumeOpp o={t.worstLoss} /> : <span class="muted">—</span>}
                  </div>
                </div>
              ))}
            </div>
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

function ResumeOpp({ o }: { o: { name: string; comp: number | null } }) {
  return (
    <>
      <span class="num">{o.comp !== null ? `#${o.comp}` : ""}</span> {o.name}
    </>
  );
}

function TeamRow(props: { team: BoardTeam; other: BoardTeam; game: BoardGame; tradingEnabled: boolean; onBuy: () => void }) {
  const { team: t, game } = props;
  const m = t.market;
  const showScore = game.state !== "pre" && t.score !== null;
  const losing = showScore && props.other.score !== null && t.score! < props.other.score!;
  const settled = m && (m.result === "yes" || m.result === "no");
  const tradable = m && m.status === "active" && m.yesAsk !== null && m.yesAsk < 100;

  const sub = [t.record, t.ranks.comp ? `Comp #${t.ranks.comp}` : null].filter(Boolean).join(" · ");
  const pxBits: string[] = [];
  if (t.open !== null) pxBits.push(`Open ${cents(t.open)}`);
  if (t.close !== null && game.state !== "pre") pxBits.push(`Close ${cents(t.close)}`);

  return (
    <>
      <div class="team-row">
        {t.logo ? <img class="logo" src={t.logo} alt="" loading="lazy" /> : <div class="logo ph" />}
        <div class="team-main">
          <div class="team-name">
            {t.ranks.comp && t.ranks.comp <= 25 ? <span class="rank num">{t.ranks.comp}</span> : null}
            <span class="nm">{t.name}</span>
          </div>
          <div class="team-sub num">{sub || " "}</div>
          {pxBits.length > 0 && <div class="team-px num">{pxBits.join(" · ")}</div>}
        </div>
        <div class={`score num ${losing || (game.state === "post" && t.winner === false) ? "lose" : ""}`}>
          {showScore ? t.score : ""}
        </div>
        {settled ? (
          <button class={`buy ${m!.result === "yes" ? "settled-yes" : "settled-no"}`} disabled>
            {m!.result === "yes" ? "Won" : "Lost"}
          </button>
        ) : (
          <button class="buy num" disabled={!tradable || !props.tradingEnabled} onClick={props.onBuy}>
            {cents(m?.yesAsk)}
            <small>Yes</small>
          </button>
        )}
      </div>
    </>
  );
}

function LiveBlock(props: { game: BoardGame; live: LiveGame; onBox: () => void }) {
  const { game, live } = props;
  const rows = game.teams.map((t) => ({ t, s: live.teams.find((x) => x.id === t.espnId) }));
  const run = live.run;
  let runText: string | null = null;
  if (run && run.windowSec > 0) {
    const [a, h] = game.teams;
    const pa = (a.espnId && run.points[a.espnId]) || 0;
    const ph = (h.espnId && run.points[h.espnId]) || 0;
    const mins = Math.floor(run.windowSec / 60);
    const secs = String(Math.round(run.windowSec % 60)).padStart(2, "0");
    const lead = pa >= ph ? { t: a, p: pa, o: ph } : { t: h, p: ph, o: pa };
    runText = `${lead.t.abbr || lead.t.name} ${lead.p}-${lead.o} over last ${mins}:${secs}`;
  }
  return (
    <div class="live">
      <div class="stat-grid num">
        <span />
        <span class="hd">Reb</span>
        <span class="hd">Fouls</span>
        <span class="hd">FG%</span>
        <span class="hd">3PT</span>
        {rows.map(({ t, s }) => (
          <>
            <span class="tm">
              {t.abbr || t.name}
              {game.state === "in" && s?.bonus === "double" && <span class="bonus double">2X BONUS</span>}
              {game.state === "in" && s?.bonus === "bonus" && <span class="bonus">BONUS</span>}
            </span>
            <span class="v">{s?.reb ?? t.stats?.reb ?? "—"}</span>
            <span class="v">
              {s?.fouls ?? "—"}
              {game.state === "in" && s ? <span class="faint"> ({s.halfFouls})</span> : null}
            </span>
            <span class="v">{pct(s?.fgPct ?? t.stats?.fgPct)}</span>
            <span class="v">
              {s?.fg3 ?? (t.stats?.fg3m !== undefined ? `${t.stats.fg3m}-${t.stats.fg3a}` : "—")}{" "}
              <span class="faint">{pct(s?.fg3Pct ?? t.stats?.fg3Pct)}</span>
            </span>
          </>
        ))}
      </div>
      <div class="live-foot">
        {runText ? <span class="run num">{runText}</span> : null}
        {game.state === "in" && <span class="faint">(n) = fouls this half</span>}
        <button class="link-btn" onClick={props.onBox}>
          Box score ›
        </button>
      </div>
    </div>
  );
}
