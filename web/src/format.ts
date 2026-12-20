export const cents = (v: number | null | undefined) => (v === null || v === undefined ? "—" : `${fmtNum(v)}¢`);

function fmtNum(v: number) {
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}

export const usd = (v: number | null | undefined) =>
  v === null || v === undefined
    ? "—"
    : v.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const compactNum = (v: number) =>
  v >= 1_000_000 ? `${(v / 1_000_000).toFixed(1)}M` : v >= 1000 ? `${Math.round(v / 1000)}K` : String(Math.round(v));

const timeFmt = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
export const tipTime = (iso: string | null) => (iso ? timeFmt.format(new Date(iso)) : "TBD");

export const rank = (v: number | undefined | null) => (v === undefined || v === null ? "—" : String(v));

export const pct = (v: number | undefined) => (v === undefined || Number.isNaN(v) ? "—" : `${Math.round(v)}%`);

/**
 * Tennis round, shortened so it fits ahead of the tournament name: "Round of N" -> RN,
 * Quarterfinal -> QF, Semifinal -> SF. Others (Final included) are shown as Kalshi sends them.
 */
const ROUND_ABBR: Record<string, string> = { quarterfinal: "QF", semifinal: "SF" };
export const roundLabel = (round: string) => {
  const r = round.trim();
  const of = r.match(/^round of (\d+)$/i);
  if (of) return `R${of[1]}`;
  return ROUND_ABBR[r.toLowerCase().replace(/s$/, "")] ?? r;
};
