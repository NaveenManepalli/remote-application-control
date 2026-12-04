/// <reference types="node" />
/**
 * reducer.test.ts — PURE unit tests for the event reducer.
 *
 * Runs under the Node test runner (NOT jest): `node --import tsx --test`.
 * The reducer is a pure `(view, event) => view` fold that imports ONLY types
 * from the protocol module, so it exercises with zero react-native present.
 *
 * NodeNext-friendly relative imports use the `.js` specifier (tsx maps `.js`
 * back to the sibling `.ts` at runtime). The reference directive above pulls in
 * `@types/node`'s ambient `node:test` / `node:assert` module declarations, which
 * the expo base tsconfig's `bundler` module resolution otherwise skips.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  emptyProjectView,
  ingestEvent,
  type ProjectView,
} from "../src/state/reducer.js";
import {
  PROTOCOL_VERSION,
  type AssistantMessageEvent,
  type EnvelopeBase,
  type PermissionRequestEvent,
  type PermissionResolvedEvent,
  type RunnerEvent,
  type RunResultEvent,
  type RunStartedEvent,
  type StatusEvent,
  type UnknownRunnerEvent,
} from "../src/relay/protocol.js";

/* -------------------------------------------------------------------------- */
/*  Fixtures — a realistic ordered sequence of RunnerEvents for one run.       */
/* -------------------------------------------------------------------------- */

const PROJECT_ID = "proj-alpha";
const RUN_ID = "run-42";
const SESSION_ID = "sess-abc123";
const REQUEST_ID = "perm-req-1";
const RESULT_COST = 0.1234;

/** Build a strict, monotonically-sequenced event envelope. */
function env(seq: number, ts: string): EnvelopeBase {
  return {
    v: PROTOCOL_VERSION,
    seq,
    ts,
    projectId: PROJECT_ID,
    runId: RUN_ID,
  };
}

const runStarted: RunStartedEvent = {
  ...env(0, "2026-07-03T10:00:00.000Z"),
  type: "run.started",
  sessionId: SESSION_ID,
  cwd: "/workspace/proj-alpha",
  model: "claude-opus-4-8",
  tools: ["Read", "Edit", "Bash"],
  permissionMode: "default",
};

const statusRunning: StatusEvent = {
  ...env(1, "2026-07-03T10:00:01.000Z"),
  type: "status",
  state: "running",
  note: "thinking",
};

const assistantMessage: AssistantMessageEvent = {
  ...env(2, "2026-07-03T10:00:02.000Z"),
  type: "assistant.message",
  text: "On it — I'll edit the config now.",
};

const permissionRequest: PermissionRequestEvent = {
  ...env(3, "2026-07-03T10:00:03.000Z"),
  type: "permission.request",
  requestId: REQUEST_ID,
  toolUseId: "tool-use-9",
  toolName: "Bash",
  input: { command: "rm -rf ./build" },
};

const permissionResolved: PermissionResolvedEvent = {
  ...env(4, "2026-07-03T10:00:04.000Z"),
  type: "permission.resolved",
  requestId: REQUEST_ID,
  behavior: "allow",
};

const runResult: RunResultEvent = {
  ...env(5, "2026-07-03T10:00:05.000Z"),
  type: "run.result",
  subtype: "success",
  isError: false,
  result: "Done.",
  numTurns: 4,
  totalCostUsd: RESULT_COST,
  totalTokens: 2000,
  durationMs: 5000,
};

/** A well-enveloped event whose `type` the reducer does not model. */
const unknownEvent: UnknownRunnerEvent = {
  ...env(6, "2026-07-03T10:00:06.000Z"),
  type: "telemetry.ping",
  latencyMs: 12,
};

/** The full ordered stream, in delivery order. */
const SEQUENCE: RunnerEvent[] = [
  runStarted,
  statusRunning,
  assistantMessage,
  permissionRequest,
  permissionResolved,
  runResult,
  unknownEvent,
];

/**
 * Fold a stream from `emptyProjectView()`, returning the view AFTER each event
 * (a scan) so tests can assert intermediate transitions, not just the final.
 */
function scan(events: RunnerEvent[]): ProjectView[] {
  const views: ProjectView[] = [];
  let view = emptyProjectView();
  for (const event of events) {
    view = ingestEvent(view, event);
    views.push(view);
  }
  return views;
}

/* -------------------------------------------------------------------------- */
/*  Tests                                                                      */
/* -------------------------------------------------------------------------- */

test("emptyProjectView() is a clean idle view", () => {
  const view = emptyProjectView();
  assert.equal(view.status, "idle");
  assert.deepEqual(view.events, []);
  assert.deepEqual(view.pendingPermissions, []);
  assert.equal(view.currentRunId, undefined);
  assert.equal(view.sessionId, undefined);
  assert.equal(view.lastResult, undefined);
  assert.deepEqual(view.stats, { runs: 0, totalCostUsd: 0, totalTokens: 0, events: 0 });
});

test("events append to the log in delivery order", () => {
  const views = scan(SEQUENCE);
  const final = views[views.length - 1]!;

  assert.equal(final.events.length, SEQUENCE.length);
  assert.deepEqual(
    final.events.map((e) => e.type),
    [
      "run.started",
      "status",
      "assistant.message",
      "permission.request",
      "permission.resolved",
      "run.result",
      "telemetry.ping",
    ],
  );
  // The identical event objects are appended (no cloning), still in order.
  assert.deepEqual(final.events, SEQUENCE);
  // stats.events counts every ingested event, including the unknown one.
  assert.equal(final.stats.events, SEQUENCE.length);
  // lastActivity tracks the most recent event's timestamp.
  assert.equal(final.stats.lastActivity, unknownEvent.ts);
});

test("status transitions: running -> needs-approval -> running -> idle", () => {
  const views = scan(SEQUENCE);

  // run.started -> running
  assert.equal(views[0]!.status, "running");
  // an explicit status:running event keeps it running
  assert.equal(views[1]!.status, "running");
  // a log-only assistant.message does not change status
  assert.equal(views[2]!.status, "running");
  // permission.request -> needs-approval
  assert.equal(views[3]!.status, "needs-approval");
  // permission.resolved with nothing else pending resumes -> running
  assert.equal(views[4]!.status, "running");
  // run.result -> idle (terminal)
  assert.equal(views[5]!.status, "idle");
});

test("a pending permission is ADDED on request and REMOVED on matching resolve", () => {
  const views = scan(SEQUENCE);

  // Before the request there are no pending permissions.
  assert.deepEqual(views[2]!.pendingPermissions, []);

  // permission.request adds exactly one pending entry (the full payload).
  assert.equal(views[3]!.pendingPermissions.length, 1);
  assert.equal(views[3]!.pendingPermissions[0]!.requestId, REQUEST_ID);
  assert.deepEqual(views[3]!.pendingPermissions[0], permissionRequest);

  // The matching permission.resolved removes it again.
  assert.deepEqual(views[4]!.pendingPermissions, []);
});

test("resolving a NON-matching requestId leaves the pending entry in place", () => {
  const otherResolved: PermissionResolvedEvent = {
    ...env(4, "2026-07-03T10:00:04.500Z"),
    type: "permission.resolved",
    requestId: "some-other-request",
    behavior: "deny",
  };

  const views = scan([runStarted, permissionRequest, otherResolved]);
  const final = views[views.length - 1]!;

  // The original request is still pending; a mismatched resolve is a no-op for it.
  assert.equal(final.pendingPermissions.length, 1);
  assert.equal(final.pendingPermissions[0]!.requestId, REQUEST_ID);
  // Still awaiting approval.
  assert.equal(final.status, "needs-approval");
});

test("a terminal run.error clears a lingering pending permission (and unlocks)", () => {
  // Mirrors the relay's orphaned-run termination: a run stuck on an approval is
  // ended by a synthetic run.error. Even if no matching permission.resolved
  // arrived, the terminal event must drop the stale card and return to idle so
  // the composer unlocks (no dead approve/deny loop).
  const runError = {
    ...env(4, "2026-07-03T10:00:04.900Z"),
    type: "run.error" as const,
    message: "The runner disconnected, so this run was ended.",
  } as RunnerEvent;

  const views = scan([runStarted, permissionRequest, runError]);
  const final = views[views.length - 1]!;

  assert.equal(final.pendingPermissions.length, 0, "the stale prompt card is cleared");
  assert.equal(final.status, "idle", "the thread returns to idle (composer unlocks)");
});

test("lastResult and stats (runs, totalCostUsd) update on run.result", () => {
  const views = scan(SEQUENCE);

  // Before run.result: no result recorded, zero runs, zero cost.
  assert.equal(views[4]!.lastResult, undefined);
  assert.equal(views[4]!.stats.runs, 0);
  assert.equal(views[4]!.stats.totalCostUsd, 0);

  // After run.result: result captured, run counted, cost accumulated.
  assert.deepEqual(views[5]!.lastResult, runResult);
  assert.equal(views[5]!.stats.runs, 1);
  assert.equal(views[5]!.stats.totalCostUsd, RESULT_COST);
  // Tokens accumulate alongside cost (the dashboard shows tokens, not $).
  assert.equal(views[4]!.stats.totalTokens, 0);
  assert.equal(views[5]!.stats.totalTokens, 2000);
});

test("totalCostUsd accumulates across multiple runs; non-finite cost is ignored", () => {
  const secondResult: RunResultEvent = {
    ...env(10, "2026-07-03T11:00:00.000Z"),
    type: "run.result",
    subtype: "success",
    isError: false,
    numTurns: 2,
    totalCostUsd: 0.5,
    durationMs: 2000,
  };
  const nanResult: RunResultEvent = {
    ...env(11, "2026-07-03T12:00:00.000Z"),
    type: "run.result",
    subtype: "success",
    isError: false,
    numTurns: 1,
    totalCostUsd: Number.NaN,
    durationMs: 1000,
  };

  const views = scan([runStarted, runResult, secondResult, nanResult]);
  const final = views[views.length - 1]!;

  assert.equal(final.stats.runs, 3);
  // 0.1234 + 0.5 + (NaN -> treated as 0)
  assert.ok(Math.abs(final.stats.totalCostUsd - (RESULT_COST + 0.5)) < 1e-9);
  assert.equal(final.lastResult, nanResult);
});

test("currentRunId and sessionId are tracked from the envelope", () => {
  const views = scan(SEQUENCE);

  // run.started establishes both.
  assert.equal(views[0]!.currentRunId, RUN_ID);
  assert.equal(views[0]!.sessionId, SESSION_ID);

  // Both persist across later events (even ones that omit sessionId).
  const final = views[views.length - 1]!;
  assert.equal(final.currentRunId, RUN_ID);
  assert.equal(final.sessionId, SESSION_ID);
});

test("sessionId persists when a later event omits it", () => {
  // assistant.message carries no sessionId; the established one must survive.
  const views = scan([runStarted, assistantMessage]);
  assert.equal(views[1]!.sessionId, SESSION_ID);
});

test("unknown event types are ignored without throwing and do not change status", () => {
  const before = ingestEvent(emptyProjectView(), runResult); // status: idle
  assert.equal(before.status, "idle");

  let after: ProjectView | undefined;
  assert.doesNotThrow(() => {
    after = ingestEvent(before, unknownEvent);
  });

  assert.ok(after);
  // Appended, counted, but status/stats-runs untouched by the unknown type.
  assert.equal(after!.events.length, before.events.length + 1);
  assert.equal(after!.events[after!.events.length - 1], unknownEvent);
  assert.equal(after!.status, "idle");
  assert.equal(after!.stats.runs, before.stats.runs);
  assert.equal(after!.stats.events, before.stats.events + 1);
});

test("ingestEvent is pure: it never mutates the input view", () => {
  const base = emptyProjectView();
  const snapshot = structuredClone(base);

  const next = ingestEvent(base, runStarted);

  // The input is untouched...
  assert.deepEqual(base, snapshot);
  assert.notEqual(next, base);
  assert.notEqual(next.events, base.events);
  assert.equal(base.events.length, 0);

  // ...and a second ingest off the same base does not see the first's effects.
  const parallel = ingestEvent(base, statusRunning);
  assert.equal(parallel.events.length, 1);
  assert.equal(parallel.events[0], statusRunning);
});

test("ingestEvent is IDEMPOTENT — a duplicate (runId, seq) is skipped", () => {
  // Fold the whole stream, then re-fold it entirely (as a replay would): the view
  // is unchanged — no doubled events, no inflated stats, same object identity.
  let view = emptyProjectView();
  for (const e of SEQUENCE) view = ingestEvent(view, e);
  const afterFirst = view;

  for (const e of SEQUENCE) view = ingestEvent(view, e); // replay
  assert.equal(view, afterFirst, "replaying seen events returns the same view");
  assert.equal(view.events.length, SEQUENCE.length, "no duplicated events");
  assert.equal(view.stats.events, SEQUENCE.length, "stats not double-counted");

  // A brand-new event (seq beyond what's seen for its run) is still folded.
  const more = ingestEvent(view, {
    ...env(SEQUENCE.length, "2026-07-03T10:01:00.000Z"),
    type: "assistant.message",
    text: "one more",
  } as RunnerEvent);
  assert.equal(more.events.length, SEQUENCE.length + 1);
});
