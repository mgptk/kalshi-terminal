import { useEffect, useState } from "preact/hooks";
import type { TradeSide } from "../../../shared/types.ts";
import { api } from "../api.ts";
import { cents, usd } from "../format.ts";
import { CloseIcon, Sheet } from "./Sheet.tsx";

import { contractsFor, estimateFee, feeOptimizedDollars, maxOrderDollars } from "../../../shared/orderMath.ts";

// Each tap adds to the amount.
const QUICK = [10, 25, 100, 500];

/** Dollar amount as an input string without trailing zeros ("635", "12.5"). */
const fmtAmount = (n: number) => String(Math.round(n * 100) / 100);

export function TradeSheet(props: {
  /** The team or player being bought. */
  team: TradeSide;
  /** "Duke at UNC" / "Sinner vs Alcaraz" */
  matchup: string;
  maxDollars: number;
  /** Cash this order can use (on the market's exchange shard), or null if the portfolio hasn't loaded. */
  cash: number | null;
  /** All cash across Kalshi's shards, for the note when some of it is elsewhere. */
  totalCash?: number | null;
  kalshiEnv: string;
  onClose: () => void;
  onPlaced: () => void;
}) {
  const { team } = props;
  const ask = team.market?.yesAsk ?? 50;
  const [price, setPrice] = useState(String(Math.min(99, Math.max(1, Math.round(ask)))));
  const [amount, setAmount] = useState("");
  const [tif, setTif] = useState<"gtc" | "ioc">("ioc");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);

  const p = Number(price);
  const d = Number(amount);
  const priceOk = Number.isInteger(p) && p >= 1 && p <= 99;
  const overCap = props.maxDollars > 0 && d > props.maxDollars;
  const contracts = priceOk ? contractsFor(d, p) : 0;
  const cost = Math.round(contracts * p) / 100;
  const fee = priceOk ? estimateFee(contracts, p) : 0;
  const payout = contracts;
  const valid = priceOk && d > 0 && contracts >= 0.01 && !overCap;
  const opt = priceOk && contracts >= 0.01 ? feeOptimizedDollars(d, p, props.maxDollars, props.cash) : null;
  const canOptimize = !!opt && opt.added >= 0.01;

  // A confirm tap must follow within 4 seconds.
  useEffect(() => {
    if (!confirming) return;
    const t = setTimeout(() => setConfirming(false), 4000);
    return () => clearTimeout(t);
  }, [confirming]);
  useEffect(() => setConfirming(false), [price, amount, tif]);

  async function submit() {
    if (!valid || busy) return;
    if (!confirming) {
      setConfirming(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await api.order({ ticker: team.market!.ticker, priceCents: p, dollars: d, tif });
      const filledTxt = r.filled > 0 ? `Filled ${r.filled} @ ${cents(r.avgPriceCents)}` : "No fill yet";
      const restTxt =
        r.remaining > 0 ? (tif === "gtc" ? ` · ${r.remaining} resting at ${p}¢` : ` · ${r.remaining} cancelled`) : "";
      setResult(filledTxt + restTxt);
      setConfirming(false);
      props.onPlaced();
    } catch (e: any) {
      setError(e.message ?? String(e));
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  }

  const step = (delta: number) => setPrice(String(Math.min(99, Math.max(1, (priceOk ? p : Math.round(ask)) + delta))));

  return (
    <Sheet onClose={props.onClose}>
      <div class="sheet-head">
        {team.logo && <img class="logo" src={team.logo} alt="" />}
        <div style="min-width:0">
          <div class="sheet-title">Buy Yes · {team.name}</div>
          <div class="sheet-sub num">
            {props.matchup} · Ask {cents(team.market?.yesAsk)} · Bid{" "}
            {cents(team.market?.yesBid)}
            {props.kalshiEnv !== "prod" ? " · DEMO" : ""}
          </div>
        </div>
        <span class="spacer" />
        <button class="icon-btn" onClick={props.onClose} aria-label="Close">
          <CloseIcon />
        </button>
      </div>

      {result ? (
        <>
          <div class="msg ok num">{result}</div>
          <button class="secondary" onClick={props.onClose}>
            Done
          </button>
        </>
      ) : (
        <>
          <div class="field">
            <div class="field-label">
              <span>Limit price</span>
              <button class="green" onClick={() => setPrice(String(Math.round(ask)))}>
                Use ask {cents(team.market?.yesAsk)}
              </button>
            </div>
            <div class="stepper">
              <button onClick={() => step(-1)} aria-label="Lower price">
                −
              </button>
              <input
                class="num"
                inputMode="numeric"
                value={price}
                onInput={(e) => setPrice((e.target as HTMLInputElement).value.replace(/[^0-9]/g, ""))}
                aria-label="Limit price in cents"
              />
              <button onClick={() => step(1)} aria-label="Raise price">
                +
              </button>
            </div>
          </div>

          <div class="field">
            <div class="field-label">
              <span>Amount</span>
              <span>{props.maxDollars > 0 ? `max ${usd(props.maxDollars)}` : ""}</span>
            </div>
            <div class="stepper amount">
              <button class="side" disabled={!amount} onClick={() => setAmount("")}>
                Clear
              </button>
              {/* "$" sits right against the number; the input grows with what's typed. */}
              <label class="amount-mid num">
                <span class={amount ? "" : "placeholder"}>$</span>
                <input
                  class="num"
                  inputMode="decimal"
                  placeholder="0"
                  value={amount}
                  style={{ width: `calc(${Math.max(1, amount.length)}ch + 2px)` }}
                  onInput={(e) => setAmount((e.target as HTMLInputElement).value.replace(/[^0-9.]/g, ""))}
                  aria-label="Amount in dollars"
                />
              </label>
              <button
                class="side max"
                disabled={props.cash === null || !priceOk}
                onClick={() => setAmount(fmtAmount(maxOrderDollars(props.cash ?? 0, props.maxDollars, p)))}
              >
                MAX
              </button>
            </div>
            <div class="quick">
              {QUICK.map((q) => (
                <button onClick={() => setAmount(fmtAmount((Number(amount) || 0) + q))}>+${q}</button>
              ))}
            </div>
            {props.cash !== null && props.totalCash != null && props.totalCash - props.cash >= 0.01 && (
              <p class="help" style="margin-top:6px">
                {usd(props.cash)} of your {usd(props.totalCash)} cash is on this market’s Kalshi exchange shard, so that’s what MAX
                uses. Orders from here can’t move money between shards; transfer the rest at kalshi.com → Account → Exchange
                indexes.
              </p>
            )}
            <button class="optimize" disabled={!canOptimize} onClick={() => opt && setAmount(fmtAmount(opt.dollars))}>
              <span>Optimize Fees</span>
              <span class="hint num">
                {canOptimize
                  ? `+${opt!.added.toFixed(2)} contracts, same fee${opt!.limited ? " (to limit)" : ""}`
                  : opt?.limited
                    ? "At your cash / order limit"
                    : opt
                      ? "Already optimized"
                      : ""}
              </span>
            </button>
          </div>

          <div class="field">
            <div class="field-label">
              <span>Order type</span>
            </div>
            <div class="seg">
              <button class={tif === "gtc" ? "on" : ""} onClick={() => setTif("gtc")}>
                Good until cancelled
              </button>
              <button class={tif === "ioc" ? "on" : ""} onClick={() => setTif("ioc")}>
                Fill now or cancel
              </button>
            </div>
          </div>

          <div class="summary num">
            <span class="k">Contracts</span>
            <span class="v">{contracts ? contracts.toFixed(2) : "—"}</span>
            <span class="k">Max cost</span>
            <span class="v">{contracts ? usd(cost) : "—"}</span>
            <span class="k">Est. fee (if taker)</span>
            <span class="v">{contracts ? usd(fee) : "—"}</span>
            <span class="k">Payout if {team.name} wins</span>
            <span class="v green">{contracts ? usd(payout) : "—"}</span>
          </div>

          {overCap && <div class="msg err">Over your {usd(props.maxDollars)} order cap.</div>}
          {error && <div class="msg err">{error}</div>}

          <button class={`primary ${confirming ? "confirm" : ""}`} disabled={!valid || busy} onClick={submit}>
            {busy
              ? "Placing…"
              : confirming
                ? `Tap again to confirm ${usd(cost)}`
                : valid
                  ? `Buy ${team.abbr || team.name} Yes at ${p}¢`
                  : "Enter an amount"}
          </button>
        </>
      )}
    </Sheet>
  );
}
