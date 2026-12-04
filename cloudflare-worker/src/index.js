/**
 * rac-finder — a tiny Cloudflare Worker that removes the "Relay base URL" field.
 *
 * The problem it solves: the free Cloudflare *quick* tunnel gives the relay a NEW
 * URL every restart, so the app can't have a fixed relay address baked in. This
 * Worker IS the fixed address (its `*.workers.dev` URL never changes). It maps a
 * Google account → that account's CURRENT relay URL:
 *
 *   • Machine (VS Code extension) POSTs /publish { idToken, relayUrl } on each start.
 *   • Phone (app) POSTs /resolve { idToken } after Sign in with Google → gets relayUrl.
 *
 * The Google ID token IS the auth: only a valid token for a given account can
 * publish or resolve that account's URL (verified against Google + our client IDs).
 * State lives in Workers KV (binding `RELAYS`), keyed by the account's `sub`.
 *
 * Deploy: see cloudflare-worker/README.md. No domain, no card — free tier.
 */

const TOKENINFO_URL = "https://oauth2.googleapis.com/tokeninfo?id_token=";
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, GET, OPTIONS",
  "access-control-allow-headers": "content-type",
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", ...CORS },
  });
}

/** Verify a Google ID token via tokeninfo; return its `sub` if valid for one of our client IDs, else null. */
async function verifyGoogleSub(idToken, allowedAudiences) {
  if (typeof idToken !== "string" || idToken.length === 0) return null;
  let claims;
  try {
    const res = await fetch(TOKENINFO_URL + encodeURIComponent(idToken));
    if (!res.ok) return null;
    claims = await res.json();
  } catch {
    return null;
  }
  if (!claims || claims.error !== undefined) return null;
  if (claims.iss !== "accounts.google.com" && claims.iss !== "https://accounts.google.com") return null;
  if (!allowedAudiences.includes(claims.aud)) return null;
  const exp = Number(claims.exp);
  if (!Number.isFinite(exp) || exp * 1000 <= Date.now()) return null;
  if (typeof claims.sub !== "string" || claims.sub.length === 0) return null;
  return claims.sub;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (request.method === "GET" && url.pathname === "/") {
      return json({ ok: true, name: "rac-finder" });
    }

    const audiences = String(env.GOOGLE_CLIENT_IDS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (audiences.length === 0) return json({ error: "finder not configured: set GOOGLE_CLIENT_IDS" }, 501);

    if (request.method === "POST" && (url.pathname === "/publish" || url.pathname === "/resolve")) {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "invalid JSON body" }, 400);
      }
      const sub = await verifyGoogleSub(body.idToken, audiences);
      if (sub === null) return json({ error: "invalid or unverified Google ID token" }, 401);

      if (url.pathname === "/publish") {
        const relayUrl = body.relayUrl;
        if (typeof relayUrl !== "string" || !/^https?:\/\/.+/.test(relayUrl)) {
          return json({ error: "relayUrl (http/https) is required" }, 400);
        }
        await env.RELAYS.put(
          `relay:${sub}`,
          JSON.stringify({ relayUrl, updatedAt: new Date().toISOString() }),
          { expirationTtl: 60 * 60 * 24 * 7 }, // 7 days — a stale machine's URL self-expires
        );
        return json({ ok: true });
      }

      // /resolve
      const stored = await env.RELAYS.get(`relay:${sub}`);
      if (stored === null) return json({ error: "no machine registered for this account yet" }, 404);
      return json(JSON.parse(stored));
    }

    return json({ error: "not found" }, 404);
  },
};
