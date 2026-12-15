// Tennis board: status chips + tour chips (they combine), match cards, settings.
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { TennisBoard, TennisLive, TennisMatch, TennisTour } from "../../../shared/types.ts";
import { api } from "../api.ts";
import { flipMatch, TennisSnapshot } from "../../../shared/order.ts";
import { TennisCard } from "../components/TennisCard.tsx";
import { TennisSettingsSheet } from "../components/TennisSettingsSheet.tsx";
import { FAST_MS, updatedLabel, usePoll, type ViewProps } from "./common.ts";
import { isStreaming, liveSides, useFollowed } from "../feed.ts";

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

const NONE: TennisMatch[] = [];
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

  // Followed matches: live and on the watchlist, or with a position. Their prices stream
  // (when the live feed is on) and their scores refresh every 3s on top of the 5s board.
  const followed = useFollowed(board?.matches ?? NONE, watched, props.positionsByEvent, props.onFeedTargets);
  const fastIds = useMemo(
    () => (board?.matches ?? []).filter((m) => m.state === "in" && followed.has(m.eventTicker)).map((m) => m.milestoneId).slice(0, 12),
    [board, followed],
  );
  const [fast, setFast] = useState<Record<string, { live: TennisLive; at: number }>>({});
  usePoll(
    () => {
      if (!fastIds.length) return;
      api
        .tennisLive(fastIds)
        .then((r) => {
          const at = Date.parse(r.updated);
          setFast((prev) => ({ ...prev, ...Object.fromEntries(r.live.map((l) => [l.milestoneId, { live: l, at }])) }));
        })
        .catch(() => {});
    },
    FAST_MS,
    [fastIds.join(",")],
  );
  /** Newer scores and streamed prices on top of the board's. */
  const boardAt = board ? Date.parse(board.updated) : 0;
  const withFresh = (m: TennisMatch) => {
    const f = fast[m.milestoneId];
    return liveSides(f && f.at > boardAt ? { ...m, live: f.live } : m, props.livePrices);
  };

  // Live includes interrupted matches (they sort below the ones in play).
  const statusOk = (m: TennisBoard["matches"][number], s: Status) =>
    s === null
      ? true
      : s === "active"
        ? activeEvents.has(m.eventTicker)
        : s === "watch"
          ? watched.has(m.eventTicker)
          : s === "in"
            ? m.state === "in" || m.state === "interrupted"
            : m.state === s;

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

  // Live by set (latest first) then favorite's price; upcoming by favorite's price, except in the
  // watchlist, where upcoming go by start time. Re-sorted only when a chip is tapped: until then
  // new matches join at the bottom (see TennisSnapshot).
  const snap = useRef(new TennisSnapshot());
  const ordered = useMemo(
    () => snap.current.arrange(board?.matches ?? NONE, `${status}|${tour}`, status === "watch"),
    [board, status, tour],
  );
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
            match={snap.current.flipped(m.eventTicker) ? flipMatch(withFresh(m)) : withFresh(m)}
            streaming={isStreaming(m, props.livePrices)}
            orders={props.ordersByEvent[m.eventTicker] ?? []}
            positions={props.positionsByEvent[m.eventTicker] ?? []}
            watched={watched.has(m.eventTicker)}
            onToggleWatch={() => props.toggleWatch(m.eventTicker)}
            tradingEnabled={props.tradingEnabled}
            onBuy={(p) => props.onBuy(p, `${m.teams[0].name} vs ${m.teams[1].name}`, m.state !== "interrupted")}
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

      {props.settingsOpen && board && <TennisSettingsSheet board={board} feed={props.feed} onClose={props.onCloseSettings} onChanged={loadBoard} />}
    </>
  );
}
