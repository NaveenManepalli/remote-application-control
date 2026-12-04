/**
 * hub.test.ts — routing tests for the relay's message bus (`Hub`, src/hub.ts).
 *
 * The Hub is transport-agnostic: it never touches a WebSocket, only plain SEND
 * CALLBACKS and validated frames. That makes it unit-testable with array-pushing
 * stubs — no sockets, no real timers we can't control.
 *
 * The Hub does need real project→runner bindings and a real event store to route
 * against, so (as the spec allows) we build it over a fresh in-memory
 * `SqliteStorage` with the real {@link ProjectRegistry} / {@link EventStore} /
 * {@link PermissionTracker}, and drive it with FAKE send callbacks. Inbound
 * runner frames are parsed through the real schema first (exactly as the gateway
 * would) so the Hub only ever sees well-typed frames.
 *
 * Covered:
 *   - registerRunner + subscribeClient: a runner `event` fans out to the client
 *     (and is durably stored),
 *   - sendCommand routes a `command` frame to the runner and resolves when a
 *     matching `command.accepted` (by commandId) is fed back — a wrong commandId
 *     is ignored,
 *   - sendCommand rejects: runner offline, project unknown, runner-rejected, and
 *     the ack-timeout,
 *   - decide routes a `permission.decision` frame to the runner and marks the
 *     tracked request resolved,
 *   - interrupt routing, subscription move (one project at a time), and the
 *     identity-guarded unregister.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { SqliteStorage, DEFAULT_TEAM_ID } from "../src/db.js";
import { ProjectRegistry } from "../src/registry.js";
import { EventStore } from "../src/eventstore.js";
import { PermissionTracker } from "../src/permissions.js";
import { Hub, HubError, type HubOptions } from "../src/hub.js";
import {
  PROTOCOL_VERSION,
  RunnerToRelayFrameSchema,
  type RelayToRunnerFrame,
  type RunnerEvent,
  type RunnerToRelayFrame,
} from "../src/protocol.js";

/* -------------------------------------------------------------------------- */
/*  Harness                                                                    */
/* -------------------------------------------------------------------------- */

const RUNNER_ID = "runner-1";
const PROJECT_ID = "proj-1";
const INSTANCE_ID = "relay-test";
const T0 = Date.parse("2026-07-04T16:00:00.000Z");
const iso = (offsetMs = 0): string => new Date(T0 + offsetMs).toISOString();

/**
 * Yield until the microtask queue is fully drained. The hub's outbound calls
 * (sendCommand/decide/interrupt) now `await` an async runner lookup before they
 * emit the frame, so a test that inspects the captured frame right after calling
 * them must first let those microtasks settle.
 */
const tick = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

interface Harness {
  store: SqliteStorage;
  registry: ProjectRegistry;
  eventstore: EventStore;
  permissions: PermissionTracker;
  hub: Hub;
}

/**
 * Build a Hub over an in-memory store, pre-seeded with one runner that owns one
 * project (`proj-1`). The runner is NOT yet connected — call
 * `hub.registerRunner()` in the test to register a send callback.
 */
async function makeHarness(options: HubOptions = {}): Promise<Harness> {
  const store = new SqliteStorage(":memory:");
  const registry = new ProjectRegistry(store, INSTANCE_ID);
  const eventstore = new EventStore(store);
  const permissions = new PermissionTracker(store);
  const hub = new Hub(registry, eventstore, permissions, options);

  // A runner row must exist before its projects (FK), then bind the project.
  await store.upsertRunner({
    id: RUNNER_ID,
    name: "dev-box",
    tokenHash: store.hashToken("runner-token"),
    enrolledAt: iso(),
    lastSeen: iso(),
  });
  await registry.bindRunnerProjects(RUNNER_ID, [
    { id: PROJECT_ID, name: "P1", path: "/p1", status: "idle", createdAt: iso() },
  ]);

  return { store, registry, eventstore, permissions, hub };
}

/** A well-enveloped runner event bound to the seeded project. */
function evt(seq: number, extra: Record<string, unknown>): RunnerEvent {
  return {
    v: PROTOCOL_VERSION,
    seq,
    ts: iso(seq * 1000),
    projectId: PROJECT_ID,
    runId: "run-1",
    ...extra,
  } as RunnerEvent;
}

/** Parse a raw object into a typed runner→relay frame, exactly as the gateway does. */
function runnerFrame(raw: unknown): RunnerToRelayFrame {
  return RunnerToRelayFrameSchema.parse(raw);
}

/** Assert a captured frame is of `type` and return it narrowed to that member. */
function frameOfType<T extends RelayToRunnerFrame["type"]>(
  frame: RelayToRunnerFrame,
  type: T,
): Extract<RelayToRunnerFrame, { type: T }> {
  assert.equal(frame.type, type);
  return frame as Extract<RelayToRunnerFrame, { type: T }>;
}

/* -------------------------------------------------------------------------- */
/*  Fan-out                                                                    */
/* -------------------------------------------------------------------------- */

test("registerRunner + subscribeClient: a runner event fans out and is stored", async () => {
  const h = await makeHarness();
  try {
    const runnerFrames: RelayToRunnerFrame[] = [];
    const unregister = h.hub.registerRunner(RUNNER_ID, (f) => runnerFrames.push(f));
    assert.equal(h.hub.isRunnerConnected(RUNNER_ID), true);
    assert.equal(h.hub.runnersOnline(), 1);

    const clientEvents: RunnerEvent[] = [];
    h.hub.subscribeClient(PROJECT_ID, "client-1", (e) => clientEvents.push(e));

    const event = evt(0, { type: "assistant.message", text: "hello" });
    await h.hub.onRunnerFrame(RUNNER_ID, runnerFrame({ type: "event", event }));

    // Fanned out live to the subscribed client…
    assert.equal(clientEvents.length, 1);
    assert.deepEqual(clientEvents[0], event);
    // …and durably stored for replay.
    assert.deepEqual(
      (await h.eventstore.readRun("run-1", -1)).events.map((e) => e.seq),
      [0],
    );

    unregister();
    assert.equal(h.hub.isRunnerConnected(RUNNER_ID), false);
    assert.equal(h.hub.runnersOnline(), 0);
  } finally {
    await h.store.close();
  }
});

test("fan-out is scoped to the subscribed project; a re-subscribe MOVES the client", async () => {
  const h = await makeHarness();
  try {
    // A second project, owned by the same runner.
    await h.registry.bindRunnerProjects(RUNNER_ID, [
      { id: "proj-2", name: "P2", path: "/p2", status: "idle", createdAt: iso() },
    ]);
    h.hub.registerRunner(RUNNER_ID, () => {});

    const events: RunnerEvent[] = [];
    const unsub = h.hub.subscribeClient(PROJECT_ID, "client-1", (e) => events.push(e));

    // An event for a DIFFERENT project is not delivered to this subscriber.
    await h.hub.onRunnerFrame(
      RUNNER_ID,
      runnerFrame({
        type: "event",
        event: {
          v: PROTOCOL_VERSION,
          seq: 0,
          ts: iso(),
          projectId: "proj-2",
          runId: "run-2",
          type: "assistant.message",
          text: "other",
        },
      }),
    );
    assert.equal(events.length, 0);

    // An event for the subscribed project IS delivered.
    await h.hub.onRunnerFrame(
      RUNNER_ID,
      runnerFrame({ type: "event", event: evt(0, { type: "assistant.message", text: "mine" }) }),
    );
    assert.equal(events.length, 1);

    // Re-subscribe the SAME client to proj-2: it moves off proj-1.
    h.hub.subscribeClient("proj-2", "client-1", (e) => events.push(e));
    await h.hub.onRunnerFrame(
      RUNNER_ID,
      runnerFrame({ type: "event", event: evt(1, { type: "assistant.message", text: "ignored" }) }),
    );
    assert.equal(events.length, 1, "no more proj-1 events after the move");

    // The stale unsubscribe closure is now a no-op (identity-guarded).
    unsub();
  } finally {
    await h.store.close();
  }
});

/* -------------------------------------------------------------------------- */
/*  sendCommand — routing + correlation                                        */
/* -------------------------------------------------------------------------- */

test("sendCommand routes a command frame and resolves on a matching command.accepted", async () => {
  const h = await makeHarness({ commandTimeoutMs: 2000 });
  try {
    const runnerFrames: RelayToRunnerFrame[] = [];
    h.hub.registerRunner(RUNNER_ID, (f) => runnerFrames.push(f));

    const pending = h.hub.sendCommand(PROJECT_ID, { text: "do it" });
    // The runner lookup is async now; let it settle so the frame is emitted.
    await tick();

    // The runner received exactly one `command` frame with our input.
    assert.equal(runnerFrames.length, 1);
    const cmd = frameOfType(runnerFrames[0], "command");
    assert.equal(cmd.projectId, PROJECT_ID);
    assert.deepEqual(cmd.input, { text: "do it" });
    const { commandId } = cmd;

    // A wrong commandId must NOT resolve the await.
    await h.hub.onRunnerFrame(
      RUNNER_ID,
      runnerFrame({ type: "command.accepted", commandId: "cmd_wrong", runId: "nope" }),
    );

    // The matching commandId resolves with the started run.
    await h.hub.onRunnerFrame(
      RUNNER_ID,
      runnerFrame({
        type: "command.accepted",
        commandId,
        runId: "run-9",
        sessionId: "sess-1",
      }),
    );

    assert.deepEqual(await pending, { runId: "run-9", sessionId: "sess-1" });
  } finally {
    await h.store.close();
  }
});

test("sendCommand rejects command_rejected when the runner reports an error", async () => {
  const h = await makeHarness({ commandTimeoutMs: 2000 });
  try {
    const runnerFrames: RelayToRunnerFrame[] = [];
    h.hub.registerRunner(RUNNER_ID, (f) => runnerFrames.push(f));

    const pending = h.hub.sendCommand(PROJECT_ID, { text: "do it" });
    await tick();
    const { commandId } = frameOfType(runnerFrames[0], "command");

    await h.hub.onRunnerFrame(
      RUNNER_ID,
      runnerFrame({ type: "command.accepted", commandId, error: "could not start" }),
    );

    await assert.rejects(
      pending,
      (err) => err instanceof HubError && err.code === "command_rejected",
    );
  } finally {
    await h.store.close();
  }
});

test("sendCommand rejects runner_offline / project_unknown before any frame is sent", async () => {
  const h = await makeHarness();
  try {
    // Runner owns the project but is NOT connected.
    await assert.rejects(
      h.hub.sendCommand(PROJECT_ID, { text: "x" }),
      (err) => err instanceof HubError && err.code === "runner_offline",
    );
    // No such project at all.
    await assert.rejects(
      h.hub.sendCommand("ghost", { text: "x" }),
      (err) => err instanceof HubError && err.code === "project_unknown",
    );
  } finally {
    await h.store.close();
  }
});

test("sendCommand rejects command_timeout when no ack arrives", async () => {
  const h = await makeHarness({ commandTimeoutMs: 50 });
  // A ref'd keepalive so the (unref'd) timeout timer is guaranteed to fire while
  // the loop is otherwise idle, then cleared so it never delays test teardown.
  const keepAlive = setTimeout(() => {}, 60_000);
  try {
    h.hub.registerRunner(RUNNER_ID, () => {
      /* swallow the command; never acknowledge */
    });
    await assert.rejects(
      h.hub.sendCommand(PROJECT_ID, { text: "x" }),
      (err) => err instanceof HubError && err.code === "command_timeout",
    );
  } finally {
    clearTimeout(keepAlive);
    await h.store.close();
  }
});

/* -------------------------------------------------------------------------- */
/*  createProject — runner selection + reply correlation + registration        */
/* -------------------------------------------------------------------------- */

test("createProject routes a project.create frame and resolves + registers on project.created", async () => {
  const h = await makeHarness({ commandTimeoutMs: 2000 });
  try {
    const runnerFrames: RelayToRunnerFrame[] = [];
    // The seeded runner has no team → the DEFAULT team, so it is eligible.
    h.hub.registerRunner(RUNNER_ID, (f) => runnerFrames.push(f));

    const pending = h.hub.createProject(DEFAULT_TEAM_ID, {
      name: "Acme Notes",
      idea: "a notes app",
    });
    await tick(); // async runner-team lookup settles before the frame is emitted

    // Exactly one project.create frame, carrying our input.
    assert.equal(runnerFrames.length, 1);
    const create = frameOfType(runnerFrames[0], "project.create");
    assert.deepEqual(create.input, { name: "Acme Notes", idea: "a notes app" });
    const { createId } = create;

    // A wrong createId must NOT resolve the await.
    await h.hub.onRunnerFrame(
      RUNNER_ID,
      runnerFrame({
        type: "project.created",
        createId: "crt_wrong",
        project: {
          id: "nope",
          name: "N",
          path: "/n",
          status: "idle",
          createdAt: iso(),
        },
      }),
    );

    // The matching createId resolves with the RELAY-resolved, presence-annotated
    // summary (not the runner's raw frame) — it carries the identity fields plus
    // an `online` flag and the resolved team, matching GET /projects/:id.
    const newProject = {
      id: "proj-new",
      name: "Acme Notes",
      path: "/acme-notes",
      status: "idle" as const,
      createdAt: iso(),
    };
    await h.hub.onRunnerFrame(
      RUNNER_ID,
      runnerFrame({ type: "project.created", createId, project: newProject }),
    );
    const settled = await pending;
    assert.equal(settled.id, "proj-new");
    assert.equal(settled.name, "Acme Notes");
    assert.equal(settled.path, "/acme-notes");
    assert.equal(settled.status, "idle");
    assert.equal(
      typeof settled.online,
      "boolean",
      "resolves with a presence-annotated summary (has `online`)",
    );
    assert.equal(
      (settled as { teamId?: string }).teamId,
      DEFAULT_TEAM_ID,
      "the new project is bound to the caller's (default) team",
    );

    // …and it was registered (bound to the runner + its team), so it now lists.
    const listed = await h.registry.listProjectsByTeam(DEFAULT_TEAM_ID);
    assert.ok(
      listed.some((p) => p.id === "proj-new"),
      "the created project appears in the team's project list",
    );
  } finally {
    await h.store.close();
  }
});

test("createProject rejects create_rejected when the runner replies with an error", async () => {
  const h = await makeHarness({ commandTimeoutMs: 2000 });
  try {
    const runnerFrames: RelayToRunnerFrame[] = [];
    h.hub.registerRunner(RUNNER_ID, (f) => runnerFrames.push(f));

    const pending = h.hub.createProject(DEFAULT_TEAM_ID, { name: "Broken" });
    await tick();
    const { createId } = frameOfType(runnerFrames[0], "project.create");

    await h.hub.onRunnerFrame(
      RUNNER_ID,
      runnerFrame({
        type: "project.created",
        createId,
        error: "scaffold failed: disk full",
      }),
    );

    await assert.rejects(
      pending,
      (err) => err instanceof HubError && err.code === "create_rejected",
    );
  } finally {
    await h.store.close();
  }
});

test("createProject rejects no_runner when the team has no online runner", async () => {
  const h = await makeHarness();
  try {
    // No runner registered at all → no_runner.
    await assert.rejects(
      h.hub.createProject(DEFAULT_TEAM_ID, { name: "X" }),
      (err) => err instanceof HubError && err.code === "no_runner",
    );

    // A runner IS online, but it belongs to a DIFFERENT team → still no_runner
    // for a caller from another team (no cross-team runner selection).
    h.hub.registerRunner(RUNNER_ID, () => {});
    await assert.rejects(
      h.hub.createProject("team_other", { name: "X" }),
      (err) => err instanceof HubError && err.code === "no_runner",
    );
  } finally {
    await h.store.close();
  }
});

test("createProject rejects create_timeout when no reply arrives", async () => {
  const h = await makeHarness({ createTimeoutMs: 50 });
  const keepAlive = setTimeout(() => {}, 60_000);
  try {
    h.hub.registerRunner(RUNNER_ID, () => {
      /* swallow the project.create; never reply */
    });
    await assert.rejects(
      h.hub.createProject(DEFAULT_TEAM_ID, { name: "X" }),
      (err) => err instanceof HubError && err.code === "create_timeout",
    );
  } finally {
    clearTimeout(keepAlive);
    await h.store.close();
  }
});

/* -------------------------------------------------------------------------- */
/*  controlApp — dev-server start/stop/status proxy                            */
/* -------------------------------------------------------------------------- */

test("controlApp routes an app.control frame and resolves on a matching app.result", async () => {
  const h = await makeHarness({ commandTimeoutMs: 2000 });
  try {
    const runnerFrames: RelayToRunnerFrame[] = [];
    h.hub.registerRunner(RUNNER_ID, (f) => runnerFrames.push(f));

    const pending = h.hub.controlApp(PROJECT_ID, "start", "npm run dev");
    await tick();

    const frame = frameOfType(runnerFrames[0], "app.control");
    assert.equal(frame.projectId, PROJECT_ID);
    assert.equal(frame.action, "start");
    assert.equal(frame.command, "npm run dev");
    const { requestId } = frame;

    // A wrong requestId must NOT resolve.
    await h.hub.onRunnerFrame(
      RUNNER_ID,
      runnerFrame({ type: "app.result", requestId: "app_wrong", status: { running: true, command: "x" } }),
    );
    // The matching requestId resolves with the runner's status.
    await h.hub.onRunnerFrame(
      RUNNER_ID,
      runnerFrame({
        type: "app.result",
        requestId,
        status: { running: true, command: "npm run dev", port: 3000, pid: 42 },
      }),
    );

    const status = await pending;
    assert.equal(status.running, true);
    assert.equal(status.port, 3000);
  } finally {
    await h.store.close();
  }
});

test("controlApp rejects app_failed when the runner replies with an error", async () => {
  const h = await makeHarness({ commandTimeoutMs: 2000 });
  try {
    const runnerFrames: RelayToRunnerFrame[] = [];
    h.hub.registerRunner(RUNNER_ID, (f) => runnerFrames.push(f));

    const pending = h.hub.controlApp(PROJECT_ID, "stop");
    await tick();
    const { requestId } = frameOfType(runnerFrames[0], "app.control");

    await h.hub.onRunnerFrame(
      RUNNER_ID,
      runnerFrame({ type: "app.result", requestId, error: "spawn failed" }),
    );

    await assert.rejects(
      pending,
      (err) => err instanceof HubError && err.code === "app_failed",
    );
  } finally {
    await h.store.close();
  }
});

test("controlApp rejects runner_offline / project_unknown before any frame", async () => {
  const h = await makeHarness();
  try {
    await assert.rejects(
      h.hub.controlApp(PROJECT_ID, "status"),
      (err) => err instanceof HubError && err.code === "runner_offline",
    );
    await assert.rejects(
      h.hub.controlApp("ghost", "status"),
      (err) => err instanceof HubError && err.code === "project_unknown",
    );
  } finally {
    await h.store.close();
  }
});

/* -------------------------------------------------------------------------- */
/*  decide + interrupt — relay → runner actions                                */
/* -------------------------------------------------------------------------- */

test("decide routes a permission.decision frame and marks the tracked request resolved", async () => {
  const h = await makeHarness();
  try {
    const runnerFrames: RelayToRunnerFrame[] = [];
    h.hub.registerRunner(RUNNER_ID, (f) => runnerFrames.push(f));

    // Record a pending permission request via a runner event.
    await h.hub.onRunnerFrame(
      RUNNER_ID,
      runnerFrame({
        type: "event",
        event: evt(0, {
          type: "permission.request",
          requestId: "req-1",
          toolName: "Bash",
          input: { command: "rm -rf build" },
        }),
      }),
    );
    assert.equal((await h.permissions.getRequest("req-1"))?.status, "pending");

    await h.hub.decide(PROJECT_ID, "run-1", {
      requestId: "req-1",
      behavior: "allow",
      updatedInput: { command: "ls -la" },
      message: "ok",
    });

    // The decision was routed down to the runner verbatim…
    const frame = frameOfType(runnerFrames[0], "permission.decision");
    assert.equal(frame.projectId, PROJECT_ID);
    assert.equal(frame.runId, "run-1");
    assert.equal(frame.requestId, "req-1");
    assert.equal(frame.behavior, "allow");
    assert.deepEqual(frame.updatedInput, { command: "ls -la" });
    assert.equal(frame.message, "ok");

    // …and the tracker reflects the resolution optimistically.
    const resolved = await h.permissions.getRequest("req-1");
    assert.equal(resolved?.status, "resolved");
    assert.equal(resolved?.behavior, "allow");
  } finally {
    await h.store.close();
  }
});

test("decide / interrupt reject HubError when the runner is offline", async () => {
  const h = await makeHarness();
  try {
    // Runner not connected → runner_offline.
    await assert.rejects(
      h.hub.decide(PROJECT_ID, "run-1", { requestId: "r", behavior: "deny" }),
      (err) => err instanceof HubError && err.code === "runner_offline",
    );
    await assert.rejects(
      h.hub.interrupt(PROJECT_ID, "run-1"),
      (err) => err instanceof HubError && err.code === "runner_offline",
    );
    // Unknown project → project_unknown.
    await assert.rejects(
      h.hub.interrupt("ghost", "run-1"),
      (err) => err instanceof HubError && err.code === "project_unknown",
    );
  } finally {
    await h.store.close();
  }
});

test("interrupt routes an interrupt frame to the owning runner", async () => {
  const h = await makeHarness();
  try {
    const runnerFrames: RelayToRunnerFrame[] = [];
    h.hub.registerRunner(RUNNER_ID, (f) => runnerFrames.push(f));

    await h.hub.interrupt(PROJECT_ID, "run-7");

    const frame = frameOfType(runnerFrames[0], "interrupt");
    assert.equal(frame.projectId, PROJECT_ID);
    assert.equal(frame.runId, "run-7");
  } finally {
    await h.store.close();
  }
});

/* -------------------------------------------------------------------------- */
/*  Orphaned-run reconciliation — a dead runner's dangling prompt is cleared   */
/* -------------------------------------------------------------------------- */

/** Resolve after `ms` real milliseconds (used to let a grace timer fire). */
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

test("orphan reconcile: a dead runner's pending permission is denied + the run ended", async () => {
  const h = await makeHarness({ orphanGraceMs: 20 });
  // Ref'd keepalive so the unref'd grace timer is guaranteed to fire on an
  // otherwise-idle loop, cleared before teardown.
  const keepAlive = setTimeout(() => {}, 60_000);
  try {
    const clientEvents: RunnerEvent[] = [];
    h.hub.subscribeClient(PROJECT_ID, "client-1", (e) => clientEvents.push(e));

    const unregister = h.hub.registerRunner(RUNNER_ID, () => {});

    // The run blocks on a permission prompt, and the project goes needs-approval.
    await h.hub.onRunnerFrame(
      RUNNER_ID,
      runnerFrame({
        type: "event",
        event: evt(0, {
          type: "permission.request",
          requestId: "req-1",
          toolName: "Bash",
          input: { command: "npm install" },
        }),
      }),
    );
    await h.hub.onRunnerFrame(
      RUNNER_ID,
      runnerFrame({
        type: "event",
        event: evt(1, { type: "status", state: "needs-approval" }),
      }),
    );
    assert.equal((await h.permissions.getRequest("req-1"))?.status, "pending");
    assert.equal((await h.store.getProject(PROJECT_ID))?.status, "needs-approval");

    // The runner dies. The gateway would call this after unregister on close.
    unregister();
    h.hub.scheduleRunnerReconcile(RUNNER_ID);

    // Before the grace elapses, nothing has changed yet.
    assert.equal((await h.permissions.getRequest("req-1"))?.status, "pending");

    // After the grace, the run is terminated and the prompt denied.
    await sleep(60);

    const resolved = clientEvents.find(
      (e) => e.type === "permission.resolved" && e.requestId === "req-1",
    );
    assert.ok(resolved, "the client received a permission.resolved for the dead prompt");
    assert.equal(resolved.behavior, "deny");
    assert.ok(
      clientEvents.some((e) => e.type === "run.error"),
      "the client received a run.error ending the run",
    );
    // The synthetic tail continues the run's seq monotonically (…,1,2,3).
    const seqs = clientEvents.map((e) => e.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));

    assert.equal(
      (await h.permissions.getRequest("req-1"))?.status,
      "resolved",
      "the durable request is now resolved (won't replay as pending)",
    );
    assert.equal(
      (await h.store.getProject(PROJECT_ID))?.status,
      "idle",
      "the project status dot is settled to idle",
    );
  } finally {
    clearTimeout(keepAlive);
    await h.store.close();
  }
});

test("orphan reconcile: a reconnect within the grace CANCELS termination", async () => {
  const h = await makeHarness({ orphanGraceMs: 30 });
  const keepAlive = setTimeout(() => {}, 60_000);
  try {
    const clientEvents: RunnerEvent[] = [];
    h.hub.subscribeClient(PROJECT_ID, "client-1", (e) => clientEvents.push(e));

    const unregister = h.hub.registerRunner(RUNNER_ID, () => {});
    await h.hub.onRunnerFrame(
      RUNNER_ID,
      runnerFrame({
        type: "event",
        event: evt(0, {
          type: "permission.request",
          requestId: "req-1",
          toolName: "Bash",
          input: { command: "npm install" },
        }),
      }),
    );

    // Brief blip: the socket drops, then the SAME runner reconnects before grace.
    unregister();
    h.hub.scheduleRunnerReconcile(RUNNER_ID);
    h.hub.registerRunner(RUNNER_ID, () => {}); // reconnect → cancels reconcile

    await sleep(70); // well past the grace

    assert.equal(
      (await h.permissions.getRequest("req-1"))?.status,
      "pending",
      "the prompt survives — the live runner will still answer it",
    );
    assert.equal(
      clientEvents.some((e) => e.type === "run.error"),
      false,
      "no synthetic run.error was emitted for a runner that came back",
    );
  } finally {
    clearTimeout(keepAlive);
    await h.store.close();
  }
});

test("orphan reconcile at STARTUP clears a prompt that outlived a relay restart (durable path)", async () => {
  // Simulate a restart: the durable store already holds a run blocked on a
  // permission, but the Hub's in-memory permission index is EMPTY (as it is on
  // boot). reconcileOrphanedRuns must still find + clear the prompt from storage.
  const store = new SqliteStorage(":memory:");
  const registry = new ProjectRegistry(store, INSTANCE_ID);
  const eventstore = new EventStore(store);
  const permissions = new PermissionTracker(store);
  const hub = new Hub(registry, eventstore, permissions, { orphanGraceMs: 20 });
  const keepAlive = setTimeout(() => {}, 60_000);
  try {
    await store.upsertRunner({
      id: RUNNER_ID,
      name: "dev-box",
      tokenHash: store.hashToken("runner-token"),
      enrolledAt: iso(),
    });
    // A project left mid-approval by the previous process, with a stored run tail
    // + a pending permission — but NO runner connected now (as after a restart).
    await registry.bindRunnerProjects(RUNNER_ID, [
      { id: PROJECT_ID, name: "P1", path: "/p1", status: "needs-approval", createdAt: iso(), lastRunId: "run-1" },
    ]);
    await store.appendEvent(
      evt(0, { type: "permission.request", requestId: "req-1", toolName: "Bash", input: { command: "npm install" } }),
    );
    await store.createPermissionRequest({
      requestId: "req-1",
      runId: "run-1",
      projectId: PROJECT_ID,
      toolName: "Bash",
      input: { command: "npm install" },
      createdAt: iso(),
    });

    const clientEvents: RunnerEvent[] = [];
    hub.subscribeClient(PROJECT_ID, "client-1", (e) => clientEvents.push(e));

    // The startup sweep arms the grace timer; the runner never reconnects.
    await hub.reconcileOrphanedRuns();
    await sleep(60);

    assert.equal(
      (await permissions.getRequest("req-1"))?.status,
      "resolved",
      "the durable pending prompt was found + resolved despite the empty in-memory index",
    );
    assert.ok(
      clientEvents.some((e) => e.type === "permission.resolved" && e.requestId === "req-1"),
      "a live-subscribed client saw the prompt get cleared",
    );
    assert.ok(
      clientEvents.some((e) => e.type === "run.error"),
      "and saw the run end",
    );
    assert.equal((await store.getProject(PROJECT_ID))?.status, "idle");
  } finally {
    clearTimeout(keepAlive);
    hub.stopReconcilers();
    await store.close();
  }
});

test("adopt-reconcile: a DIFFERENT runner adopting a project ends the prior runner's in-flight run", async () => {
  const h = await makeHarness();
  try {
    // Runner A owns PROJECT_ID with a run mid-flight, blocked on a prompt.
    await h.store.upsertProject({
      id: PROJECT_ID, runnerId: RUNNER_ID, name: "P1", path: "/p1",
      status: "needs-approval", createdAt: iso(), lastRunId: "run-1",
    });
    await h.store.appendEvent(
      evt(0, { type: "permission.request", requestId: "req-1", toolName: "Bash", input: { command: "npm install" } }),
    );
    await h.store.createPermissionRequest({
      requestId: "req-1", runId: "run-1", projectId: PROJECT_ID,
      toolName: "Bash", input: { command: "npm install" }, createdAt: iso(),
    });

    const clientEvents: RunnerEvent[] = [];
    h.hub.subscribeClient(PROJECT_ID, "client-1", (e) => clientEvents.push(e));

    // Runner B — a fresh enroll (NEW id) — comes online and announces the SAME
    // project (adopting it after a restart). The runner that had run-1 is gone.
    const RUNNER_B = "runner-2";
    await h.store.upsertRunner({
      id: RUNNER_B, name: "dev-box-2", tokenHash: h.store.hashToken("tok2"), enrolledAt: iso(),
    });
    h.hub.registerRunner(RUNNER_B, () => {});
    await h.hub.onRunnerFrame(
      RUNNER_B,
      runnerFrame({
        type: "projects",
        projects: [{ id: PROJECT_ID, name: "P1", path: "/p1", status: "idle", createdAt: iso(), lastRunId: "run-1" }],
      }),
    );

    // The orphaned run was terminated: the client saw the prompt denied + run ended.
    assert.ok(
      clientEvents.some((e) => e.type === "permission.resolved" && e.requestId === "req-1"),
      "the dangling prompt was denied so the card clears",
    );
    assert.ok(clientEvents.some((e) => e.type === "run.error"), "the orphaned run was ended");
    assert.equal((await h.permissions.getRequest("req-1"))?.status, "resolved");
    // …and the project is now rebound to runner B, status idle.
    const proj = await h.store.getProject(PROJECT_ID);
    assert.equal(proj?.runnerId, RUNNER_B, "project rebound to the adopting runner");
    assert.equal(proj?.status, "idle");
  } finally {
    await h.store.close();
  }
});

test("adopt-reconcile: the SAME runner re-announcing (hello) does NOT end its live run", async () => {
  const h = await makeHarness();
  try {
    await h.store.upsertProject({
      id: PROJECT_ID, runnerId: RUNNER_ID, name: "P1", path: "/p1",
      status: "needs-approval", createdAt: iso(), lastRunId: "run-1",
    });
    await h.store.appendEvent(
      evt(0, { type: "permission.request", requestId: "req-1", toolName: "Bash", input: {} }),
    );
    await h.store.createPermissionRequest({
      requestId: "req-1", runId: "run-1", projectId: PROJECT_ID, toolName: "Bash", input: {}, createdAt: iso(),
    });

    const clientEvents: RunnerEvent[] = [];
    h.hub.subscribeClient(PROJECT_ID, "client-1", (e) => clientEvents.push(e));
    h.hub.registerRunner(RUNNER_ID, () => {});

    // Same runner id (a hello reconnect) re-announces — its run is alive, keep it.
    await h.hub.onRunnerFrame(
      RUNNER_ID,
      runnerFrame({
        type: "projects",
        projects: [{ id: PROJECT_ID, name: "P1", path: "/p1", status: "needs-approval", createdAt: iso(), lastRunId: "run-1" }],
      }),
    );

    assert.equal(clientEvents.some((e) => e.type === "run.error"), false, "no run.error for a live run");
    assert.equal((await h.permissions.getRequest("req-1"))?.status, "pending", "the prompt survives");
  } finally {
    await h.store.close();
  }
});

test("adopt-reconcile: a different runner announcing while the prior owner is STILL CONNECTED does not terminate", async () => {
  const h = await makeHarness();
  try {
    await h.store.upsertProject({
      id: PROJECT_ID, runnerId: RUNNER_ID, name: "P1", path: "/p1",
      status: "needs-approval", createdAt: iso(), lastRunId: "run-1",
    });
    await h.store.appendEvent(
      evt(0, { type: "permission.request", requestId: "req-1", toolName: "Bash", input: {} }),
    );
    await h.store.createPermissionRequest({
      requestId: "req-1", runId: "run-1", projectId: PROJECT_ID, toolName: "Bash", input: {}, createdAt: iso(),
    });

    const clientEvents: RunnerEvent[] = [];
    h.hub.subscribeClient(PROJECT_ID, "client-1", (e) => clientEvents.push(e));

    // Runner A (the prior owner) is STILL connected — its run is genuinely live.
    h.hub.registerRunner(RUNNER_ID, () => {});
    // A second, distinct runner B announces the same project id (e.g. a stray
    // second bridge). B's differing id must NOT be taken as "A is gone".
    const RUNNER_B = "runner-2";
    await h.store.upsertRunner({ id: RUNNER_B, name: "b", tokenHash: h.store.hashToken("t2"), enrolledAt: iso() });
    h.hub.registerRunner(RUNNER_B, () => {});
    await h.hub.onRunnerFrame(
      RUNNER_B,
      runnerFrame({
        type: "projects",
        projects: [{ id: PROJECT_ID, name: "P1", path: "/p1", status: "idle", createdAt: iso(), lastRunId: "run-1" }],
      }),
    );

    assert.equal(clientEvents.some((e) => e.type === "run.error"), false, "A's live run is not killed");
    assert.equal((await h.permissions.getRequest("req-1"))?.status, "pending", "A's prompt survives");
  } finally {
    await h.store.close();
  }
});

test("adopt-reconcile: a prior run that already FINISHED is not re-terminated", async () => {
  const h = await makeHarness();
  try {
    await h.store.upsertProject({
      id: PROJECT_ID, runnerId: RUNNER_ID, name: "P1", path: "/p1",
      status: "idle", createdAt: iso(), lastRunId: "run-1",
    });
    // The prior run ended cleanly (terminal event) — nothing to reconcile.
    await h.store.appendEvent(
      evt(0, { type: "run.result", subtype: "success", isError: false, numTurns: 1, totalCostUsd: 0, durationMs: 1 }),
    );

    const clientEvents: RunnerEvent[] = [];
    h.hub.subscribeClient(PROJECT_ID, "client-1", (e) => clientEvents.push(e));

    const RUNNER_B = "runner-2";
    await h.store.upsertRunner({ id: RUNNER_B, name: "b", tokenHash: h.store.hashToken("t2"), enrolledAt: iso() });
    h.hub.registerRunner(RUNNER_B, () => {});
    await h.hub.onRunnerFrame(
      RUNNER_B,
      runnerFrame({
        type: "projects",
        projects: [{ id: PROJECT_ID, name: "P1", path: "/p1", status: "idle", createdAt: iso(), lastRunId: "run-1" }],
      }),
    );

    assert.equal(
      clientEvents.some((e) => e.type === "run.error"),
      false,
      "a finished run is not re-ended with a spurious error on adoption",
    );
  } finally {
    await h.store.close();
  }
});

test("unregister is identity-guarded against the reconnect race", async () => {
  const h = await makeHarness();
  try {
    const firstFrames: RelayToRunnerFrame[] = [];
    const secondFrames: RelayToRunnerFrame[] = [];

    // First connection registers, then the runner reconnects on a NEW callback.
    const staleUnregister = h.hub.registerRunner(RUNNER_ID, (f) => firstFrames.push(f));
    h.hub.registerRunner(RUNNER_ID, (f) => secondFrames.push(f));
    assert.equal(h.hub.isRunnerConnected(RUNNER_ID), true);

    // The stale close fires: it must NOT yank the live (newer) connection.
    staleUnregister();
    assert.equal(
      h.hub.isRunnerConnected(RUNNER_ID),
      true,
      "the newer connection stays online",
    );

    // Commands still route — to the second callback.
    await h.hub.interrupt(PROJECT_ID, "run-1");
    assert.equal(firstFrames.length, 0);
    assert.equal(secondFrames.length, 1);
  } finally {
    await h.store.close();
  }
});
