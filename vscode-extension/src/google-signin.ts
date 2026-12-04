/**
 * google-signin.ts — the desktop "Sign in with Google" loopback flow (P-B).
 *
 * Runs the standard OAuth 2.0 Authorization Code + PKCE flow for a Google
 * "Desktop app" client: spin up a loopback HTTP server on 127.0.0.1:<random>,
 * open the system browser to Google's consent page, catch the redirect, and
 * exchange the code for an **ID token**. The caller (extension.ts) then posts that
 * ID token to the relay's `/auth/google/enroll` so the machine registers under the
 * signed-in Google account. Loopback + PKCE need NO fixed public redirect URL —
 * which is exactly why it works with the changing Cloudflare tunnel.
 *
 * The client id + secret come from the local `scripts/.google-oauth.json` (the
 * "secret" for an installed app is not truly confidential, and never leaves this
 * machine). Pure helpers (`pkce`, `buildAuthUrl`, `decodeEmail`) are exported for
 * testing / reuse.
 */

import * as http from "node:http";
import * as crypto from "node:crypto";
import type { AddressInfo } from "node:net";

export interface DesktopOAuthConfig {
  desktopClientId: string;
  desktopClientSecret: string;
}

const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const SIGN_IN_TIMEOUT_MS = 180_000;

function base64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Generate a PKCE verifier + its S256 challenge. */
export function pkce(): { verifier: string; challenge: string } {
  const verifier = base64url(crypto.randomBytes(32));
  const challenge = base64url(crypto.createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

/** Build the Google consent URL for the desktop client + loopback redirect. */
export function buildAuthUrl(
  clientId: string,
  redirectUri: string,
  challenge: string,
  state: string,
): string {
  const p = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    // offline + consent → Google returns a REFRESH TOKEN so the PC login is
    // remembered (silent reconnect on every Start, no repeated browser sign-in).
    access_type: "offline",
    prompt: "consent select_account",
  });
  return `${AUTH_ENDPOINT}?${p.toString()}`;
}

/** Decode a JWT ID token's payload for a DISPLAY-ONLY email (the relay does the real verification). */
export function decodeEmail(idToken: string): string | undefined {
  try {
    const payload = idToken.split(".")[1];
    if (!payload) return undefined;
    const json = Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    const claims = JSON.parse(json) as { email?: unknown };
    return typeof claims.email === "string" ? claims.email : undefined;
  } catch {
    return undefined;
  }
}

/** Wait for Google's loopback redirect and return the auth code (+ the exact redirect URI used). */
function captureLoopbackCode(
  clientId: string,
  challenge: string,
  state: string,
  openBrowser: (url: string) => Thenable<boolean> | Promise<boolean>,
): Promise<{ code: string; redirectUri: string }> {
  return new Promise((resolve, reject) => {
    let redirectUri = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        server.close();
      } catch {
        /* ignore */
      }
      fn();
    };

    const server = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname !== "/") {
        res.writeHead(404);
        res.end();
        return;
      }
      const err = u.searchParams.get("error");
      const code = u.searchParams.get("code");
      const st = u.searchParams.get("state");
      res.writeHead(200, { "content-type": "text/html" });
      if (err || code === null || st !== state) {
        res.end("<h2>Sign-in failed</h2><p>You can close this tab and try again in VS Code.</p>");
        finish(() =>
          reject(new Error(err ? `Google returned error: ${err}` : "sign-in was cancelled or the state did not match")),
        );
        return;
      }
      res.end("<h2>Signed in ✓</h2><p>You can close this tab and return to VS Code.</p>");
      finish(() => resolve({ code, redirectUri }));
    });

    server.on("error", (e) => finish(() => reject(e)));
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      redirectUri = `http://127.0.0.1:${port}`;
      void Promise.resolve(openBrowser(buildAuthUrl(clientId, redirectUri, challenge, state))).catch(() => {
        finish(() => reject(new Error("could not open the browser for Google sign-in")));
      });
    });
    timer = setTimeout(() => finish(() => reject(new Error("timed out waiting for Google sign-in (3 min)"))), SIGN_IN_TIMEOUT_MS);
  });
}

/** Exchange the auth code (with the PKCE verifier + client secret) for an ID + refresh token. */
async function exchangeCode(
  cfg: DesktopOAuthConfig,
  code: string,
  verifier: string,
  redirectUri: string,
): Promise<{ idToken: string; refreshToken?: string }> {
  const body = new URLSearchParams({
    client_id: cfg.desktopClientId,
    client_secret: cfg.desktopClientSecret,
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  });
  const res = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const json = (await res.json().catch(() => ({}))) as {
    id_token?: string;
    refresh_token?: string;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || typeof json.id_token !== "string") {
    throw new Error(`Google token exchange failed: ${json.error_description ?? json.error ?? `HTTP ${res.status}`}`);
  }
  return { idToken: json.id_token, refreshToken: json.refresh_token };
}

/**
 * Run the full desktop Google sign-in and return the ID token (+ a display email).
 * Throws on cancel / timeout / any OAuth failure.
 */
export async function signInWithGoogleDesktop(
  cfg: DesktopOAuthConfig,
  openBrowser: (url: string) => Thenable<boolean> | Promise<boolean>,
): Promise<{ idToken: string; email?: string; refreshToken?: string }> {
  const { verifier, challenge } = pkce();
  const state = base64url(crypto.randomBytes(16));
  const { code, redirectUri } = await captureLoopbackCode(cfg.desktopClientId, challenge, state, openBrowser);
  const { idToken, refreshToken } = await exchangeCode(cfg, code, verifier, redirectUri);
  return { idToken, email: decodeEmail(idToken), refreshToken };
}

/**
 * Silently mint a fresh ID token from a stored refresh token — no browser.
 * This is what makes the PC login "remembered": every Start refreshes without re-consent.
 * Returns undefined if the refresh token is revoked/expired (caller should prompt a fresh sign-in).
 */
export async function refreshIdToken(
  cfg: DesktopOAuthConfig,
  refreshToken: string,
): Promise<{ idToken: string; email?: string } | undefined> {
  const body = new URLSearchParams({
    client_id: cfg.desktopClientId,
    client_secret: cfg.desktopClientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
  const res = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const json = (await res.json().catch(() => ({}))) as { id_token?: string; error?: string };
  if (!res.ok || typeof json.id_token !== "string") return undefined;
  return { idToken: json.id_token, email: decodeEmail(json.id_token) };
}
