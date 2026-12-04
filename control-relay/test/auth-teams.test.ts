/**
 * auth-teams.test.ts — the TEAMS / ROLES layer of the AuthService (src/auth.ts).
 *
 * Locks down the backward-compatible multi-tenancy core:
 *   - `roleAtLeast` ordering (owner > admin > member) + `resolveRole` fallback,
 *   - `mintClientToken` (the /admin/client-tokens path) mints an OWNER in the
 *     DEFAULT team, and a legacy token with no team/role verifies as an owner of
 *     the default team (single-ADMIN_TOKEN back-compat),
 *   - `bootstrapTeam` creates a team + owner user + owner token that verifies
 *     scoped to that team,
 *   - `mintTeamToken` mints a role-scoped token in an existing team,
 *   - the wired `SecretsCrypto` (encryptSecret / decryptSecret) round-trips.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import { SqliteStorage, DEFAULT_TEAM_ID } from "../src/db.js";
import { AuthService, roleAtLeast, resolveRole } from "../src/auth.js";
import { loadConfig } from "../src/config.js";

/** A config with explicit admin + secrets key so no dev warnings fire. */
function testConfig() {
  return loadConfig({
    RELAY_ADMIN_TOKEN: "admin-secret",
    RELAY_SECRETS_KEY: randomBytes(32).toString("hex"),
  });
}

function authFixture(): { store: SqliteStorage; auth: AuthService } {
  const store = new SqliteStorage(":memory:");
  const auth = new AuthService(store, testConfig());
  return { store, auth };
}

test("roleAtLeast: owner ≥ admin ≥ member; resolveRole falls back to owner", () => {
  assert.equal(roleAtLeast("owner", "member"), true);
  assert.equal(roleAtLeast("admin", "member"), true);
  assert.equal(roleAtLeast("member", "member"), true);
  assert.equal(roleAtLeast("member", "admin"), false);
  assert.equal(roleAtLeast("admin", "owner"), false);

  assert.equal(resolveRole("admin"), "admin");
  assert.equal(resolveRole(undefined), "owner", "legacy → owner");
  assert.equal(resolveRole("bogus"), "owner", "unknown → owner");
});

test("mintClientToken: admin path mints an OWNER in the default team", async () => {
  const { store, auth } = authFixture();
  try {
    const { token } = await auth.mintClientToken("my phone");
    const id = await auth.verifyClientToken(token);
    assert.ok(id);
    assert.equal(id?.teamId, DEFAULT_TEAM_ID);
    assert.equal(id?.role, "owner");
    assert.equal(id?.userId, undefined);
  } finally {
    await store.close();
  }
});

test("verifyClientToken: a LEGACY (no team/role) token maps to default team + owner", async () => {
  const { store, auth } = authFixture();
  try {
    // Simulate a pre-team token written straight to storage with no team/role.
    const plaintext = "legacy-plaintext-token";
    await store.createClientToken({
      tokenHash: store.hashToken(plaintext),
      createdAt: new Date().toISOString(),
    });
    const id = await auth.verifyClientToken(plaintext);
    assert.equal(id?.teamId, DEFAULT_TEAM_ID);
    assert.equal(id?.role, "owner");

    // A bad token still returns null.
    assert.equal(await auth.verifyClientToken("nope"), null);
  } finally {
    await store.close();
  }
});

test("bootstrapTeam: creates team + owner user + a scoped owner token", async () => {
  const { store, auth } = authFixture();
  try {
    const { teamId, ownerToken, userId } = await auth.bootstrapTeam({ name: "Acme" });
    assert.ok(teamId.startsWith("team_"));
    assert.notEqual(teamId, DEFAULT_TEAM_ID);

    // The team + owner user were persisted.
    assert.equal((await store.getTeam(teamId))?.name, "Acme");
    const owner = await store.getUser(userId);
    assert.equal(owner?.role, "owner");
    assert.equal(owner?.teamId, teamId);

    // The returned owner token verifies, scoped to the new team as owner.
    const id = await auth.verifyClientToken(ownerToken);
    assert.equal(id?.teamId, teamId);
    assert.equal(id?.role, "owner");
    assert.equal(id?.userId, userId);
  } finally {
    await store.close();
  }
});

test("mintTeamToken: mints a role-scoped token in an existing team", async () => {
  const { store, auth } = authFixture();
  try {
    const { teamId } = await auth.bootstrapTeam({ name: "Beta" });
    const { token } = await auth.mintTeamToken({ teamId, role: "member", label: "ci" });
    const id = await auth.verifyClientToken(token);
    assert.equal(id?.teamId, teamId);
    assert.equal(id?.role, "member");
    assert.equal(id?.userId, undefined);
  } finally {
    await store.close();
  }
});

test("AuthService secret crypto: encryptSecret → decryptSecret round-trips", async () => {
  const { store, auth } = authFixture();
  try {
    const blob = auth.encryptSecret("super-secret-value");
    assert.notEqual(blob, "super-secret-value");
    assert.equal(auth.decryptSecret(blob), "super-secret-value");
  } finally {
    await store.close();
  }
});
