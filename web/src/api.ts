import type { Board, ChartData, LiveGame, PortfolioData, TennisBoard, TennisLive } from "../../shared/types.ts";

export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: "same-origin", ...init });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // Cloudflare Access login page or similar
    if (res.redirected || text.includes("cloudflareaccess")) throw new ApiError(401, "Session expired — reload to sign in");
  }
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`, data?.code);
  return data as T;
}

export const api = {
  board: () => call<Board>("/api/board"),
  live: (ids: string[], fast = false) => call<{ games: LiveGame[] }>(`/api/live?ids=${ids.join(",")}${fast ? "&fast=1" : ""}`),
  tennisLive: (milestoneIds: string[]) =>
    call<{ updated: string; live: TennisLive[] }>(`/api/tennis/live?ids=${milestoneIds.map(encodeURIComponent).join(",")}`),
  box: (espnId: string) => call<LiveGame>(`/api/box/${espnId}`),
  chart: (eventTicker: string, path = "/api/chart") => call<ChartData>(`${path}/${eventTicker}`),
  tennisBoard: () => call<TennisBoard>("/api/tennis/board"),
  tennisRefresh: () => call<{ sources: Record<string, any> }>("/api/tennis/refresh", { method: "POST" }),
  /** fresh: skip the server's short portfolio cache (after a fill). */
  portfolio: (fresh = false) => call<PortfolioData>(`/api/portfolio${fresh ? "?fresh=1" : ""}`),
  order: (body: { ticker: string; priceCents: number; dollars: number; tif: "gtc" | "ioc" }) =>
    call<{ orderId: string; requested: number; filled: number; remaining: number; avgPriceCents: number | null }>(
      "/api/order",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    ),
  cancel: (orderId: string, ticker: string) =>
    call(`/api/order/${encodeURIComponent(orderId)}?ticker=${encodeURIComponent(ticker)}`, { method: "DELETE" }),
  watch: (eventTicker: string, on: boolean) =>
    call<{ watchlist: string[] }>("/api/watchlist", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ eventTicker, on }),
    }),
  importKenpom: (text: string) =>
    call<{ ok: boolean; matched: number; unmatched: string[] }>("/api/kenpom", { method: "POST", body: text }),
  refresh: () => call<{ sources: Record<string, any>; resultDatesRemaining: number }>("/api/refresh", { method: "POST" }),
};
