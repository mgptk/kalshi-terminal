// College basketball board (unchanged behaviour, moved out of the app shell).
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Board, LiveGame } from "../../../shared/types.ts";
import { api } from "../api.ts";
import { FrozenOrder } from "../../../shared/order.ts";
import { GameCard } from "../components/GameCard.tsx";
import { BoxScoreSheet } from "../components/BoxScoreSheet.tsx";
import { SettingsSheet } from "../components/SettingsSheet.tsx";
import { FAST_MS, updatedLabel, usePoll, type ViewProps } from "./common.ts";
import { isStreaming, liveSides, useFollowed } from "../feed.ts";

/** null = no chip selected = all games. */
type Filter = "in" | "pre" | "watch" | "active" | null;

const NONE: Board["games"] = [];
const BOARD_MS = 5000;
const LIVE_MS = 8000;

export function CbbView(props: ViewProps) {
  const [board, setBoard] = useState<Board | null>(null);
  const [boardErr, setBoardErr] = useState<string | null>(null);
  const [live, setLive] = useState<Record<string, LiveGame>>({});
  const [filter, setFilter] = useState<Filter>(null);
  const [boxGame, setBoxGame] = useState<string | null>(null);
  const { watched, activeEvents } = props;

  const loadBoard = useCallback(() => {
    api
      .board()
      .then((b) => (setBoard(b), setBoardErr(null)))
      .catch((e) => setBoardErr(e.message));
  }, []);
  usePoll(loadBoard, BOARD_MS);
  useEffect(() => {
    if (board) props.onMeta(board);
  }, [board]);

  // Followed games: live and on the watchlist, or with a position. Their prices stream
  // (when the live feed is on) and their scores refresh every 3s instead of 8s.
  const followed = useFollowed(board?.games ?? NONE, watched, props.positionsByEvent, props.onFeedTargets);
  const fastIds = useMemo(
    () => (board?.games ?? []).filter((g) => g.espnId && g.state === "in" && followed.has(g.eventTicker)).map((g) => g.espnId!).slice(0, 12),
    [board, followed],
  );
  const fastSet = new Set(fastIds);

  // Live box stats (fouls, bonus, run) for games in progress — plus finals once.
  const liveIds = useMemo(
    () =>
      (board?.games ?? [])
        .filter((g) => g.espnId && !fastSet.has(g.espnId) && (g.state === "in" || (g.state === "post" && !live[g.espnId!])))
        .map((g) => g.espnId!),
    [board, fastIds.join(",")],
  );
  const mergeLive = (r: { games: LiveGame[] }) => setLive((prev) => ({ ...prev, ...Object.fromEntries(r.games.map((g) => [g.id, g])) }));
  usePoll(
    () => {
      if (!liveIds.length) return;
      for (let i = 0; i < liveIds.length; i += 40)
        api
          .live(liveIds.slice(i, i + 40))
          .then(mergeLive)
          .catch(() => {});
    },
    LIVE_MS,
    [liveIds.join(",")],
  );
  usePoll(
    () => {
      if (fastIds.length) api.live(fastIds, true).then(mergeLive).catch(() => {});
    },
    FAST_MS,
    [fastIds.join(",")],
  );

  const counts = useMemo(() => {
    const c = { in: 0, pre: 0, watch: 0, active: 0 };
    for (const g of board?.games ?? []) {
      if (g.state === "in") c.in++;
      if (g.state === "pre") c.pre++;
      if (activeEvents.has(g.eventTicker)) c.active++;
      if (watched.has(g.eventTicker)) c.watch++;
    }
    return c;
  }, [board, activeEvents, watched]);

  // Tip time, then favorite price; live games keep their spot for the session.
  const orderRef = useRef(new FrozenOrder());
  const ordered = useMemo(() => orderRef.current.sort(board?.games ?? []), [board]);
  const games = ordered.filter((g) =>
    filter === null
      ? true
      : filter === "active"
        ? activeEvents.has(g.eventTicker)
        : filter === "watch"
          ? watched.has(g.eventTicker)
          : g.state === filter,
  );

  const boxBoardGame = boxGame ? board?.games.find((g) => g.eventTicker === boxGame) : null;

  return (
    <>
      <div class="filters">
        {props.notices}
        <div class="chips">
          {(
            [
              ["in", "Live"],
              ["pre", "Upcoming"],
              ["watch", "Watchlist"],
              ["active", "Active"],
            ] as ["in" | "pre" | "watch" | "active", string][]
          ).map(([k, label]) => (
            // Tapping the selected chip clears the filter (back to all games).
            <button class={`chip ${filter === k ? "on" : ""}`} aria-pressed={filter === k} onClick={() => setFilter(filter === k ? null : k)}>
              {label}
              <span class="count num">{counts[k]}</span>
            </button>
          ))}
        </div>
      </div>

      {boardErr && <div class="notice red" style="margin-top:12px">{boardErr}</div>}
      {!board && !boardErr && <div class="empty">Loading today’s games…</div>}
      {board && games.length === 0 && (
        <div class="empty">
          {!board.games.length
            ? "No college basketball markets today."
            : filter === "watch"
              ? "Tap the ☆ on a game to add it to your watchlist."
              : filter === "active"
                ? props.tradingEnabled
                  ? "No open positions or orders in today’s games."
                  : "Trading is off, so there are no positions to show."
                : "No games in this filter."}
        </div>
      )}

      <div class="list">
        {games.map((g) => (
          <GameCard
            key={g.eventTicker}
            game={liveSides(g, props.livePrices)}
            streaming={isStreaming(g, props.livePrices)}
            live={g.espnId ? live[g.espnId] : undefined}
            orders={props.ordersByEvent[g.eventTicker] ?? []}
            positions={props.positionsByEvent[g.eventTicker] ?? []}
            watched={watched.has(g.eventTicker)}
            onToggleWatch={(game) => props.toggleWatch(game.eventTicker)}
            tradingEnabled={props.tradingEnabled}
            onBuy={(game, team) => props.onBuy(team, `${game.teams[0].name} at ${game.teams[1].name}`)}
            onBox={(game) => setBoxGame(game.eventTicker)}
            onCancel={props.onCancel}
          />
        ))}
      </div>

      {board && (
        <div class="updated">
          Updated {updatedLabel(board.updated)}
          {board.ranks.updated ? "" : " · rankings loading…"}
        </div>
      )}

      {boxBoardGame && <BoxScoreSheet game={boxBoardGame} onClose={() => setBoxGame(null)} />}
      {props.settingsOpen && board && <SettingsSheet board={board} feed={props.feed} onClose={props.onCloseSettings} onChanged={loadBoard} />}
    </>
  );
}
