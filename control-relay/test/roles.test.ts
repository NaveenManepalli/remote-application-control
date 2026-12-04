/**
 * roles.test.ts — the TEAMS / ROLES layer of the {@link AuthService}
 * (src/auth.ts) over an in-memory {@link SqliteStorage}.
 *
 * This suite proves the role/tenancy contract the client gateway relies on to
 * gate its team + secret endpoints, WITHOUT breaking the single-ADMIN_TOKEN
 * world:
 *   - `roleAtLeast` totally orders owner > admin > member,
 *   - `bootstrapTeam` creates a team + an OWNER token scoped to it,
 *   - `mintTeamToken` issues member/admin tokens in an existing team,
 *   - `verifyClientToken` resolves a token to the right `{ teamId, role }`,
 *   - a LEGACY (no team/role) token resolves to the DEFAULT team as an `owner`,
 *     so pre-team deployments keep full access (back-compat).
 *
 * Every test opens a fresh `":memory:"` store (isolated) and closes it in a
 * `finally`. `nowMs` is passed explicitly where minting is time-sensitive.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import { SqliteStorage, DEFAULT_TEAM_ID } from "../src/db.js";
import { AuthService, roleAtLeast, type Role } from "../src/auth.js";
import { loadConfig, type Config } from "../src/config.js";

/* -------------------------------------------------------------------------- */
/*  Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

/** A config with an explicit admin token + secrets key (no dev warnings). */
function testConfig(): Config {
  return loadConfig({
    RELAY_ADMIN_TOKEN: "admin-secret",
    RELAY_SECRETS_KEY: randomBytes(32).toString("hex"),
  });
}

/** A fresh AuthService over an isolated in-memory store. */
function authFixture(): { store: SqliteStorage; auth: AuthService } {
  const store = new SqliteStorage(":memory:");
  const auth = new AuthService(store, testConfig());
  return { store, auth };
}

/* -------------------------------------------------------------------------- */
/*  roleAtLeast — the total ordering owner > admin > member                    */
/* -------------------------------------------------------------------------- */

test("roleAtLeast: owner > admin > member (each role satisfies itself and below)", () => {
  const order: Role[] = ["owner", "admin", "member"];
  // Every role meets a requirement at its own rank or lower.
  for (let i = 0; i < order.length; i++) {
    for (let j = i; j < order.length; j++) {
      assert.equal(
        roleAtLeast(order[i], order[j]),
        true,
        `${order[i]} should satisfy ${order[j]}`,
      );
    }
  }
  // A lower role never satisfies a higher requirement.
  assert.equal(roleAtLeast("member", "admin"), false);
  assert.equal(roleAtLeast("member", "owner"), false);
  assert.equal(roleAtLeast("admin", "owner"), false);
});

/* -------------------------------------------------------------------------- */
/*  bootstrapTeam — new team + owner token                                     */
/* -------------------------------------------------------------------------- */

test("bootstrapTeam: creates a team + an owner token that verifies scoped to it", async () => {
  const { store, auth } = authFixture();
  try {
    const { teamId, ownerToken, userId } = await auth.bootstrapTeam({
      name: "Acme",
    });
    // A brand-new team id, distinct from the default team.
    assert.ok(teamId.startsWith("team_"));
    assert.notEqual(teamId, DEFAULT_TEAM_ID);
    assert.equal((await store.getTeam(teamId))?.name, "Acme");

    // The owner user was persisted with the owner role in the new team.
    const owner = await store.getUser(userId);
    assert.equal(owner?.role, "owner");
    assert.equal(owner?.teamId, teamId);

    // The returned owner token verifies as an owner of the new team.
    const id = await auth.verifyClientToken(ownerToken);
    assert.ok(id, "owner token verifies");
    assert.equal(id?.teamId, teamId);
    assert.equal(id?.role, "owner");
    assert.equal(id?.userId, userId);
  } finally {
    await store.close();
  }
});

/* -------------------------------------------------------------------------- */
/*  mintTeamToken — member/admin tokens in an existing team                    */
/* -------------------------------------------------------------------------- */

test("mintTeamToken: issues member AND admin tokens; verifyClientToken returns the right {teamId, role}", async () => {
  const { store, auth } = authFixture();
  try {
    const { teamId } = await auth.bootstrapTeam({ name: "Beta" });

    const member = await auth.mintTeamToken({ teamId, role: "member", label: "ci" });
    const admin = await auth.mintTeamToken({ teamId, role: "admin", label: "lead" });
    assert.equal(member.kind, "client");
    assert.equal(admin.kind, "client");

    const memberId = await auth.verifyClientToken(member.token);
    assert.equal(memberId?.teamId, teamId);
    assert.equal(memberId?.role, "member");
    assert.equal(memberId?.userId, undefined, "a team token is not bound to a user");

    const adminId = await auth.verifyClientToken(admin.token);
    assert.equal(adminId?.teamId, teamId);
    assert.equal(adminId?.role, "admin");

    // The two tokens are distinct identities in the SAME team.
    assert.notEqual(memberId?.tokenHash, adminId?.tokenHash);
  } finally {
    await store.close();
  }
});

/* -------------------------------------------------------------------------- */
/*  Back-compat — the /admin path + a legacy token → default team owner        */
/* -------------------------------------------------------------------------- */

test("mintClientToken: the /admin/client-tokens path mints an OWNER in the default team", async () => {
  const { store, auth } = authFixture();
  try {
    const { token } = await auth.mintClientToken("my phone");
    const id = await auth.verifyClientToken(token);
    assert.ok(id);
    assert.equal(id?.teamId, DEFAULT_TEAM_ID);
    assert.equal(id?.role, "owner");
  } finally {
    await store.close();
  }
});

test("verifyClientToken: a LEGACY (no team/role) token resolves to the default team + owner", async () => {
  const { store, auth } = authFixture();
  try {
    // Simulate a pre-team token: written straight to storage with no team/role.
    const plaintext = "legacy-plaintext-token";
    await store.createClientToken({
      tokenHash: store.hashToken(plaintext),
      createdAt: new Date().toISOString(),
    });

    const id = await auth.verifyClientToken(plaintext);
    assert.ok(id, "the legacy token still verifies");
    assert.equal(id?.teamId, DEFAULT_TEAM_ID, "no team → default team");
    assert.equal(id?.role, "owner", "no role → owner (full pre-team access)");

    // An unknown token is null (the boolean-friendly failure signal).
    assert.equal(await auth.verifyClientToken("nope"), null);
  } finally {
    await store.close();
  }
});
