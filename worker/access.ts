import { cached, clearCached, type Env, HttpError } from "./util.ts";

// Cloudflare Access puts a signed JWT on every request it lets through.
// We verify it here as well, so the Worker stays locked even if Access is
// switched off or the workers.dev URL is hit some other way.

export function accessConfigured(env: Env): boolean {
  return !!(env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD);
}

export function tradingStatus(env: Env): { enabled: boolean; reason?: string } {
  if (!env.KALSHI_KEY_ID || !env.KALSHI_PRIVATE_KEY) return { enabled: false, reason: "Kalshi API key not set" };
  if (!accessConfigured(env) && env.DEV_ALLOW_NO_ACCESS !== "true")
    return { enabled: false, reason: "Cloudflare Access not configured" };
  return { enabled: true };
}

/** The live price/position feed needs trading set up, production keys and the Durable Object. */
export function feedStatus(env: Env): { enabled: boolean; reason?: string } {
  const ts = tradingStatus(env);
  if (!ts.enabled) return ts;
  if ((env.LIVE_FEED ?? "").toLowerCase() === "off") return { enabled: false, reason: "Live feed turned off (LIVE_FEED)" };
  if (env.KALSHI_ENV !== "prod") return { enabled: false, reason: "Live feed needs production Kalshi keys" };
  if (!env.FEED_DO) return { enabled: false, reason: "Live feed not deployed" };
  return { enabled: true };
}

function teamOrigin(env: Env): string {
  const d = env.ACCESS_TEAM_DOMAIN.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return `https://${d.includes(".") ? d : `${d}.cloudflareaccess.com`}`;
}

function b64urlDecode(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

function getCerts(env: Env): Promise<Map<string, CryptoKey>> {
  return cached(`access:certs:${env.ACCESS_TEAM_DOMAIN}`, 3600_000, async () => {
    const res = await fetch(`${teamOrigin(env)}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new HttpError(503, "Could not load Cloudflare Access keys");
    const { keys } = (await res.json()) as { keys: (JsonWebKey & { kid: string })[] };
    const map = new Map<string, CryptoKey>();
    for (const k of keys) {
      map.set(
        k.kid,
        await crypto.subtle.importKey("jwk", k, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]),
      );
    }
    return map;
  });
}

function tokenFrom(req: Request): string | null {
  const h = req.headers.get("cf-access-jwt-assertion");
  if (h) return h;
  const cookie = req.headers.get("cookie") ?? "";
  const m = cookie.match(/(?:^|;\s*)CF_Authorization=([^;]+)/);
  return m ? m[1] : null;
}

/** Throws 401/403 unless the request carries a valid Access JWT for this app. */
export async function requireAccess(req: Request, env: Env): Promise<{ email?: string }> {
  if (!accessConfigured(env)) {
    if (env.DEV_ALLOW_NO_ACCESS === "true") return {};
    throw new HttpError(403, "Cloudflare Access is not configured", "access_not_configured");
  }
  const token = tokenFrom(req);
  if (!token) throw new HttpError(401, "Not signed in through Cloudflare Access", "no_access_token");
  const [h, p, s] = token.split(".");
  if (!h || !p || !s) throw new HttpError(401, "Malformed Access token");
  const header = JSON.parse(new TextDecoder().decode(b64urlDecode(h)));
  const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(p)));
  let certs = await getCerts(env);
  let key = certs.get(header.kid);
  if (!key) {
    // Keys rotate; refetch once.
    clearCached("access:certs:");
    certs = await getCerts(env);
    key = certs.get(header.kid);
  }
  if (!key || header.alg !== "RS256") throw new HttpError(401, "Unknown Access signing key");
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlDecode(s), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) throw new HttpError(401, "Bad Access token signature");
  const now = Date.now() / 1000;
  if (typeof payload.exp === "number" && payload.exp < now) throw new HttpError(401, "Access token expired");
  if (typeof payload.nbf === "number" && payload.nbf > now + 60) throw new HttpError(401, "Access token not yet valid");
  const aud: string[] = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(env.ACCESS_AUD)) throw new HttpError(403, "Access token is for a different app");
  if (payload.iss && payload.iss !== teamOrigin(env)) throw new HttpError(403, "Access token from a different team");
  return { email: payload.email };
}
