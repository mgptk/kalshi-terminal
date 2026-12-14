// The live feed's Durable Object: one per account (named "feed"). It holds the devices'
// WebSockets and one signed WebSocket to Kalshi; FeedHub has the logic.
import { DurableObject } from "cloudflare:workers";
import { FeedHub, type KalshiSocket } from "./feedHub.ts";
import { isTradedTicker, kalshiAuthHeaders, PROD_WS } from "./kalshi.ts";
import type { Env } from "./util.ts";

const MAX_CLIENT_MESSAGE = 16_000;

export class Feed extends DurableObject<Env> {
  private hub: FeedHub;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.hub = new FeedHub({
      connect: () => this.connectKalshi(),
      now: () => Date.now(),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      allowed: isTradedTicker,
      log: (msg) => console.log(`feed: ${msg}`),
    });
  }

  /** A device connecting (the Worker has already checked Access and the request's origin). */
  async fetch(req: Request): Promise<Response> {
    if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    const id = this.hub.addClient(server);
    server.addEventListener("message", (e) => {
      if (typeof e.data === "string" && e.data.length <= MAX_CLIENT_MESSAGE) this.hub.clientMessage(id, e.data);
    });
    const gone = () => this.hub.removeClient(id);
    server.addEventListener("close", gone);
    server.addEventListener("error", gone);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Open Kalshi's WebSocket, signed like a REST request (GET + the WebSocket path). */
  private async connectKalshi(): Promise<KalshiSocket> {
    const url = new URL(PROD_WS);
    const auth = await kalshiAuthHeaders(this.env, "GET", url.pathname);
    const res = await fetch(url.toString(), { headers: { Upgrade: "websocket", ...auth } });
    const ws = res.webSocket;
    if (!ws) {
      const body = (await res.text().catch(() => "")).slice(0, 120);
      throw new Error(`Kalshi refused the connection (${res.status}${body ? `: ${body}` : ""})`);
    }
    ws.accept();
    const decoder = new TextDecoder();
    ws.addEventListener("message", (e) => {
      if (typeof e.data === "string") this.hub.kalshiMessage(e.data, ws);
      else if (e.data instanceof ArrayBuffer) this.hub.kalshiMessage(decoder.decode(e.data), ws);
    });
    ws.addEventListener("close", (e) => this.hub.kalshiClosed(`closed (${e.code}${e.reason ? ` ${e.reason}` : ""})`, ws));
    ws.addEventListener("error", () => this.hub.kalshiClosed("connection error", ws));
    return ws;
  }
}
