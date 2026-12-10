// Pieces shared by basketball and tennis cards.
import { useState } from "preact/hooks";
import type { PortfolioData, TradeSide } from "../../../shared/types.ts";
import { cents } from "../format.ts";

export type Order = PortfolioData["restingOrders"][number];
export type Position = PortfolioData["positions"][number];

export function Star(props: { on: boolean; onToggle: () => void }) {
  return (
    <button
      class={`star ${props.on ? "on" : ""}`}
      aria-label={props.on ? "Remove from watchlist" : "Add to watchlist"}
      aria-pressed={props.on}
      onClick={props.onToggle}
    >
      <svg width="20" height="20" viewBox="0 0 24 24" stroke-width="1.8" stroke-linejoin="round">
        <path d="M12 3.2l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17.1 6.6 20l1-6.1L3.2 9.6l6.1-.9z" />
      </svg>
    </button>
  );
}

const fmtContracts = (n: number) => String(Math.round(Math.abs(n) * 100) / 100);

/** "{contracts} for {team} @ {avg}¢" */
export function PositionLine(props: { position: Position; sides: TradeSide[] }) {
  const p = props.position;
  const side = props.sides.find((t) => t.market?.ticker === p.ticker);
  const name = side?.name ?? p.ticker.split("-").pop();
  const avg = p.avgPriceCents === null ? "" : ` @ ${cents(p.avgPriceCents)}`;
  return (
    <div class="position-line num">
      {p.contracts > 0 ? `${fmtContracts(p.contracts)} for ${name}${avg}` : `${fmtContracts(p.contracts)} NO on ${name}${avg}`}
    </div>
  );
}

export function OrderPill(props: { order: Order; sides: TradeSide[]; onCancel: (o: Order) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const o = props.order;
  const side = props.sides.find((t) => t.market?.ticker === o.ticker);
  return (
    <div class="order-pill num">
      <span>
        Open order: {side?.abbr ?? ""} {o.side.toUpperCase()} {o.remaining.toFixed(2).replace(/\.00$/, "")} @ {cents(o.priceCents)}
        {o.filled > 0 ? ` (${o.filled} filled)` : ""}
      </span>
      <button
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await props.onCancel(o);
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? "…" : "Cancel"}
      </button>
    </div>
  );
}

export function ExpandButton(props: { open: boolean; onClick: () => void }) {
  return (
    <button class="expand-btn" aria-label={props.open ? "Hide details" : "Show details"} onClick={props.onClick}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
        <path d={props.open ? "M6 15l6-6 6 6" : "M6 9l6 6 6-6"} />
      </svg>
    </button>
  );
}
