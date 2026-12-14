// The live feed's logic, kept free of Durable Object APIs so it can be tested under Node.
// One Kalshi WebSocket serves every connected device: it streams prices (`ticker`) for the
// union of the devices' markets, plus the account's fills and position changes.
import { type FeedServerMessage, parseSubscribe, priceFromKalshi, type FeedPrice } from "../shared/feed.ts";

/** A device's socket, as the hub needs it. */
export interface ClientSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** An open Kalshi WebSocket. The owner calls the hub's kalshi* methods for its events. */
export interface KalshiSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface HubDeps {
  /** Open a signed Kalshi WebSocket; resolves once open, rejects on a refused handshake. */
  connect(): Promise<KalshiSocket>;
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(t: unknown): void;
  /** Markets the app trades (others are ignored). */
  allowed(ticker: string): boolean;
  log?(msg: string): void;
}

/** Close the Kalshi connection this long after the last device leaves. */
export const IDLE_CLOSE_MS = 60_000;
/** Check the Kalshi connection this often; reconnect if a check goes unanswered. */
export const HEALTH_EVERY_MS = 30_000;
export const HEALTH_TIMEOUT_MS = 10_000;
const BACKOFF_MS = [1000, 2000, 5000, 10_000, 30_000];

type KalshiState = "idle" | "connecting" | "live" | "down";

export class FeedHub {
  private deps: HubDeps;
  private clients = new Map<number, { sock: ClientSocket; tickers: string[] }>();
  private nextClient = 1;

  private ws: KalshiSocket | null = null;
  private state: KalshiState = "idle";
  private lastError: string | undefined;
  private attempt = 0;
  private reconnectTimer: unknown = null;
  private idleTimer: unknown = null;
  private healthTimer: unknown = null;
  private healthDeadline: unknown = null;
  private lastMessageAt = 0;

  private nextId = 1;
  /** Price subscription: what we've asked Kalshi for, its id, and whether a subscribe is in flight. */
  private tickerSid: number | null = null;
  private tickerPendingId: number | null = null;
  private subscribed = new Set<string>();
  /** Latest price per market, so a device that (re)connects gets them at once. */
  private prices = new Map<string, FeedPrice>();

  constructor(deps: HubDeps) {
    this.deps = deps;
  }

  // ---- Devices ----------------------------------------------------------------

  addClient(sock: ClientSocket): number {
    const id = this.nextClient++;
    this.clients.set(id, { sock, tickers: [] });
    this.cancelIdle();
    this.sendTo(sock, this.statusMessage());
    this.ensureConnected();
    return id;
  }

  clientMessage(id: number, text: string): void {
    const c = this.clients.get(id);
    if (!c) return;
    const tickers = parseSubscribe(text, this.deps.allowed);
    if (!tickers) return;
    c.tickers = tickers;
    for (const k of tickers) {
      const p = this.prices.get(k);
      if (p) this.sendTo(c.sock, p);
    }
    this.syncTickers();
  }

  removeClient(id: number): void {
    if (!this.clients.delete(id)) return;
    this.syncTickers();
    if (!this.clients.size) {
      this.cancelIdle();
      this.idleTimer = this.deps.setTimer(() => {
        this.idleTimer = null;
        if (!this.clients.size) this.shutdown();
      }, IDLE_CLOSE_MS);
    }
  }

  /** Markets any device wants. */
  desired(): Set<string> {
    const s = new Set<string>();
    for (const c of this.clients.values()) for (const k of c.tickers) s.add(k);
    return s;
  }

  get kalshiState(): KalshiState {
    return this.state;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  // ---- Kalshi connection --------------------------------------------------------

  private ensureConnected(): void {
    if (this.ws || this.state === "connecting" || this.reconnectTimer) return;
    this.open();
  }

  private open(): void {
    this.setState("connecting");
    this.deps.connect().then(
      (ws) => {
        if (!this.clients.size) {
          ws.close(1000, "no devices");
          this.setState("idle");
          return;
        }
        this.ws = ws;
        this.attempt = 0;
        this.lastError = undefined;
        this.lastMessageAt = this.deps.now();
        this.tickerSid = null;
        this.tickerPendingId = null;
        this.subscribed.clear();
        // Fills and position changes for the whole account (no market filter).
        this.command("subscribe", { channels: ["fill"] });
        this.command("subscribe", { channels: ["market_positions"] });
        this.syncTickers();
        this.setState("live");
        this.scheduleHealth();
      },
      (e) => this.lost(`connect failed: ${errText(e)}`),
    );
  }

  /** The owner calls this for each text message from Kalshi (`from`: the socket it came on). */
  kalshiMessage(text: string, from?: KalshiSocket): void {
    if (from && from !== this.ws) return; // a socket we've already given up on
    this.lastMessageAt = this.deps.now();
    if (this.healthDeadline) {
      this.deps.clearTimer(this.healthDeadline);
      this.healthDeadline = null;
    }
    let m: any;
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    switch (m?.type) {
      case "ticker": {
        const p = priceFromKalshi(m.msg);
        if (!p || !this.subscribed.has(p.k)) return;
        const prev = this.prices.get(p.k);
        if (prev && prev.ts > p.ts) return;
        this.prices.set(p.k, p);
        for (const c of this.clients.values()) if (c.tickers.includes(p.k)) this.sendTo(c.sock, p);
        return;
      }
      case "fill":
      case "market_positions": {
        const k = m.msg?.market_ticker;
        if (typeof k === "string" && this.deps.allowed(k)) this.broadcast({ t: "pf", k });
        return;
      }
      case "subscribed":
        if (m.msg?.channel === "ticker" && m.id === this.tickerPendingId) {
          this.tickerSid = Number(m.msg.sid);
          this.tickerPendingId = null;
          this.syncTickers();
        }
        return;
      case "error":
        this.deps.log?.(`kalshi error ${JSON.stringify(m.msg ?? m).slice(0, 200)}`);
        if (m.id != null && m.id === this.tickerPendingId) {
          // The price subscription failed; start over on the next change or reconnect.
          this.tickerPendingId = null;
          this.tickerSid = null;
          this.subscribed.clear();
          this.lastError = String(m.msg?.msg ?? "subscribe failed");
          this.broadcast(this.statusMessage());
        }
        return;
    }
  }

  /** The owner calls this when the Kalshi socket closes or errors. */
  kalshiClosed(reason: string, from?: KalshiSocket): void {
    if (!this.ws || (from && from !== this.ws)) return; // late news from a replaced socket

    this.ws = null;
    this.lost(reason);
  }

  private lost(reason: string): void {
    this.stopHealth();
    this.ws = null;
    this.tickerSid = null;
    this.tickerPendingId = null;
    this.subscribed.clear();
    this.prices.clear(); // changes during the gap were missed
    this.lastError = reason;
    this.deps.log?.(`kalshi feed lost: ${reason}`);
    if (!this.clients.size) {
      this.setState("idle");
      return;
    }
    this.setState("down");
    const wait = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)];
    this.attempt++;
    this.reconnectTimer = this.deps.setTimer(() => {
      this.reconnectTimer = null;
      if (this.clients.size) this.open();
      else this.setState("idle");
    }, wait);
  }

  /** Close everything: no devices left. */
  private shutdown(): void {
    this.stopHealth();
    if (this.reconnectTimer) this.deps.clearTimer(this.reconnectTimer);
    this.reconnectTimer = null;
    const ws = this.ws;
    this.ws = null;
    this.tickerSid = null;
    this.tickerPendingId = null;
    this.subscribed.clear();
    this.prices.clear();
    this.setState("idle");
    try {
      ws?.close(1000, "no devices");
    } catch {
      /* already closed */
    }
  }

  /**
   * Bring Kalshi's price subscription in line with what devices want. Kalshi treats a
   * subscription with no markets as "all markets", so emptying it is an unsubscribe, and
   * markets are added before any are removed.
   */
  private syncTickers(): void {
    if (!this.ws || this.tickerPendingId !== null) return;
    const want = this.desired();
    if (this.tickerSid === null) {
      if (!want.size) return;
      this.subscribed = new Set(want);
      this.tickerPendingId = this.command("subscribe", { channels: ["ticker"], market_tickers: [...want].sort() });
      return;
    }
    if (!want.size) {
      this.command("unsubscribe", { sids: [this.tickerSid] });
      this.tickerSid = null;
      this.subscribed.clear();
      this.prices.clear();
      return;
    }
    const add = [...want].filter((k) => !this.subscribed.has(k)).sort();
    const del = [...this.subscribed].filter((k) => !want.has(k)).sort();
    if (add.length) this.command("update_subscription", { sids: [this.tickerSid], market_tickers: add, action: "add_markets" });
    if (del.length) this.command("update_subscription", { sids: [this.tickerSid], market_tickers: del, action: "delete_markets" });
    this.subscribed = new Set(want);
    for (const k of del) this.prices.delete(k);
  }

  private command(cmd: string, params?: unknown): number {
    const id = this.nextId++;
    this.ws?.send(JSON.stringify(params === undefined ? { id, cmd } : { id, cmd, params }));
    return id;
  }

  // ---- Health check ---------------------------------------------------------------

  private scheduleHealth(): void {
    this.stopHealth();
    this.healthTimer = this.deps.setTimer(() => this.healthCheck(), HEALTH_EVERY_MS);
  }

  private healthCheck(): void {
    this.healthTimer = null;
    if (!this.ws) return;
    // Quiet markets send nothing, so ask for something; any message counts as an answer.
    if (this.deps.now() - this.lastMessageAt >= HEALTH_EVERY_MS - 1000) {
      this.command("list_subscriptions");
      this.healthDeadline = this.deps.setTimer(() => {
        this.healthDeadline = null;
        const ws = this.ws;
        if (!ws) return;
        this.ws = null;
        try {
          ws.close(4000, "health check timed out");
        } catch {
          /* already closed */
        }
        this.lost("no answer from Kalshi");
      }, HEALTH_TIMEOUT_MS);
    }
    this.healthTimer = this.deps.setTimer(() => this.healthCheck(), HEALTH_EVERY_MS);
  }

  private stopHealth(): void {
    if (this.healthTimer) this.deps.clearTimer(this.healthTimer);
    if (this.healthDeadline) this.deps.clearTimer(this.healthDeadline);
    this.healthTimer = this.healthDeadline = null;
  }

  private cancelIdle(): void {
    if (this.idleTimer) this.deps.clearTimer(this.idleTimer);
    this.idleTimer = null;
  }

  // ---- Sending ----------------------------------------------------------------------

  private setState(s: KalshiState): void {
    if (s === this.state) return;
    this.state = s;
    this.broadcast(this.statusMessage());
  }

  private statusMessage(): FeedServerMessage {
    const kalshi = this.state === "live" ? "live" : this.state === "down" ? "down" : "connecting";
    return kalshi === "live" ? { t: "status", kalshi } : { t: "status", kalshi, ...(this.lastError ? { error: this.lastError } : {}) };
  }

  private broadcast(m: FeedServerMessage): void {
    for (const c of this.clients.values()) this.sendTo(c.sock, m);
  }

  private sendTo(sock: ClientSocket, m: FeedServerMessage): void {
    try {
      sock.send(JSON.stringify(m));
    } catch {
      /* the device went away; its close event removes it */
    }
  }
}

const errText = (e: unknown) => String((e as any)?.message ?? e).slice(0, 160);
