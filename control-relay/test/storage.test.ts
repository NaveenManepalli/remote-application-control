/**
 * storage.test.ts — persistence tests for the relay's default storage engine
 * (`SqliteStorage`, src/db.ts) and the {@link EventStore} replay layer built on
 * it (src/eventstore.ts).
 *
 * Every test opens a FRESH `":memory:"` database (fully isolated, nothing to
 * clean up) and closes it in a `finally`. One dedicated test also exercises the
 * real FILE path (mkdir + WAL sidecars) and removes its temp directory
 * afterwards, proving the on-disk lifecycle works and cleans up.
 *
 * What is locked down here:
 *   - client-token hash create + verify (and that a WRONG token fails), plus
 *     revoke + expiry,
 *   - one-time enrollment-token consume (a SECOND consume fails), plus expiry,
 *   - project upsert + list + runner binding (the FK to the owning runner),
 *   - event append (idempotent on (runId, seq)) + EventStore.readRun replay
 *     (the `sinceSeq` window + the `nextSeq` cursor),
 *   - permission-request create + resolve (pending → resolved is one-way).
 *
 * Time-sensitive calls take an explicit `nowMs` so expiry is deterministic —
 * no reliance on the wall clock.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SqliteStorage, DEFAULT_TEAM_ID } from "../src/db.js";
import { EventStore } from "../src/eventstore.js";
import { PROTOCOL_VERSION, type RunnerEvent } from "../src/protocol.js";

/* -------------------------------------------------------------------------- */
/*  Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

/** A fresh, isolated in-memory store. Close it in a `finally`. */
function memStore(): SqliteStorage {
  return new SqliteStorage(":memory:");
}

/** A fixed epoch base so ISO timestamps in fixtures are deterministic. */
const T0 = Date.parse("2026-07-04T16:00:00.000Z");
const iso = (offsetMs = 0): string => new Date(T0 + offsetMs).toISOString();

/** Seed (and return the id of) a runner row so FK-bound projects can be written. */
async function seedRunner(store: SqliteStorage, id = "runner-1"): Promise<string> {
  await store.upsertRunner({
    id,
    name: `name-${id}`,
    tokenHash: store.hashToken(`runner-token-${id}`),
    enrolledAt: iso(),
    lastSeen: iso(),
  });
  return id;
}

/** A well-enveloped event (valid per RunnerEventSchema so readback keeps it). */
function evt(
  projectId: string,
  runId: string,
  seq: number,
  type = "assistant.message",
): RunnerEvent {
  return {
    v: PROTOCOL_VERSION,
    seq,
    ts: iso(seq * 1000),
    projectId,
    runId,
    type,
    text: `event ${seq}`,
  };
}

/* -------------------------------------------------------------------------- */
/*  Client tokens — create + verify (+ wrong token, revoke, expiry)           */
/* -------------------------------------------------------------------------- */

test("client token: create + verify by hash; a wrong token does not verify", async () => {
  const store = memStore();
  try {
    const token = "client-token-xyz";
    await store.createClientToken({
      tokenHash: store.hashToken(token),
      label: "my phone",
      createdAt: iso(),
    });

    const rec = await store.verifyClientToken(store.hashToken(token), T0);
    assert.ok(rec, "the minted token must verify");
    assert.equal(rec?.label, "my phone");
    assert.equal(rec?.revokedAt, undefined);

    // A different token hashes differently → no record.
    assert.equal(
      await store.verifyClientToken(store.hashToken("some-other-token"), T0),
      undefined,
    );
  } finally {
    await store.close();
  }
});

test("client token: revoke makes it stop verifying (and revoke is one-shot)", async () => {
  const store = memStore();
  try {
    const token = "client-token-revoke";
    const hash = store.hashToken(token);
    await store.createClientToken({ tokenHash: hash, createdAt: iso() });

    assert.ok(await store.verifyClientToken(hash, T0), "valid before revoke");
    assert.equal(await store.revokeClientToken(hash, T0), true, "first revoke succeeds");
    assert.equal(await store.verifyClientToken(hash, T0), undefined, "revoked → no verify");
    // A second revoke of an already-revoked token is a no-op.
    assert.equal(await store.revokeClientToken(hash, T0), false);
    // Revoking an unknown token is a no-op too.
    assert.equal(await store.revokeClientToken(store.hashToken("nope"), T0), false);
  } finally {
    await store.close();
  }
});

test("client token: an expired token does not verify at/after expiry", async () => {
  const store = memStore();
  try {
    const hash = store.hashToken("client-token-ttl");
    await store.createClientToken({
      tokenHash: hash,
      createdAt: iso(),
      expiresAt: iso(1000), // expires 1s after T0
    });

    assert.ok(await store.verifyClientToken(hash, T0), "valid before expiry");
    assert.ok(await store.verifyClientToken(hash, T0 + 999), "valid up to expiry");
    assert.equal(
      await store.verifyClientToken(hash, T0 + 1000),
      undefined,
      "expired exactly at expiresAt",
    );
    assert.equal(await store.verifyClientToken(hash, T0 + 5000), undefined);
  } finally {
    await store.close();
  }
});

/* -------------------------------------------------------------------------- */
/*  Enrollment tokens — consume once (+ expiry, + unknown)                     */
/* -------------------------------------------------------------------------- */

test("enrollment token: consume once; a SECOND consume fails", async () => {
  const store = memStore();
  try {
    const hash = store.hashToken("enroll-token-1");
    await store.createEnrollmentToken({
      tokenHash: hash,
      name: "dev-box",
      createdAt: iso(),
      expiresAt: iso(15 * 60 * 1000),
    });

    const first = await store.consumeEnrollmentToken(hash, T0);
    assert.ok(first, "first consume returns the record");
    assert.equal(first?.name, "dev-box");
    assert.ok(first?.consumedAt, "first consume stamps consumedAt");

    // One-time: the second consume must fail.
    assert.equal(
      await store.consumeEnrollmentToken(hash, T0),
      undefined,
      "second consume must fail",
    );
  } finally {
    await store.close();
  }
});

test("enrollment token: expired token cannot be consumed; unknown token is undefined", async () => {
  const store = memStore();
  try {
    const hash = store.hashToken("enroll-token-expired");
    await store.createEnrollmentToken({
      tokenHash: hash,
      createdAt: iso(),
      expiresAt: iso(1000),
    });
    assert.equal(
      await store.consumeEnrollmentToken(hash, T0 + 5000),
      undefined,
      "expired token cannot be consumed",
    );
    // And it stays unconsumable even at an earlier time (it was never consumed,
    // but here we prove it's still consumable BEFORE expiry to confirm the guard
    // is expiry-driven, not a leftover state).
    assert.ok(await store.consumeEnrollmentToken(hash, T0));

    assert.equal(
      await store.consumeEnrollmentToken(store.hashToken("never-created"), T0),
      undefined,
      "unknown token is undefined",
    );
  } finally {
    await store.close();
  }
});

/* -------------------------------------------------------------------------- */
/*  Projects — upsert + list + runner binding                                 */
/* -------------------------------------------------------------------------- */

test("projects: upsert + get + list + list-by-runner (bound to the owning runner)", async () => {
  const store = memStore();
  try {
    const runnerA = await seedRunner(store, "runner-A");
    const runnerB = await seedRunner(store, "runner-B");

    const p1 = await store.upsertProject({
      id: "proj-1",
      runnerId: runnerA,
      name: "Project One",
      path: "/work/one",
      status: "idle",
      createdAt: iso(0),
    });
    assert.equal(p1.runnerId, "runner-A");
    assert.equal(p1.status, "idle");

    await store.upsertProject({
      id: "proj-2",
      runnerId: runnerB,
      name: "Project Two",
      path: "/work/two",
      status: "running",
      createdAt: iso(1000),
    });

    // get by id
    assert.equal((await store.getProject("proj-1"))?.name, "Project One");
    assert.equal(await store.getProject("nope"), undefined);

    // full list, ordered by createdAt ascending
    const all = await store.listProjects();
    assert.deepEqual(
      all.map((p) => p.id),
      ["proj-1", "proj-2"],
    );

    // binding: list scoped to a runner
    assert.deepEqual(
      (await store.listProjectsByRunner("runner-A")).map((p) => p.id),
      ["proj-1"],
    );
    assert.deepEqual(
      (await store.listProjectsByRunner("runner-B")).map((p) => p.id),
      ["proj-2"],
    );

    // upsert is a merge: re-announce proj-1 with a new name/status + rebind it.
    const merged = await store.upsertProject({
      id: "proj-1",
      runnerId: runnerB,
      name: "Project One (renamed)",
      path: "/work/one",
      status: "needs-approval",
      createdAt: iso(0),
    });
    assert.equal(merged.name, "Project One (renamed)");
    assert.equal(merged.status, "needs-approval");
    assert.equal(merged.runnerId, "runner-B", "rebound to the new runner");
    assert.equal((await store.listProjects()).length, 2, "upsert did not duplicate");

    // setProjectStatus updates the dot (+ lastRunId).
    await store.setProjectStatus("proj-1", "running", "run-42");
    const after = await store.getProject("proj-1");
    assert.equal(after?.status, "running");
    assert.equal(after?.lastRunId, "run-42");
  } finally {
    await store.close();
  }
});

/* -------------------------------------------------------------------------- */
/*  Events — append (idempotent) + replay window + nextSeq cursor             */
/* -------------------------------------------------------------------------- */

test("events: append is idempotent on (runId, seq); readEvents honours the sinceSeq window", async () => {
  const store = memStore();
  try {
    await seedRunner(store);
    await store.upsertProject({
      id: "proj-1",
      runnerId: "runner-1",
      name: "P1",
      path: "/p1",
      status: "idle",
      createdAt: iso(),
    });

    await store.appendEvent(evt("proj-1", "run-1", 0));
    await store.appendEvent(evt("proj-1", "run-1", 1));
    await store.appendEvent(evt("proj-1", "run-1", 2));
    // Re-send seq 1 (e.g. after a runner reconnect) — must NOT duplicate.
    await store.appendEvent(evt("proj-1", "run-1", 1, "assistant.delta"));

    // sinceSeq = -1 (default sentinel) → the whole log, in seq order.
    const all = await store.readEvents("run-1", -1);
    assert.deepEqual(all.map((e) => e.seq), [0, 1, 2]);
    // Idempotent: the re-sent seq 1 kept the ORIGINAL row (type unchanged).
    assert.equal(all[1].type, "assistant.message");

    // Exclusive window: seq > sinceSeq.
    assert.deepEqual((await store.readEvents("run-1", 0)).map((e) => e.seq), [1, 2]);
    assert.deepEqual((await store.readEvents("run-1", 1)).map((e) => e.seq), [2]);
    assert.deepEqual(await store.readEvents("run-1", 2), []);
  } finally {
    await store.close();
  }
});

test("EventStore.readRun replays a page (sinceSeq window + nextSeq cursor)", async () => {
  const store = memStore();
  try {
    const events = new EventStore(store);
    // EventStore.append validates the envelope before storing.
    await events.append(evt("proj-1", "run-1", 0));
    await events.append(evt("proj-1", "run-1", 1));
    await events.append(evt("proj-1", "run-1", 2));

    // From the start (sentinel -1): since clamps to 0, nextSeq = last seq.
    const full = await events.readRun("run-1", -1);
    assert.equal(full.runId, "run-1");
    assert.equal(full.since, 0, "the -1 sentinel is clamped to 0 for the wire");
    assert.equal(full.nextSeq, 2);
    assert.deepEqual(full.events.map((e) => e.seq), [0, 1, 2]);

    // A mid-stream cursor: seq > 0 → [1, 2], nextSeq advances to 2.
    const page = await events.readRun("run-1", 0);
    assert.equal(page.since, 0);
    assert.equal(page.nextSeq, 2);
    assert.deepEqual(page.events.map((e) => e.seq), [1, 2]);

    // A caught-up poll returns nothing and re-reports the SAME cursor so the
    // next poll re-polls from the same place.
    const idle = await events.readRun("run-1", 2);
    assert.deepEqual(idle.events, []);
    assert.equal(idle.since, 2);
    assert.equal(idle.nextSeq, 2);

    // An unknown run is an empty page anchored at the requested cursor.
    const missing = await events.readRun("run-missing", 5);
    assert.deepEqual(missing.events, []);
    assert.equal(missing.since, 5);
    assert.equal(missing.nextSeq, 5);

    // append() rejects a malformed envelope (programmer error, not pass-through).
    await assert.rejects(
      events.append({
        v: PROTOCOL_VERSION,
        seq: -1, // invalid
        ts: iso(),
        projectId: "proj-1",
        runId: "run-1",
        type: "status",
      } as RunnerEvent),
    );
  } finally {
    await store.close();
  }
});

/* -------------------------------------------------------------------------- */
/*  Permission requests — create + resolve (one-way transition)               */
/* -------------------------------------------------------------------------- */

test("permission request: create pending; resolve records behavior; re-resolve is a no-op", async () => {
  const store = memStore();
  try {
    await store.createPermissionRequest({
      requestId: "req-1",
      runId: "run-1",
      projectId: "proj-1",
      toolName: "Bash",
      input: { command: "rm -rf build" },
      createdAt: iso(),
    });

    const pending = await store.getPermissionRequest("req-1");
    assert.equal(pending?.status, "pending");
    assert.equal(pending?.behavior, undefined);
    assert.deepEqual(pending?.input, { command: "rm -rf build" });

    const resolved = await store.resolvePermissionRequest("req-1", "allow", T0 + 1000);
    assert.equal(resolved?.status, "resolved");
    assert.equal(resolved?.behavior, "allow");
    assert.equal(resolved?.resolvedAt, iso(1000));

    // pending → resolved is ONE-WAY: a second resolve does not overwrite.
    const again = await store.resolvePermissionRequest("req-1", "deny", T0 + 2000);
    assert.equal(again?.status, "resolved");
    assert.equal(again?.behavior, "allow", "behavior stays the first decision");
    assert.equal(again?.resolvedAt, iso(1000), "resolvedAt is unchanged");

    // Unknown request id → undefined.
    assert.equal(await store.resolvePermissionRequest("nope", "allow", T0), undefined);
    assert.equal(await store.getPermissionRequest("nope"), undefined);
  } finally {
    await store.close();
  }
});

/* -------------------------------------------------------------------------- */
/*  Teams + users                                                             */
/* -------------------------------------------------------------------------- */

test("teams: default team is auto-provisioned; create + get; ensureDefaultTeam is idempotent", async () => {
  const store = memStore();
  try {
    // The default team exists immediately after the store opens.
    const def = await store.getTeam(DEFAULT_TEAM_ID);
    assert.ok(def, "default team auto-provisioned on open");
    assert.equal(def?.id, DEFAULT_TEAM_ID);

    // ensureDefaultTeam is a no-op the second time (same id, still one row).
    const again = await store.ensureDefaultTeam();
    assert.equal(again.id, DEFAULT_TEAM_ID);

    const team = await store.createTeam({ id: "team-acme", name: "Acme" });
    assert.equal(team.name, "Acme");
    assert.equal((await store.getTeam("team-acme"))?.name, "Acme");
    assert.equal(await store.getTeam("nope"), undefined);
  } finally {
    await store.close();
  }
});

test("users: create + get + list by team", async () => {
  const store = memStore();
  try {
    await store.createTeam({ id: "team-1", name: "T1" });
    const u = await store.createUser({
      id: "user-1",
      teamId: "team-1",
      name: "Ada",
      role: "owner",
    });
    assert.equal(u.role, "owner");
    assert.equal((await store.getUser("user-1"))?.name, "Ada");

    await store.createUser({ id: "user-2", teamId: "team-1", name: "Bo", role: "member" });
    assert.deepEqual(
      (await store.listUsers("team-1")).map((x) => x.id),
      ["user-1", "user-2"],
    );
    // A different team has no users.
    assert.deepEqual(await store.listUsers("team-other"), []);
  } finally {
    await store.close();
  }
});

/* -------------------------------------------------------------------------- */
/*  Client tokens — team / role / user scoping (+ legacy fallback)            */
/* -------------------------------------------------------------------------- */

test("client token: team/role/user columns round-trip; legacy token has none", async () => {
  const store = memStore();
  try {
    const scoped = store.hashToken("scoped-token");
    await store.createClientToken({
      tokenHash: scoped,
      label: "phone",
      createdAt: iso(),
      teamId: "team-1",
      role: "member",
      userId: "user-9",
    });
    const rec = await store.verifyClientToken(scoped, T0);
    assert.equal(rec?.teamId, "team-1");
    assert.equal(rec?.role, "member");
    assert.equal(rec?.userId, "user-9");

    // A legacy token minted without team/role/user reads those as undefined.
    const legacy = store.hashToken("legacy-token");
    await store.createClientToken({ tokenHash: legacy, createdAt: iso() });
    const legacyRec = await store.verifyClientToken(legacy, T0);
    assert.equal(legacyRec?.teamId, undefined);
    assert.equal(legacyRec?.role, undefined);
    assert.equal(legacyRec?.userId, undefined);
  } finally {
    await store.close();
  }
});

/* -------------------------------------------------------------------------- */
/*  Projects — team binding + list-by-team (NULL resolves to default team)    */
/* -------------------------------------------------------------------------- */

test("projects: team_id binds + list-by-team; a NULL-team project belongs to the default team", async () => {
  const store = memStore();
  try {
    await seedRunner(store, "runner-1");
    await store.createTeam({ id: "team-x", name: "X" });

    // A team-scoped project.
    await store.upsertProject({
      id: "proj-team",
      runnerId: "runner-1",
      name: "Team Proj",
      path: "/p/team",
      status: "idle",
      createdAt: iso(0),
      teamId: "team-x",
    });
    // A legacy project announced with NO team (team_id NULL).
    await store.upsertProject({
      id: "proj-legacy",
      runnerId: "runner-1",
      name: "Legacy Proj",
      path: "/p/legacy",
      status: "idle",
      createdAt: iso(1000),
    });

    assert.equal((await store.getProject("proj-team"))?.teamId, "team-x");
    assert.equal((await store.getProject("proj-legacy"))?.teamId, undefined);

    // team-x owns only its explicit project.
    assert.deepEqual(
      (await store.listProjectsByTeam("team-x")).map((p) => p.id),
      ["proj-team"],
    );
    // The default team owns the NULL-team (legacy) project.
    assert.deepEqual(
      (await store.listProjectsByTeam(DEFAULT_TEAM_ID)).map((p) => p.id),
      ["proj-legacy"],
    );

    // A re-announce without a team keeps the previously-set team (COALESCE).
    await store.upsertProject({
      id: "proj-team",
      runnerId: "runner-1",
      name: "Team Proj v2",
      path: "/p/team",
      status: "running",
      createdAt: iso(0),
    });
    assert.equal((await store.getProject("proj-team"))?.teamId, "team-x");
  } finally {
    await store.close();
  }
});

/* -------------------------------------------------------------------------- */
/*  Secrets — upsert, meta (no ciphertext), ciphertext (server-side), delete  */
/* -------------------------------------------------------------------------- */

test("secrets: create/upsert, listSecretsMeta hides ciphertext, getSecretsCiphertext, delete", async () => {
  const store = memStore();
  try {
    await seedRunner(store, "runner-1");
    await store.upsertProject({
      id: "proj-1",
      runnerId: "runner-1",
      name: "P1",
      path: "/p1",
      status: "idle",
      createdAt: iso(),
    });

    await store.createSecret({
      id: "sec-1",
      projectId: "proj-1",
      name: "API_KEY",
      ciphertext: "blob-v1",
      createdBy: "user-1",
    });
    await store.createSecret({
      id: "sec-2",
      projectId: "proj-1",
      name: "DB_URL",
      ciphertext: "blob-db",
    });

    // Metadata is ordered by name and carries NO ciphertext field.
    const meta = await store.listSecretsMeta("proj-1");
    assert.deepEqual(meta.map((m) => m.name), ["API_KEY", "DB_URL"]);
    assert.equal(meta[0].createdBy, "user-1");
    assert.equal((meta[0] as unknown as Record<string, unknown>).ciphertext, undefined);

    // Server-side ciphertext read.
    const ct = await store.getSecretsCiphertext("proj-1");
    assert.deepEqual(ct, [
      { name: "API_KEY", ciphertext: "blob-v1" },
      { name: "DB_URL", ciphertext: "blob-db" },
    ]);

    // Upsert on (projectId, name) replaces the ciphertext, does not duplicate.
    await store.createSecret({
      id: "sec-1b",
      projectId: "proj-1",
      name: "API_KEY",
      ciphertext: "blob-v2",
    });
    const ct2 = await store.getSecretsCiphertext("proj-1");
    assert.equal(ct2.length, 2, "upsert did not add a duplicate");
    assert.equal(ct2.find((s) => s.name === "API_KEY")?.ciphertext, "blob-v2");

    // Delete returns true once, false thereafter.
    assert.equal(await store.deleteSecret("proj-1", "API_KEY"), true);
    assert.equal(await store.deleteSecret("proj-1", "API_KEY"), false);
    assert.deepEqual(
      (await store.listSecretsMeta("proj-1")).map((m) => m.name),
      ["DB_URL"],
    );
  } finally {
    await store.close();
  }
});

/* -------------------------------------------------------------------------- */
/*  File-backed lifecycle — real mkdir + WAL sidecars, then clean up          */
/* -------------------------------------------------------------------------- */

test("SqliteStorage: file-backed DB persists across reopen, then temp dir cleans up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-store-"));
  const dbPath = join(dir, "nested", "relay.sqlite"); // nested → exercises mkdir
  try {
    // First handle: write a client token.
    const first = new SqliteStorage(dbPath);
    const hash = first.hashToken("persisted-token");
    await first.createClientToken({ tokenHash: hash, createdAt: iso() });
    await first.close();

    // Second handle over the SAME file: the token is still there (durable).
    const second = new SqliteStorage(dbPath);
    try {
      assert.ok(
        await second.verifyClientToken(hash, T0),
        "token survived close + reopen",
      );
    } finally {
      await second.close();
    }
  } finally {
    // Remove the whole temp dir (DB + any -wal / -shm sidecars).
    rmSync(dir, { recursive: true, force: true });
  }
});
