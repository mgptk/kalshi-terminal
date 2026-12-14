import { useState } from "preact/hooks";
import type { Board } from "../../../shared/types.ts";
import { api } from "../api.ts";
import { usd } from "../format.ts";
import { CloseIcon, Sheet } from "./Sheet.tsx";
import { FeedRows } from "./FeedRows.tsx";
import type { FeedInfo } from "../feed.ts";

const NAMES: Record<string, string> = { kp: "KenPom", tv: "Barttorvik", bpi: "ESPN BPI" };

function ago(iso: string) {
  if (!iso) return "never";
  const h = (Date.now() - Date.parse(iso)) / 3600_000;
  if (h < 1) return `${Math.max(1, Math.round(h * 60))}m ago`;
  if (h < 48) return `${Math.round(h)}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

export function SettingsSheet(props: { board: Board; feed: FeedInfo; onClose: () => void; onChanged: () => void }) {
  const { board } = props;
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function importKp() {
    setBusy("kp");
    setMsg(null);
    try {
      const r = await api.importKenpom(text);
      setMsg({
        ok: r.ok,
        text: r.ok
          ? `Imported ${r.matched} teams.${r.unmatched.length ? ` Unmatched: ${r.unmatched.join(", ")}` : ""}`
          : `Only matched ${r.matched} teams — copy the whole ratings table.`,
      });
      if (r.ok) {
        setText("");
        props.onChanged();
      }
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy(null);
    }
  }

  async function refresh() {
    setBusy("refresh");
    setMsg(null);
    try {
      const r = await api.refresh();
      setMsg({
        ok: true,
        text: `Rankings refreshed.${r.resultDatesRemaining ? ` ${r.resultDatesRemaining} days of results still loading.` : ""}`,
      });
      props.onChanged();
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy(null);
    }
  }

  return (
    <Sheet onClose={props.onClose}>
      <div class="sheet-head">
        <div class="sheet-title">Settings</div>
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
      <p class="help">Account and cap are set in wrangler.jsonc (KALSHI_ENV, MAX_ORDER_DOLLARS).</p>

      <div class="section-title" style="margin-top:14px">Ranking sources</div>
      {(["kp", "tv", "bpi"] as const).map((k) => {
        const s = board.ranks.sources[k];
        return (
          <div class="src-row">
            <span>{NAMES[k]}</span>
            <span class="s">
              {s?.count ? (
                <>
                  {s.count} teams · {ago(s.updated)}
                  {s.via === "pasted" ? " · pasted" : ""}
                </>
              ) : (
                <span class="red">missing</span>
              )}
              {s?.error && k !== "kp" ? <div class="red">{s.error}</div> : null}
            </span>
          </div>
        );
      })}
      <button class="secondary" style="margin-top:10px" disabled={!!busy} onClick={refresh}>
        {busy === "refresh" ? "Refreshing…" : "Refresh rankings now"}
      </button>

      <div class="section-title" style="margin-top:18px">Import KenPom</div>
      <p class="help">
        KenPom blocks automated access. Open kenpom.com, select the ratings table from “1” down to the last team, copy, and paste
        it here. Rankings refresh daily, so paste again whenever you want fresher KenPom numbers.
      </p>
      <textarea
        class="paste"
        placeholder="1  Houston  B12  8-0  +32.5 …"
        value={text}
        onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
      />
      <button class="primary" style="margin-top:10px" disabled={!text.trim() || !!busy} onClick={importKp}>
        {busy === "kp" ? "Importing…" : "Import KenPom table"}
      </button>
      {msg && (
        <div class={`msg ${msg.ok ? "ok" : "err"}`} style="margin-top:12px">
          {msg.text}
        </div>
      )}
    </Sheet>
  );
}
