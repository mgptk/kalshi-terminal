// Tennis board: status chips + tour chips (they combine), match cards, settings.
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { TennisBoard, TennisTour } from "../../../shared/types.ts";
import { api } from "../api.ts";
import { TennisOrder } from "../../../shared/order.ts";
import { TennisCard } from "../components/TennisCard.tsx";
import { TennisSettingsSheet } from "../components/TennisSettingsSheet.tsx";
import { updatedLabel, usePoll, type ViewProps } from "./common.ts";

type Status = "in" | "pre" | "watch" | "active" | null;
const STATUS: [Exclude<Status, null>, string][] = [
  ["in", "Live"],
  ["pre", "Upcoming"],
  ["watch", "Watchlist"],
  ["active", "Active"],
];
const TOURS: [TennisTour, string][] = [
  ["atp", "ATP"],
  ["wta", "WTA"],
  ["challenger", "Challenger"],
  ["itf", "ITF"],
];

const BOARD_MS = 5000;

export function TennisView(props: ViewProps) {
  const [board, setBoard] = useState<TennisBoard | null>(null);
  const [boardErr, setBoardErr] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>(null);
  const [tour, setTour] = useState<TennisTour | null>(null);
  const { watched, activeEvents } = props;

  const loadBoard = useCallback(() => {
    api
      .tennisBoard()
      .then((b) => (setBoard(b), setBoardErr(null)))
      .catch((e) => setBoardErr(e.message));
  }, []);
  usePoll(loadBoard, BOARD_MS);
  useEffect(() => {
    if (board) props.onMeta(board);
  }, [board]);

  const statusOk = (m: TennisBoard["matches"][number], s: Status) =>
    s === null ? true : s === "active" ? activeEvents.has(m.eventTicker) : s === "watch" ? watched.has(m.eventTicker) : m.state === s;

  // Each row's counts respect the other row's selection, so the numbers match what a tap would show.
  const counts = useMemo(() => {
    const st = { in: 0, pre: 0, watch: 0, active: 0 };
    const tr = { atp: 0, wta: 0, challenger: 0, itf: 0 };
    for (const m of board?.matches ?? []) {
      if (tour === null || m.tour === tour) for (const [k] of STATUS) if (statusOk(m, k)) st[k]++;
      if (statusOk(m, status)) tr[m.tour]++;
    }
    return { st, tr };
  }, [board, activeEvents, watched, status, tour]);

  // Live by favorite's close, upcoming by favorite's open (ties: start time); finished last.
  const orderRef = useRef(new TennisOrder());
  const ordered = useMemo(() => orderRef.current.sort(board?.matches ?? []), [board]);
  const matches = ordered.filter((m) => (tour === null || m.tour === tour) && statusOk(m, status));

  return (
    <>
      <div class="filters">
        {props.notices}
        <div class="chips">
          {STATUS.map(([k, label]) => (
            <button class={`chip ${status === k ? "on" : ""}`} aria-pressed={status === k} onClick={() => setStatus(status === k ? null : k)}>
              {label}
              <span class="count num">{counts.st[k]}</span>
            </button>
          ))}
        </div>
        <div class="chips tours">
          {TOURS.map(([k, label]) => (
            <button class={`chip ${tour === k ? "on" : ""}`} aria-pressed={tour === k} onClick={() => setTour(tour === k ? null : k)}>
              {label}
              <span class="count num">{counts.tr[k]}</span>
            </button>
          ))}
        </div>
      </div>

      {boardErr && <div class="notice red" style="margin-top:12px">{boardErr}</div>}
      {!board && !boardErr && <div class="empty">Loading today’s matches…</div>}
      {board && matches.length === 0 && (
        <div class="empty">
          {!board.matches.length
            ? "No tennis match markets today."
            : status === "watch"
              ? "Tap the ☆ on a match to add it to your watchlist."
              : status === "active"
                ? props.tradingEnabled
                  ? "No open positions or orders in today’s matches."
                  : "Trading is off, so there are no positions to show."
                : "No matches in this filter."}
        </div>
      )}

      <div class="list">
        {matches.map((m) => (
          <TennisCard
            key={m.eventTicker}
            match={m}
            orders={props.ordersByEvent[m.eventTicker] ?? []}
            positions={props.positionsByEvent[m.eventTicker] ?? []}
            watched={watched.has(m.eventTicker)}
            onToggleWatch={() => props.toggleWatch(m.eventTicker)}
            tradingEnabled={props.tradingEnabled}
            onBuy={(p) => props.onBuy(p, `${m.teams[0].name} vs ${m.teams[1].name}`)}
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

      {props.settingsOpen && board && <TennisSettingsSheet board={board} onClose={props.onCloseSettings} onChanged={loadBoard} />}
    </>
  );
}
