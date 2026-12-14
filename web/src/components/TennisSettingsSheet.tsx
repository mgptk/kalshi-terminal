import { useState } from "preact/hooks";
import type { TennisBoard } from "../../../shared/types.ts";
import { api } from "../api.ts";
import { usd } from "../format.ts";
import { CloseIcon, Sheet } from "./Sheet.tsx";
import { FeedRows } from "./FeedRows.tsx";
import type { FeedInfo } from "../feed.ts";

const SOURCES: [string, string][] = [
  ["atp", "ATP rankings (ESPN, top 150)"],
  ["wta", "WTA rankings (WTA)"],
  ["espnWta", "WTA backup (ESPN, top 150)"],
];

function ago(iso: string | null | undefined) {
  if (!iso) return "never";
  const h = (Date.now() - Date.parse(iso)) / 3600_000;
  if (h < 1) return `${Math.max(1, Math.round(h * 60))}m ago`;
  if (h < 48) return `${Math.round(h)}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

export function TennisSettingsSheet(props: { board: TennisBoard; feed: FeedInfo; onClose: () => void; onChanged: () => void }) {
  const { board } = props;
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function refresh() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.tennisRefresh();
      const errs = Object.entries(r.sources).filter(([, s]) => s?.error);
      setMsg({ ok: !errs.length, text: errs.length ? `Some sources failed: ${errs.map(([k]) => k).join(", ")}` : "Rankings refreshed." });
      props.onChanged();
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet onClose={props.onClose}>
      <div class="sheet-head">
        <div class="sheet-title">Tennis settings</div>
        <span class="spacer" />
        <button class="icon-btn" onClick={props.onClose} aria-label="Close">
          <CloseIcon />
        </button>
      </div>

      <div class="section-title">Trading</div>
      <div class="src-row">
        <span>Kalshi account</span>
        <span class={`s ${board.kalshiEnv === "prod" ? "green" : ""}`}>{board.kalshiEnv === "prod" ? "Live" : "Demo"}</span>
      </div>
      <div class="src-row">
        <span>Order cap</span>
        <span class="s num">{board.maxOrderDollars > 0 ? usd(board.maxOrderDollars) : "None"}</span>
      </div>
      <div class="src-row">
        <span>Status</span>
        <span class={`s ${board.tradingEnabled ? "green" : "red"}`}>
          {board.tradingEnabled ? "Enabled" : (board.tradingDisabledReason ?? "Disabled")}
        </span>
      </div>
      <FeedRows feed={props.feed} enabled={board.feedEnabled && board.tradingEnabled} />

      <div class="section-title" style="margin-top:14px">Ranking sources</div>
      {SOURCES.map(([k, label]) => {
        const s = board.ranks.sources[k];
        return (
          <div class="src-row">
            <span>{label}</span>
            <span class="s">
              {s?.count ? (
                <>
                  {s.count} players · {ago(s.updated)}
                </>
              ) : (
                <span class="red">missing</span>
              )}
              {s?.error ? <div class="red">{s.error}</div> : null}
            </span>
          </div>
        );
      })}
      <p class="help">
        Players outside these lists get their rank from UTR when UTR lists one.
      </p>
      <button class="secondary" style="margin-top:10px" disabled={busy} onClick={refresh}>
        {busy ? "Refreshing…" : "Refresh rankings now"}
      </button>

      <div class="section-title" style="margin-top:18px">UTR (today’s players)</div>
      <div class="src-row">
        <span>Looked up</span>
        <span class="s num">
          {board.utr.checked} of {board.utr.players}
        </span>
      </div>
      <div class="src-row">
        <span>Rating found</span>
        <span class="s num">
          {board.utr.rated}
          {board.utr.checked ? ` (${Math.round((board.utr.rated / board.utr.checked) * 100)}%)` : ""}
        </span>
      </div>
      <div class="src-row">
        <span>First digit only (hidden)</span>
        <span class="s num">{board.utr.banded}</span>
      </div>
      <div class="src-row">
        <span>ATP/WTA rank on UTR</span>
        <span class="s num">{board.utr.ranked}</span>
      </div>
      {board.utr.lastError && (
        <div class="src-row">
          <span>Last error</span>
          <span class="s red">
            {ago(board.utr.lastErrorAt)}: {board.utr.lastError}
          </span>
        </div>
      )}
      <p class="help">
        About 40 players are looked up every 5 minutes, soonest matches first. UTR shows full ratings only on pro profiles (players
        with an ATP or WTA ranking). For others it hides the decimals, so those show as e.g. 8.xx, read from the player’s
        public profile page.
      </p>

      <div class="section-title" style="margin-top:18px">Elo</div>
      <div class="src-row">
        <span>Matches rated</span>
        <span class="s num">{board.elo ? board.elo.matches.toLocaleString() : <span class="muted">building…</span>}</span>
      </div>
      <div class="src-row">
        <span>Results through</span>
        <span class="s">{board.elo?.through ? new Date(board.elo.through).toLocaleDateString() : "—"}</span>
      </div>
      <p class="help">
        Elo is built from every Kalshi-settled singles match since mid-2025 (all six tours), then updated every 5 minutes.
        Players start at 2100 (tour), 1750 (Challenger / WTA 125) or 1500 (ITF) by their first match, and need 5 rated matches
        before an Elo shows.
      </p>
      {msg && (
        <div class={`msg ${msg.ok ? "ok" : "err"}`} style="margin-top:12px">
          {msg.text}
        </div>
      )}
    </Sheet>
  );
}
