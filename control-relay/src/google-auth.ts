/**
 * google-auth.ts — verify a Google Sign-In **ID token** and extract the identity.
 *
 * Used by the `POST /auth/google*` endpoints (P-B): the phone (native SDK) and the
 * VS Code extension (desktop loopback) each obtain a Google ID token and send it
 * here; the relay verifies it and maps it to an account. This avoids any fixed
 * relay redirect URL — important because the Cloudflare tunnel URL changes.
 *
 * Verification uses Google's `tokeninfo` endpoint (Google validates the signature +
 * expiry); we then enforce `iss`, `aud` (must be one of OUR client IDs), freshness,
 * and a verified email. The pure {@link validateGoogleClaims} is unit-tested; the
 * network fetch is a thin wrapper around it.
 */

/** The verified identity carried by a Google ID token. */
export interface GoogleIdentity {
  /** Stable Google account id (`sub`) — the identity key. */
  sub: string;
  /** Verified email address. */
  email: string;
  /** Display name, when present. */
  name?: string;
}

/** Raw claims as returned by Google's tokeninfo endpoint (subset we use). */
export interface GoogleTokenClaims {
  iss?: string;
  aud?: string;
  sub?: string;
  email?: string;
  email_verified?: string | boolean;
  exp?: string | number;
  name?: string;
  error?: string;
  error_description?: string;
}

export class GoogleAuthError extends Error {
  readonly code: string;
  constructor(message: string, code = "google_auth_invalid") {
    super(message);
    this.name = "GoogleAuthError";
    this.code = code;
  }
}

const VALID_ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);
const TOKENINFO_URL = "https://oauth2.googleapis.com/tokeninfo";

/**
 * Validate decoded Google claims against OUR allowed audiences. Pure + deterministic
 * (`nowMs` injectable). Throws {@link GoogleAuthError} on any failure; returns the
 * {@link GoogleIdentity} on success.
 */
export function validateGoogleClaims(
  claims: GoogleTokenClaims,
  allowedAudiences: string[],
  nowMs: number = Date.now(),
): GoogleIdentity {
  if (claims.error) {
    throw new GoogleAuthError(`google rejected the token: ${claims.error}`);
  }
  if (claims.iss === undefined || !VALID_ISSUERS.has(claims.iss)) {
    throw new GoogleAuthError(`unexpected issuer: ${claims.iss ?? "(none)"}`);
  }
  if (allowedAudiences.length === 0) {
    throw new GoogleAuthError("google sign-in is not configured on this relay", "google_not_configured");
  }
  if (claims.aud === undefined || !allowedAudiences.includes(claims.aud)) {
    // aud must be one of OUR client IDs — a token minted for a different app is rejected.
    throw new GoogleAuthError("token audience is not this application");
  }
  const expSec = typeof claims.exp === "string" ? Number(claims.exp) : claims.exp;
  if (expSec === undefined || !Number.isFinite(expSec) || expSec * 1000 <= nowMs) {
    throw new GoogleAuthError("token is expired");
  }
  const verified = claims.email_verified === true || claims.email_verified === "true";
  if (!verified) {
    throw new GoogleAuthError("email is not verified");
  }
  if (typeof claims.sub !== "string" || claims.sub.length === 0) {
    throw new GoogleAuthError("token is missing a subject (sub)");
  }
  if (typeof claims.email !== "string" || claims.email.length === 0) {
    throw new GoogleAuthError("token is missing an email");
  }
  return { sub: claims.sub, email: claims.email, name: typeof claims.name === "string" ? claims.name : undefined };
}

/**
 * Verify a Google ID token over the network (Google's tokeninfo endpoint validates
 * the signature + expiry), then enforce OUR audience/issuer/freshness/email checks.
 * Returns the {@link GoogleIdentity}; throws {@link GoogleAuthError} on any failure.
 */
export async function verifyGoogleIdToken(
  idToken: string,
  allowedAudiences: string[],
  nowMs: number = Date.now(),
): Promise<GoogleIdentity> {
  if (typeof idToken !== "string" || idToken.length === 0) {
    throw new GoogleAuthError("missing id token", "google_auth_invalid");
  }
  let res: Response;
  try {
    res = await fetch(`${TOKENINFO_URL}?id_token=${encodeURIComponent(idToken)}`, {
      method: "GET",
      headers: { accept: "application/json" },
    });
  } catch (err) {
    throw new GoogleAuthError(
      `could not reach Google to verify the token: ${(err as Error)?.message ?? String(err)}`,
      "google_unreachable",
    );
  }
  let claims: GoogleTokenClaims;
  try {
    claims = (await res.json()) as GoogleTokenClaims;
  } catch {
    throw new GoogleAuthError("google returned an unreadable response");
  }
  // A non-2xx (e.g. 400 for an invalid/expired token) still carries an `error` field
  // that validateGoogleClaims surfaces; if not, treat the HTTP failure as invalid.
  if (!res.ok && claims.error === undefined) {
    throw new GoogleAuthError(`google rejected the token (HTTP ${res.status})`);
  }
  return validateGoogleClaims(claims, allowedAudiences, nowMs);
}
