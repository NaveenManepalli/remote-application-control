/**
 * finder.ts — resolves this account's CURRENT relay URL from the fixed Cloudflare
 * Worker "finder", so the app needs no manually-entered Relay base URL.
 *
 * The machine (VS Code extension) publishes its current tunnel URL to the finder on
 * each start; here the phone looks it up after Google sign-in. The finder URL is
 * fixed forever (baked in); only the relay URL behind it changes.
 */

/** The account's fixed finder Worker (a *.workers.dev URL never changes). */
export const FINDER_URL = 
  process.env.EXPO_PUBLIC_FINDER_URL ?? "https://rac-finder.YOUR-SUBDOMAIN.workers.dev";

/** Decode a JWT ID token's `email` claim for DISPLAY only (the relay does real verification). */
export function decodeEmailFromIdToken(idToken: string): string | undefined {
  try {
    const part = idToken.split(".")[1];
    if (!part) return undefined;
    let b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    b64 += "=".repeat((4 - (b64.length % 4)) % 4);
    // atob exists in React Native (Hermes) and on web (react-native-web).
    const json = typeof atob === "function" ? atob(b64) : "";
    const claims = JSON.parse(json) as { email?: unknown };
    return typeof claims.email === "string" ? claims.email : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Look up this account's current relay URL via the finder, authenticated by the
 * Google ID token. Throws with a friendly message when no machine is registered yet
 * (the desktop extension hasn't signed in / published), or on any finder error.
 */
export async function resolveRelayUrl(idToken: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(`${FINDER_URL}/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ idToken }),
    });
  } catch (err) {
    throw new Error(`could not reach the finder service: ${(err as Error)?.message ?? String(err)}`);
  }
  const body = (await res.json().catch(() => ({}))) as { relayUrl?: string; error?: string };
  if (res.status === 404) {
    throw new Error(
      "No machine found for your account yet. On your computer, open VS Code → Start → Sign in with Google (same account), then try again.",
    );
  }
  if (!res.ok || typeof body.relayUrl !== "string") {
    throw new Error(body.error ?? `finder error (HTTP ${res.status})`);
  }
  return body.relayUrl;
}
