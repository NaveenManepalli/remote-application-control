/**
 * storage-postgres.test.ts — the SAME core storage assertions as
 * `storage.test.ts`, but exercised against the {@link PostgresStorage} backend
 * (src/db-postgres.ts) so the Postgres adapter is proven byte-for-byte
 * behaviour-compatible with the default SQLite one.
 *
 * INTEGRATION TEST — it needs a real Postgres. The connection string comes from
 * `DATABASE_URL` (default `postgres://relay:relay@127.0.0.1:55432/relay`). If the
 * database is UNREACHABLE the whole suite SKIPS gracefully (a probe up front
 * flips the `describe` to skipped) rather than failing — so `npm test` stays
 * green on a machine with no Postgres, and runs the real assertions where one is
 * available (CI / the Phase-5 dev stack).
 *
 * Determinism across reruns: the shared tables are TRUNCATEd in `beforeEach`, so
 * every test starts from an empty schema regardless of what a previous run (or a
 * previous relay boot against this same dev DB) left behind. The adapter's pool
 * (and a small maintenance pool used only for TRUNCATE + introspection) are both
 * closed in `after`.
 *
 * Locked down here (mirroring storage.test.ts):
 *   - init() creates the schema (all six tables present),
 *   - client-token create + verify (a WRONG token fails) + revoke + expiry,
 *   - one-time enrollment-token consume (a SECOND consume fails) + expiry,
 *   - project upsert + get + list + list-by-runner, and runner owner_instance
 *     (setRunnerOwner round-trips through the record),
 *   - event append (idempotent on (run_id, seq)) + readEvents(sinceSeq) window,
 *   - permission-request create + resolve (pending → resolved is one-way).
 *
 * Time-sensitive calls take an explicit `nowMs` so expiry is deterministic.
 */

import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { Pool } from "pg";

import { PostgresStorage } from "../src/db-postgres.js";
import { DEFAULT_TEAM_ID } from "../src/db.js";
import { PROTOCOL_VERSION, type RunnerEvent } from "../src/protocol.js";

/* -------------------------------------------------------------------------- */
/*  Connection + reachability probe                                           */
/* -------------------------------------------------------------------------- */

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://relay:relay@127.0.0.1:55432/relay";

/**
 * The tables the relay schema owns; TRUNCATEd between tests. `teams` / `users` /
 * `secrets` are included so the FK references (users→teams, secrets→projects)
 * don't block a plain TRUNCATE — all referencing tables are truncated together.
 */
const TABLES = [
  "teams",
  "users",
  "runners",
  "enrollment_tokens",
  "client_tokens",
  "projects",
  "secrets",
  "events",
  "permission_requests",
] as const;

/**
 * Best-effort connectivity probe: open a short-lived pool, run `SELECT 1`, and
 * report whether Postgres answered. Never throws — a failure just means "skip".
 */
async function probe(url: string): Promise<boolean> {
  const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 3000 });
  // Swallow async pool errors so a failed connect can't crash the process.
  pool.on("error", () => {});
  try {
    await pool.query("SELECT 1");
    return true;
  } catch {
    return false;
  } finally {
    await pool.end().catch(() => {});
  }
}

const reachable = await probe(DATABASE_URL);
const skip = reachable
  ? false
  : `Postgres unreachable at ${DATABASE_URL} — set DATABASE_URL to run these tests`;

/* -------------------------------------------------------------------------- */
/*  Fixtures (identical shape to storage.test.ts)                             */
/* -------------------------------------------------------------------------- */

/** A fixed epoch base so ISO timestamps in fixtures are deterministic. */
const T0 = Date.parse("2026-07-04T16:00:00.000Z");
const iso = (offsetMs = 0): string => new Date(T0 + offsetMs).toISOString();

/** Seed (and return the id of) a runner row so projects can be bound to it. */
async function seedRunner(
  store: PostgresStorage,
  id = "runner-1",
): Promise<string> {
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
/*  Suite (skipped in one shot when Postgres is unreachable)                  */
/* -------------------------------------------------------------------------- */

describe("PostgresStorage (integration)", { skip }, () => {
  let store: PostgresStorage;
  /** A tiny maintenance pool used only for TRUNCATE + schema introspection. */
  let maint: Pool;

  before(async () => {
    store = new PostgresStorage(DATABASE_URL);
    await store.init(); // connects + creates schema (idempotent)
    maint = new Pool({ connectionString: DATABASE_URL });
    maint.on("error", () => {});
  });

  after(async () => {
    // Close the adapter's pool (the task's "close the pool at the end") + the
    // maintenance pool. allSettled so one failing close can't mask the other.
    await Promise.allSettled([store.close(), maint.end()]);
  });

  beforeEach(async () => {
    // Deterministic reruns: start every test from empty tables.
    await maint.query(`TRUNCATE ${TABLES.join(", ")}`);
  });

  /* ---- schema ---------------------------------------------------------- */

  test("init() creates the schema (all tables present)", async () => {
    for (const t of TABLES) {
      const res = await maint.query<{ reg: string | null }>(
        "SELECT to_regclass($1) AS reg",
        [`public.${t}`],
      );
      assert.ok(res.rows[0]?.reg, `table ${t} must exist after init()`);
    }
  });

  /* ---- client tokens --------------------------------------------------- */

  test("client token: create + verify by hash; a wrong token does not verify", async () => {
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
  });

  test("client token: revoke makes it stop verifying (and revoke is one-shot)", async () => {
    const hash = store.hashToken("client-token-revoke");
    await store.createClientToken({ tokenHash: hash, createdAt: iso() });

    assert.ok(await store.verifyClientToken(hash, T0), "valid before revoke");
    assert.equal(await store.revokeClientToken(hash, T0), true, "first revoke succeeds");
    assert.equal(await store.verifyClientToken(hash, T0), undefined, "revoked → no verify");
    // A second revoke of an already-revoked token is a no-op.
    assert.equal(await store.revokeClientToken(hash, T0), false);
    // Revoking an unknown token is a no-op too.
    assert.equal(await store.revokeClientToken(store.hashToken("nope"), T0), false);
  });

  test("client token: an expired token does not verify at/after expiry", async () => {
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
  });

  /* ---- enrollment tokens ---------------------------------------------- */

  test("enrollment token: consume once; a SECOND consume fails", async () => {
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
  });

  test("enrollment token: expired token cannot be consumed; unknown token is undefined", async () => {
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
    // Still consumable BEFORE expiry → confirms the guard is expiry-driven.
    assert.ok(await store.consumeEnrollmentToken(hash, T0));

    assert.equal(
      await store.consumeEnrollmentToken(store.hashToken("never-created"), T0),
      undefined,
      "unknown token is undefined",
    );
  });

  /* ---- projects + runner ownership ------------------------------------ */

  test("projects: upsert + get + list + list-by-runner (bound to the owning runner)", async () => {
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
    assert.deepEqual(
      (await store.listProjects()).map((p) => p.id),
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
  });

  test("runners: setRunnerOwner records (and clears) the owning instance", async () => {
    await seedRunner(store, "runner-owned");

    // A freshly-enrolled runner is owned by no instance.
    assert.equal((await store.getRunner("runner-owned"))?.ownerInstance, null);

    // Claim ownership for instance A.
    await store.setRunnerOwner("runner-owned", "relay-A");
    assert.equal((await store.getRunner("runner-owned"))?.ownerInstance, "relay-A");

    // Reassign to instance B (a failover / rebind).
    await store.setRunnerOwner("runner-owned", "relay-B");
    assert.equal((await store.getRunner("runner-owned"))?.ownerInstance, "relay-B");

    // Clear ownership on disconnect.
    await store.setRunnerOwner("runner-owned", null);
    assert.equal((await store.getRunner("runner-owned"))?.ownerInstance, null);

    // lookup by durable token hash (the `hello` reconnect path).
    const byHash = await store.getRunnerByTokenHash(
      store.hashToken("runner-token-runner-owned"),
    );
    assert.equal(byHash?.id, "runner-owned");
  });

  /* ---- events ---------------------------------------------------------- */

  test("events: append is idempotent on (runId, seq); readEvents honours the sinceSeq window", async () => {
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

    // Per-project catch-up read returns the full ordered log too.
    assert.deepEqual(
      (await store.readEventsByProject("proj-1")).map((e) => e.seq),
      [0, 1, 2],
    );
  });

  /* ---- permission requests -------------------------------------------- */

  test("permission request: create pending; resolve records behavior; re-resolve is a no-op", async () => {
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
  });

  /* ---- teams + users -------------------------------------------------- */

  test("teams + users: create/get team; ensureDefaultTeam idempotent; users list", async () => {
    const def = await store.ensureDefaultTeam();
    assert.equal(def.id, DEFAULT_TEAM_ID);
    assert.equal((await store.ensureDefaultTeam()).id, DEFAULT_TEAM_ID);

    await store.createTeam({ id: "team-1", name: "T1" });
    assert.equal((await store.getTeam("team-1"))?.name, "T1");
    assert.equal(await store.getTeam("nope"), undefined);

    await store.createUser({ id: "user-1", teamId: "team-1", name: "Ada", role: "owner" });
    await store.createUser({ id: "user-2", teamId: "team-1", name: "Bo", role: "member" });
    assert.equal((await store.getUser("user-1"))?.role, "owner");
    assert.deepEqual(
      (await store.listUsers("team-1")).map((u) => u.id),
      ["user-1", "user-2"],
    );
  });

  /* ---- client-token team scoping -------------------------------------- */

  test("client token: team/role/user columns round-trip; legacy token has none", async () => {
    const scoped = store.hashToken("scoped-token");
    await store.createClientToken({
      tokenHash: scoped,
      createdAt: iso(),
      teamId: "team-1",
      role: "member",
      userId: "user-9",
    });
    const rec = await store.verifyClientToken(scoped, T0);
    assert.equal(rec?.teamId, "team-1");
    assert.equal(rec?.role, "member");
    assert.equal(rec?.userId, "user-9");

    const legacy = store.hashToken("legacy-token");
    await store.createClientToken({ tokenHash: legacy, createdAt: iso() });
    const legacyRec = await store.verifyClientToken(legacy, T0);
    assert.equal(legacyRec?.teamId, undefined);
    assert.equal(legacyRec?.role, undefined);
  });

  /* ---- projects by team (NULL resolves to default team) --------------- */

  test("projects: team_id binds + list-by-team; NULL-team project is in the default team", async () => {
    await seedRunner(store, "runner-1");
    await store.createTeam({ id: "team-x", name: "X" });

    await store.upsertProject({
      id: "proj-team",
      runnerId: "runner-1",
      name: "Team Proj",
      path: "/p/team",
      status: "idle",
      createdAt: iso(0),
      teamId: "team-x",
    });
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
    assert.deepEqual(
      (await store.listProjectsByTeam("team-x")).map((p) => p.id),
      ["proj-team"],
    );
    assert.deepEqual(
      (await store.listProjectsByTeam(DEFAULT_TEAM_ID)).map((p) => p.id),
      ["proj-legacy"],
    );
  });

  /* ---- secrets -------------------------------------------------------- */

  test("secrets: upsert, listSecretsMeta (no ciphertext), getSecretsCiphertext, delete", async () => {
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

    const meta = await store.listSecretsMeta("proj-1");
    assert.deepEqual(meta.map((m) => m.name), ["API_KEY", "DB_URL"]);
    assert.equal(meta[0].createdBy, "user-1");

    assert.deepEqual(await store.getSecretsCiphertext("proj-1"), [
      { name: "API_KEY", ciphertext: "blob-v1" },
      { name: "DB_URL", ciphertext: "blob-db" },
    ]);

    // Upsert replaces, does not duplicate.
    await store.createSecret({
      id: "sec-1b",
      projectId: "proj-1",
      name: "API_KEY",
      ciphertext: "blob-v2",
    });
    const ct2 = await store.getSecretsCiphertext("proj-1");
    assert.equal(ct2.length, 2);
    assert.equal(ct2.find((s) => s.name === "API_KEY")?.ciphertext, "blob-v2");

    assert.equal(await store.deleteSecret("proj-1", "API_KEY"), true);
    assert.equal(await store.deleteSecret("proj-1", "API_KEY"), false);
    assert.deepEqual(
      (await store.listSecretsMeta("proj-1")).map((m) => m.name),
      ["DB_URL"],
    );
  });
});
