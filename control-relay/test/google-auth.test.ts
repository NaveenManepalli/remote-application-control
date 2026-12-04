/**
 * google-auth.test.ts — the Google Sign-In foundation (P-B).
 *
 * Two layers:
 *   1. {@link validateGoogleClaims} — the pure ID-token claim validator (issuer,
 *      audience = one of OUR client ids, freshness, verified email).
 *   2. {@link AuthService} google mapping — a verified identity → an account:
 *      first sign-in creates a personal team+owner; the SAME Google `sub` resolves
 *      to the SAME account; a DIFFERENT `sub` gets its OWN team (tenant isolation).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import { validateGoogleClaims, GoogleAuthError, type GoogleIdentity } from "../src/google-auth.js";
import { SqliteStorage } from "../src/db.js";
import { AuthService } from "../src/auth.js";
import { loadConfig } from "../src/config.js";

/* -------------------------------------------------------------------------- */
/*  validateGoogleClaims (pure)                                                */
/* -------------------------------------------------------------------------- */

const AUD = ["web-client-id.apps.googleusercontent.com", "desktop-client-id.apps.googleusercontent.com"];
const NOW = 1_700_000_000_000; // fixed "now" (ms)
const FUTURE = Math.floor(NOW / 1000) + 3600; // exp 1h out (seconds)

function goodClaims(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: "accounts.google.com",
    aud: AUD[0],
    sub: "google-sub-123",
    email: "user@example.com",
    email_verified: true,
    exp: FUTURE,
    name: "Test User",
    ...over,
  };
}

test("validateGoogleClaims: accepts a valid token → identity", () => {
  const id = validateGoogleClaims(goodClaims(), AUD, NOW);
  assert.deepEqual(id, { sub: "google-sub-123", email: "user@example.com", name: "Test User" });
});

test("validateGoogleClaims: accepts the https issuer + string email_verified + string exp", () => {
  const id = validateGoogleClaims(
    goodClaims({ iss: "https://accounts.google.com", email_verified: "true", exp: String(FUTURE) }),
    AUD,
    NOW,
  );
  assert.equal(id.sub, "google-sub-123");
});

test("validateGoogleClaims: rejects wrong audience (token for another app)", () => {
  assert.throws(() => validateGoogleClaims(goodClaims({ aud: "someone-elses-id" }), AUD, NOW), GoogleAuthError);
});

test("validateGoogleClaims: rejects wrong issuer", () => {
  assert.throws(() => validateGoogleClaims(goodClaims({ iss: "evil.example.com" }), AUD, NOW), GoogleAuthError);
});

test("validateGoogleClaims: rejects an expired token", () => {
  assert.throws(() => validateGoogleClaims(goodClaims({ exp: Math.floor(NOW / 1000) - 10 }), AUD, NOW), GoogleAuthError);
});

test("validateGoogleClaims: rejects an unverified email", () => {
  assert.throws(() => validateGoogleClaims(goodClaims({ email_verified: false }), AUD, NOW), GoogleAuthError);
});

test("validateGoogleClaims: rejects a google error payload + missing sub", () => {
  assert.throws(() => validateGoogleClaims({ error: "invalid_token" }, AUD, NOW), GoogleAuthError);
  assert.throws(() => validateGoogleClaims(goodClaims({ sub: undefined }), AUD, NOW), GoogleAuthError);
});

test("validateGoogleClaims: rejects when no audiences are configured", () => {
  assert.throws(() => validateGoogleClaims(goodClaims(), [], NOW), GoogleAuthError);
});

/* -------------------------------------------------------------------------- */
/*  AuthService google mapping (over in-memory sqlite)                         */
/* -------------------------------------------------------------------------- */

async function authFixture(): Promise<{ store: SqliteStorage; auth: AuthService }> {
  const config = loadConfig({
    RELAY_ADMIN_TOKEN: "admin-secret",
    RELAY_SECRETS_KEY: randomBytes(32).toString("hex"),
    RELAY_GOOGLE_CLIENT_IDS: AUD.join(","),
  });
  const store = new SqliteStorage(":memory:");
  await store.init();
  return { store, auth: new AuthService(store, config) };
}

const ID_A: GoogleIdentity = { sub: "sub-A", email: "alice@example.com", name: "Alice" };
const ID_B: GoogleIdentity = { sub: "sub-B", email: "bob@example.com", name: "Bob" };

test("googleSignIn: first sign-in creates a personal team + owner, and the token resolves to it", async () => {
  const { store, auth } = await authFixture();
  try {
    const res = await auth.googleSignIn(ID_A);
    assert.ok(res.token.length > 0);
    const identity = await auth.verifyClientToken(res.token);
    assert.ok(identity);
    assert.equal(identity!.teamId, res.teamId);
    assert.equal(identity!.role, "owner");
    assert.equal(identity!.userId, res.userId);
    // The user is bound to the Google sub.
    const user = await store.getUserByGoogleSub("sub-A");
    assert.equal(user?.email, "alice@example.com");
    assert.equal(user?.teamId, res.teamId);
  } finally {
    store.close();
  }
});

test("googleSignIn: the SAME google sub resolves to the SAME account (no duplicate team)", async () => {
  const { store, auth } = await authFixture();
  try {
    const first = await auth.googleSignIn(ID_A);
    const second = await auth.googleSignIn(ID_A);
    assert.equal(second.teamId, first.teamId);
    assert.equal(second.userId, first.userId);
    assert.notEqual(second.token, first.token); // a fresh token each time, same account
  } finally {
    store.close();
  }
});

test("googleSignIn: DIFFERENT google subs get DIFFERENT teams (tenant isolation, point #4)", async () => {
  const { store, auth } = await authFixture();
  try {
    const a = await auth.googleSignIn(ID_A);
    const b = await auth.googleSignIn(ID_B);
    assert.notEqual(a.teamId, b.teamId);
    assert.notEqual(a.userId, b.userId);
    // Each token resolves only to its own team.
    assert.equal((await auth.verifyClientToken(a.token))!.teamId, a.teamId);
    assert.equal((await auth.verifyClientToken(b.token))!.teamId, b.teamId);
  } finally {
    store.close();
  }
});

test("resolveGoogleUser: converges on the winner when createUser races (M-1)", async () => {
  const { store, auth } = await authFixture();
  try {
    // The "winner" account already exists for this sub.
    const winnerTeam = "t-winner";
    await store.createTeam({ id: winnerTeam, name: "winner" });
    await store.createUser({
      id: "u-winner",
      teamId: winnerTeam,
      name: "Winner",
      role: "owner",
      googleSub: "sub-race",
      email: "race@example.com",
    });
    // Simulate the race window: our first probe doesn't see the winner yet, so we
    // take the create path — createUser then hits the unique google_sub index.
    let probes = 0;
    const realGet = store.getUserByGoogleSub.bind(store);
    (store as unknown as { getUserByGoogleSub: (s: string) => Promise<unknown> }).getUserByGoogleSub =
      async (sub: string) => {
        probes += 1;
        return probes === 1 ? undefined : realGet(sub);
      };

    const res = await auth.resolveGoogleUser({ sub: "sub-race", email: "race@example.com" });
    // Converged on the existing winner — NOT a new team, and no throw / no 500.
    assert.equal(res.teamId, winnerTeam);
    assert.equal(res.userId, "u-winner");
  } finally {
    store.close();
  }
});

test("googleEnroll: mints a one-time enrollment token scoped to the account's team", async () => {
  const { store, auth } = await authFixture();
  try {
    const signIn = await auth.googleSignIn(ID_A); // establish the account
    const enroll = await auth.googleEnroll(ID_A, "alice's laptop");
    assert.equal(enroll.teamId, signIn.teamId);
    assert.ok(enroll.enrollmentToken.length > 0);
    // The enrollment token consumes into a runner in that same team.
    const consumed = await auth.consumeEnrollmentToken(enroll.enrollmentToken);
    assert.equal(consumed.teamId, signIn.teamId);
  } finally {
    store.close();
  }
});
