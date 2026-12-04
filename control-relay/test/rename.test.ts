/**
 * rename.test.ts — HTTP-level coverage of `POST /projects/:id/rename`, the
 * relay-side project RENAME (a user-chosen DISPLAY name that overrides the
 * runner-announced `name` on the wire).
 *
 * Boots a real {@link RelayServer} on an ephemeral loopback port, seeds a
 * project directly into storage (rename needs no live runner), mints a client
 * token from the admin token, and drives the endpoint over `fetch`. Proves:
 *   - a rename returns the updated summary and `GET /projects/:id` reflects it,
 *   - the override SURVIVES a runner re-announce (which rewrites `name` only),
 *   - a blank name REVERTS to the runner-announced `name`,
 *   - a non-string `name` body is a 400, and an unknown id is a 404,
 *   - a caller from another TEAM cannot rename (team isolation).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";

import { loadConfig, type Config } from "../src/config.js";
import { SqliteStorage, DEFAULT_TEAM_ID } from "../src/db.js";
import { RelayServer } from "../src/server.js";

async function boot(): Promise<{
  server: RelayServer;
  storage: SqliteStorage;
  base: string;
  adminToken: string;
}> {
  const config: Config = { ...loadConfig({ RELAY_ADMIN_TOKEN: "admin-secret" }), port: 0 };
  const storage = new SqliteStorage(":memory:");
  const server = new RelayServer({ config, storage });
  await server.start();
  const addr = server.http.address() as AddressInfo;
  return { server, storage, base: `http://127.0.0.1:${addr.port}`, adminToken: config.adminToken };
}

async function api(
  base: string,
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any;
  try {
    parsed = text.length ? JSON.parse(text) : {};
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

/** Seed a project owned by `runnerId` in `teamId` (default team unless given). */
async function seedProject(
  storage: SqliteStorage,
  id: string,
  name: string,
  teamId: string = DEFAULT_TEAM_ID,
): Promise<void> {
  await storage.upsertRunner({
    id: `runner-${id}`,
    tokenHash: `hash-${id}`,
    name: `runner ${id}`,
    enrolledAt: new Date(0).toISOString(),
    teamId,
  });
  await storage.upsertProject({
    id,
    runnerId: `runner-${id}`,
    name,
    path: `/tmp/${id}`,
    status: "idle",
    createdAt: new Date(0).toISOString(),
    teamId,
  });
}

test("rename: overrides the wire name, survives re-announce, blank reverts", async () => {
  const { server, storage, base, adminToken } = await boot();
  try {
    await seedProject(storage, "p1", "runner-name");
    const mint = await api(base, "POST", "/admin/client-tokens", adminToken, { label: "test" });
    assert.ok(mint.status === 200 || mint.status === 201, `mint status ${mint.status}`);
    const clientToken: string = mint.body.token;

    // Rename → 200 with the updated summary; GET reflects it.
    const renamed = await api(base, "POST", "/projects/p1/rename", clientToken, { name: "My Cool App" });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.name, "My Cool App");
    const got = await api(base, "GET", "/projects/p1", clientToken);
    assert.equal(got.body.name, "My Cool App");

    // A runner RE-ANNOUNCE rewrites only the base `name`; the display override wins.
    await storage.upsertProject({
      id: "p1",
      runnerId: "runner-p1",
      name: "runner-name-CHANGED",
      path: "/tmp/p1",
      status: "idle",
      createdAt: new Date(0).toISOString(),
      teamId: DEFAULT_TEAM_ID,
    });
    const afterReannounce = await api(base, "GET", "/projects/p1", clientToken);
    assert.equal(afterReannounce.body.name, "My Cool App");

    // Blank name REVERTS to the (now changed) runner-announced name.
    const reverted = await api(base, "POST", "/projects/p1/rename", clientToken, { name: "   " });
    assert.equal(reverted.status, 200);
    assert.equal(reverted.body.name, "runner-name-CHANGED");
  } finally {
    await server.close();
    storage.close();
  }
});

test("rename: 400 on non-string name, 404 on unknown project", async () => {
  const { server, storage, base, adminToken } = await boot();
  try {
    await seedProject(storage, "p1", "runner-name");
    const mint = await api(base, "POST", "/admin/client-tokens", adminToken, {});
    const clientToken: string = mint.body.token;

    const badBody = await api(base, "POST", "/projects/p1/rename", clientToken, { name: 42 });
    assert.equal(badBody.status, 400);

    const unknown = await api(base, "POST", "/projects/does-not-exist/rename", clientToken, {
      name: "x",
    });
    // Unknown project is not in the caller's team → authorizeProject blocks first.
    assert.ok(unknown.status === 404 || unknown.status === 403);
  } finally {
    await server.close();
    storage.close();
  }
});

test("rename: a caller from another TEAM cannot rename (403, name unchanged)", async () => {
  const { server, storage, base, adminToken } = await boot();
  try {
    // The project belongs to a DIFFERENT team; the admin-minted client token is
    // scoped to the DEFAULT team, so authorizeProject must reject it.
    await seedProject(storage, "pOther", "other-team-name", "team-other");
    const mint = await api(base, "POST", "/admin/client-tokens", adminToken, {});
    const clientToken: string = mint.body.token;

    const attempt = await api(base, "POST", "/projects/pOther/rename", clientToken, {
      name: "hijacked",
    });
    assert.equal(attempt.status, 403);

    // The name is untouched in storage (no display override was written).
    const rec = await storage.getProject("pOther");
    assert.equal(rec?.displayName, undefined);
    assert.equal(rec?.name, "other-team-name");
  } finally {
    await server.close();
    storage.close();
  }
});
