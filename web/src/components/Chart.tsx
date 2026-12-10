import { useEffect, useState } from "preact/hooks";
import type { ChartData } from "../../../shared/types.ts";
import { api } from "../api.ts";

const COLORS = ["#5aa9ff", "#2bd19b"];

/** Once a game has started, the chart begins this long before tip-off. */
const PRE_TIP_SEC = 15 * 60;

export function PriceChart(props: {
  eventTicker: string;
  tickers: [string, string];
  labels: [string, string];
  refreshKey: number;
  /** Game has started: show only from 15 minutes before tip-off. */
  started: boolean;
  /** Chart API path; defaults to basketball's. */
  path?: string;
}) {
  const [data, setData] = useState<ChartData | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api
      .chart(props.eventTicker, props.path)
      .then((d) => alive && (setData(d), setErr(null)))
      .catch((e) => alive && setErr(e.message));
    return () => {
      alive = false;
    };
  }, [props.eventTicker, props.refreshKey]);

  if (err) return <div class="muted" style="font-size:12px">Chart unavailable: {err}</div>;
  if (!data) return <div class="chart" />;

  const W = 300;
  const H = 110;
  const tipTs = data.tip ? Date.parse(data.tip) / 1000 : null;
  const from = props.started && tipTs ? tipTs - PRE_TIP_SEC : null;
  const series = Object.fromEntries(props.tickers.map((t) => [t, trimFrom(data.series[t] ?? [], from)]));
  const all = props.tickers.flatMap((t) => series[t]);
  if (all.length < 2) return <div class="muted" style="font-size:12px">Not enough trading yet for a chart.</div>;
  const t0 = from ?? Math.min(...all.map((p) => p[0]));
  // Just after tip there may be no in-game trades yet; still show the window up to tip.
  const t1 = Math.max(...all.map((p) => p[0]), from && tipTs ? tipTs + 60 : 0);
  const x = (t: number) => ((t - t0) / Math.max(1, t1 - t0)) * W;
  const y = (c: number) => H - (c / 100) * H;

  return (
    <div>
      <svg class="chart" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-label="Price history">
        {[25, 50, 75].map((g) => (
          <line x1="0" x2={W} y1={y(g)} y2={y(g)} stroke="#242932" stroke-width="1" vector-effect="non-scaling-stroke" />
        ))}
        {tipTs && tipTs > t0 && tipTs < t1 && (
          <line
            x1={x(tipTs)}
            x2={x(tipTs)}
            y1="0"
            y2={H}
            stroke="#8b929c"
            stroke-dasharray="3 3"
            stroke-width="1"
            vector-effect="non-scaling-stroke"
          />
        )}
        {props.tickers.map((t, i) => {
          const pts = series[t];
          if (!pts.length) return null;
          // Step line: price holds until the next trade.
          let d = `M${x(pts[0][0])},${y(pts[0][1])}`;
          for (let k = 1; k < pts.length; k++) d += `H${x(pts[k][0])}V${y(pts[k][1])}`;
          d += `H${W}`;
          return <path d={d} fill="none" stroke={COLORS[i]} stroke-width="2" vector-effect="non-scaling-stroke" />;
        })}
      </svg>
      <div class="chart-legend">
        {props.tickers.map((t, i) => (
          <span>
            <span class="swatch" style={{ background: COLORS[i] }} />
            {props.labels[i]}
          </span>
        ))}
        {tipTs && tipTs < t1 && <span>┆ {props.path ? "start" : "tip-off"}</span>}
        <span style="margin-left:auto">{from ? `from 15 min before ${props.path ? "start" : "tip"}` : "since open"} · 0–100¢</span>
      </div>
    </div>
  );
}

/**
 * Points from `from` on. The price in effect at `from` (the last trade before it)
 * becomes the first point, so the line starts at the left edge.
 */
function trimFrom(pts: [number, number][], from: number | null): [number, number][] {
  if (from === null) return pts;
  const i = pts.findIndex((p) => p[0] > from);
  const after = i === -1 ? [] : pts.slice(i);
  const before = i === -1 ? pts[pts.length - 1] : pts[i - 1];
  return before ? [[from, before[1]], ...after] : after;
}
