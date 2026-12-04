/**
 * push.test.ts — the push notification pipeline (content mapping + dispatch fan-out
 * + device registry). The Expo HTTP transport itself is exercised end-to-end
 * against a mock server in the live test-v7 drive; here we cover the pure logic +
 * the dispatcher wiring with an injected fake provider, and device-storage CRUD.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildNotification,
  PushDispatcher,
  type PushMessage,
  type PushProvider,
  type PushSendResult,
} from "../src/push.js";
import { SqliteStorage } from "../src/db.js";
import { PROTOCOL_VERSION, type RunnerEvent } from "../src/protocol.js";

/** Build a minimal envelope-valid RunnerEvent with arbitrary payload fields. */
function evt(type: string, extra: Record<string, unknown> = {}): RunnerEvent {
  return {
    v: PROTOCOL_VERSION,
    seq: 0,
    ts: "2026-07-07T00:00:00.000Z",
    projectId: "proj-1",
    runId: "run-1",
    type,
    ...extra,
  } as unknown as RunnerEvent;
}

/* ---- buildNotification (pure) -------------------------------------------- */

test("buildNotification maps only the three notifiable event types", () => {
  const perm = buildNotification(evt("permission.request", { toolName: "Bash", requestId: "req-9" }));
  assert.equal(perm?.title, "Approval needed");
  assert.match(perm?.body ?? "", /Bash/);
  assert.deepEqual(perm?.data, { type: "permission.request", runId: "run-1", requestId: "req-9" });

  const ok = buildNotification(evt("run.result", { isError: false }));
  assert.equal(ok?.title, "Run finished");
  assert.equal(ok?.data.isError, false);

  const failed = buildNotification(evt("run.result", { isError: true }));
  assert.equal(failed?.title, "Run failed");
  assert.equal(failed?.data.isError, true);

  // run.error body is GENERIC — raw error text (paths, internal detail) must NOT
  // be forwarded to the push provider / lock screen (SEC review must-fix).
  const err = buildNotification(evt("run.error", { message: "ENOENT: /Users/alice/.env.production" }));
  assert.equal(err?.title, "Run error");
  assert.equal(err?.body, "The run stopped with an error");
  assert.ok(!JSON.stringify(err).includes("alice"), "no raw error text leaks into the push");

  // Non-notifiable types → undefined (no spam).
  for (const t of ["status", "assistant.delta", "tool.use", "run.started", "permission.resolved"]) {
    assert.equal(buildNotification(evt(t)), undefined, `${t} must not notify`);
  }
});

test("buildNotification is defensive about missing/odd payload fields", () => {
  const perm = buildNotification(evt("permission.request", {})); // no toolName
  assert.match(perm?.body ?? "", /A tool/);
  const err = buildNotification(evt("run.error", {})); // no message → still generic
  assert.equal(err?.body, "The run stopped with an error");
});

/* ---- PushDispatcher (fake provider) -------------------------------------- */

class FakeProvider implements PushProvider {
  sent: PushMessage[][] = [];
  invalid: string[] = [];
  async send(messages: PushMessage[]): Promise<PushSendResult> {
    this.sent.push(messages);
    return { invalidTokens: this.invalid };
  }
}

function dispatcher(provider: PushProvider, over: Partial<Parameters<typeof makeDeps>[0]> = {}) {
  return new PushDispatcher(makeDeps({ provider, ...over }));
}
function makeDeps(o: {
  provider: PushProvider;
  teamId?: string | undefined;
  name?: string | undefined;
  devices?: Array<{ token: string }>;
  removed?: string[];
}) {
  return {
    provider: o.provider,
    projectTeamId: async () => (o.teamId === undefined ? "team-1" : o.teamId || undefined),
    projectName: async () => o.name ?? "Acme Notes",
    listDevices: async () => o.devices ?? [{ token: "tok-a" }, { token: "tok-b" }],
    removeDevice: async (t: string) => {
      (o.removed ??= []).push(t);
    },
  };
}

test("dispatcher fans one message per device, prefixes the project name, adds projectId", async () => {
  const provider = new FakeProvider();
  const d = dispatcher(provider);
  d.notify(evt("run.result", { isError: false }));
  await new Promise((r) => setTimeout(r, 10)); // let the fire-and-forget settle

  assert.equal(provider.sent.length, 1);
  const batch = provider.sent[0];
  assert.equal(batch.length, 2, "one message per device");
  assert.equal(batch[0].title, "Acme Notes · Run finished");
  assert.equal(batch[0].data.projectId, "proj-1");
  assert.deepEqual(batch.map((m) => m.to).sort(), ["tok-a", "tok-b"]);
});

test("dispatcher does nothing for a non-notifiable event, no team, or no devices", async () => {
  const p1 = new FakeProvider();
  dispatcher(p1).notify(evt("assistant.delta", { text: "hi" }));
  const p2 = new FakeProvider();
  dispatcher(p2, { teamId: "" }).notify(evt("run.result", { isError: false })); // team undefined
  const p3 = new FakeProvider();
  dispatcher(p3, { devices: [] }).notify(evt("run.result", { isError: false }));
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(p1.sent.length, 0);
  assert.equal(p2.sent.length, 0);
  assert.equal(p3.sent.length, 0);
});

test("dispatcher prunes tokens the provider reports invalid", async () => {
  const provider = new FakeProvider();
  provider.invalid = ["tok-b"];
  const removed: string[] = [];
  const d = dispatcher(provider, { removed });
  d.notify(evt("run.error", { message: "boom" }));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(removed, ["tok-b"]);
});

/* ---- device storage CRUD ------------------------------------------------- */

test("registerDevice upserts on token; list-by-team + delete work", async () => {
  const store = new SqliteStorage(":memory:");
  try {
    await store.registerDevice({ token: "t1", teamId: "A", platform: "ios", createdAt: "2026-01-01" });
    await store.registerDevice({ token: "t2", teamId: "A", createdAt: "2026-01-01" });
    await store.registerDevice({ token: "t3", teamId: "B", createdAt: "2026-01-01" });
    // re-register t1 to team B (upsert on token → moves teams, no duplicate)
    await store.registerDevice({ token: "t1", teamId: "B", createdAt: "2026-01-02" });

    const a = await store.listDevicesByTeam("A");
    assert.deepEqual(a.map((d) => d.token).sort(), ["t2"]);
    const b = await store.listDevicesByTeam("B");
    assert.deepEqual(b.map((d) => d.token).sort(), ["t1", "t3"]);

    assert.equal((await store.getDevice("t1"))?.teamId, "B");
    assert.equal(await store.deleteDevice("t1"), true);
    assert.equal(await store.deleteDevice("t1"), false); // already gone
    assert.equal(await store.getDevice("t1"), undefined);
  } finally {
    await store.close();
  }
});

test("appendEvent reports inserted (new) vs duplicate — gates once-per-event push", async () => {
  const store = new SqliteStorage(":memory:");
  try {
    const e = evt("run.result", { isError: false });
    assert.equal(await store.appendEvent(e), true, "first append is a fresh insert");
    assert.equal(await store.appendEvent(e), false, "re-sent (runId,seq) is a duplicate → no second push");
  } finally {
    await store.close();
  }
});
