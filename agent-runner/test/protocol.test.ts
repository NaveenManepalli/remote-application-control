/**
 * protocol.test.ts — round-trip tests for the frozen wire protocol schemas
 * (src/protocol.ts).
 *
 * The contract this file locks down: for every exported zod schema, a valid
 * example must `Schema.parse(example)` successfully and return a value deep-equal
 * to what went in (no silent stripping / coercion of the fields we care about),
 * and a deliberately malformed example must throw a `ZodError`.
 *
 * Coverage is exhaustive across the three families the protocol defines:
 *   - every {@link RunnerEvent} variant (all 14) + the discriminated union,
 *   - every client -> server frame (raw inputs + WS-tagged frames + the union),
 *   - every REST DTO,
 * plus the shared enums / primitives they are built from.
 *
 * No transport, no SDK, no clock — pure schema validation, so every case is
 * deterministic.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import {
  PROTOCOL_VERSION,
  // shared enums / primitives
  PermissionModeSchema,
  PermissionBehaviorSchema,
  RunStateSchema,
  FileEditKindSchema,
  ToolInputSchema,
  PermissionSuggestionsSchema,
  // A. RunnerEvent variants
  RunStartedEventSchema,
  AssistantDeltaEventSchema,
  AssistantMessageEventSchema,
  ThinkingDeltaEventSchema,
  ToolUseEventSchema,
  ToolResultEventSchema,
  FileEditEventSchema,
  CommandRunEventSchema,
  CommandOutputEventSchema,
  PermissionRequestEventSchema,
  PermissionResolvedEventSchema,
  RunResultEventSchema,
  RunErrorEventSchema,
  StatusEventSchema,
  RunnerEventSchema,
  RunnerEventTypeSchema,
  // B. client -> server messages
  CommandInputSchema,
  PermissionDecisionSchema,
  InterruptInputSchema,
  SubscribeInputSchema,
  CommandFrameSchema,
  PermissionDecisionFrameSchema,
  InterruptFrameSchema,
  SubscribeFrameSchema,
  WsClientFrameSchema,
  // C. REST DTOs
  ProjectSummarySchema,
  RegisterProjectInputSchema,
  CreateProjectInputSchema,
  CreateOrRegisterProjectInputSchema,
  CommandAcceptedSchema,
  HealthResponseSchema,
  ProjectListResponseSchema,
  EventsPageSchema,
  OkResponseSchema,
  ErrorResponseSchema,
} from "../src/protocol.js";

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Assert the two halves of the round-trip contract for one schema:
 *   1. `valid` parses and the parsed result is deep-equal to the input.
 *   2. `malformed` throws a {@link z.ZodError}.
 *
 * `valid` is typed as the schema's inferred type, so each example is also
 * checked structurally at compile time; `malformed` is `unknown` so the bad
 * cases can violate the type freely.
 */
function checkSchema<S extends z.ZodTypeAny>(
  schema: S,
  valid: z.infer<S>,
  malformed: unknown,
): void {
  assert.deepEqual(schema.parse(valid), valid, "valid example must round-trip");
  assert.throws(
    () => schema.parse(malformed),
    z.ZodError,
    "malformed example must throw a ZodError",
  );
}

/** Assert a valid example round-trips (no malformed half). */
function assertRoundTrips<S extends z.ZodTypeAny>(
  schema: S,
  valid: z.infer<S>,
): void {
  assert.deepEqual(schema.parse(valid), valid);
}

/**
 * The envelope every {@link RunnerEvent} carries. `as const` keeps `v` pinned to
 * the literal `1` (satisfying `z.literal(PROTOCOL_VERSION)`) when spread into the
 * per-event examples below. `sessionId` is intentionally omitted here — it is
 * optional on every event except `run.started`, which adds it explicitly.
 */
const env = {
  v: PROTOCOL_VERSION,
  seq: 0,
  ts: "2026-07-04T16:00:00.000Z",
  projectId: "proj-1",
  runId: "run-1",
} as const;

/* -------------------------------------------------------------------------- */
/*  Shared enums / primitives                                                 */
/* -------------------------------------------------------------------------- */

test("shared enums and primitives round-trip; bad values throw", () => {
  checkSchema(PermissionModeSchema, "default", "not-a-mode");
  checkSchema(PermissionModeSchema, "bypassPermissions", 1);
  checkSchema(PermissionBehaviorSchema, "allow", "maybe");
  checkSchema(PermissionBehaviorSchema, "deny", null);
  checkSchema(RunStateSchema, "needs-approval", "busy");
  checkSchema(FileEditKindSchema, "multiedit", "delete");

  // ToolInputSchema is z.record(z.unknown()) — any string-keyed object.
  checkSchema(ToolInputSchema, { command: "ls", n: 3, deep: { a: [1] } }, 42);

  // PermissionSuggestionsSchema is an array of opaque objects.
  checkSchema(
    PermissionSuggestionsSchema,
    [{ type: "addRules", rules: [{ toolName: "Bash" }] }, {}],
    "not-an-array",
  );
});

/* -------------------------------------------------------------------------- */
/*  A. RunnerEvent variants                                                   */
/* -------------------------------------------------------------------------- */

test("run.started round-trips; bad permissionMode throws", () => {
  checkSchema(
    RunStartedEventSchema,
    {
      ...env,
      sessionId: "sess-1",
      type: "run.started",
      cwd: "/work/project",
      model: "claude-opus-4",
      tools: ["Read", "Write", "Bash"],
      permissionMode: "default",
    },
    // missing required sessionId AND bogus permissionMode
    {
      ...env,
      type: "run.started",
      cwd: "/work/project",
      model: "claude-opus-4",
      tools: [],
      permissionMode: "BOGUS",
    },
  );
});

test("assistant.delta round-trips; missing text throws", () => {
  checkSchema(
    AssistantDeltaEventSchema,
    { ...env, type: "assistant.delta", text: "Hel" },
    { ...env, type: "assistant.delta" },
  );
});

test("assistant.message round-trips; non-string text throws", () => {
  checkSchema(
    AssistantMessageEventSchema,
    { ...env, sessionId: "sess-1", type: "assistant.message", text: "Done." },
    { ...env, type: "assistant.message", text: 123 },
  );
});

test("thinking.delta round-trips; missing text throws", () => {
  checkSchema(
    ThinkingDeltaEventSchema,
    { ...env, type: "thinking.delta", text: "Let me reason." },
    { ...env, type: "thinking.delta" },
  );
});

test("tool.use round-trips; missing input throws", () => {
  checkSchema(
    ToolUseEventSchema,
    {
      ...env,
      type: "tool.use",
      toolUseId: "t1",
      name: "Bash",
      input: { command: "npm test" },
    },
    { ...env, type: "tool.use", toolUseId: "t1", name: "Bash" },
  );
});

test("tool.result round-trips (string + array content); non-boolean ok throws", () => {
  assertRoundTrips(ToolResultEventSchema, {
    ...env,
    type: "tool.result",
    toolUseId: "t1",
    ok: true,
    content: "PASS 12 tests",
  });
  checkSchema(
    ToolResultEventSchema,
    {
      ...env,
      type: "tool.result",
      toolUseId: "t1",
      ok: false,
      content: [{ type: "text", text: "boom" }],
    },
    {
      ...env,
      type: "tool.result",
      toolUseId: "t1",
      ok: "yes",
      content: "x",
    },
  );
});

test("file.edit round-trips (with + without summary); bad kind throws", () => {
  assertRoundTrips(FileEditEventSchema, {
    ...env,
    type: "file.edit",
    toolUseId: "t1",
    path: "src/config.ts",
    kind: "write",
    summary: "wrote config",
  });
  checkSchema(
    FileEditEventSchema,
    { ...env, type: "file.edit", toolUseId: "t1", path: "a.ts", kind: "edit" },
    { ...env, type: "file.edit", toolUseId: "t1", path: "a.ts", kind: "delete" },
  );
});

test("command.run round-trips; missing command throws", () => {
  checkSchema(
    CommandRunEventSchema,
    { ...env, type: "command.run", toolUseId: "t1", command: "npm test" },
    { ...env, type: "command.run", toolUseId: "t1" },
  );
});

test("command.output round-trips; missing output throws", () => {
  checkSchema(
    CommandOutputEventSchema,
    {
      ...env,
      type: "command.output",
      toolUseId: "t1",
      ok: true,
      output: "PASS",
    },
    { ...env, type: "command.output", toolUseId: "t1", ok: true },
  );
});

test("permission.request round-trips (with + without optionals); missing toolName throws", () => {
  assertRoundTrips(PermissionRequestEventSchema, {
    ...env,
    type: "permission.request",
    requestId: "req-1",
    toolUseId: "t1",
    toolName: "Bash",
    input: { command: "rm -rf /" },
    suggestions: [{ type: "addRules" }],
  });
  checkSchema(
    PermissionRequestEventSchema,
    {
      ...env,
      type: "permission.request",
      requestId: "req-1",
      toolName: "Bash",
      input: { command: "ls" },
    },
    { ...env, type: "permission.request", requestId: "req-1", input: {} },
  );
});

test("permission.resolved round-trips; bad behavior throws", () => {
  checkSchema(
    PermissionResolvedEventSchema,
    { ...env, type: "permission.resolved", requestId: "req-1", behavior: "allow" },
    {
      ...env,
      type: "permission.resolved",
      requestId: "req-1",
      behavior: "maybe",
    },
  );
});

test("run.result round-trips (with + without result); negative numTurns throws", () => {
  assertRoundTrips(RunResultEventSchema, {
    ...env,
    type: "run.result",
    subtype: "success",
    isError: false,
    result: "All done.",
    numTurns: 3,
    totalCostUsd: 0.0421,
    durationMs: 8123,
  });
  checkSchema(
    RunResultEventSchema,
    {
      ...env,
      type: "run.result",
      subtype: "error_max_turns",
      isError: true,
      numTurns: 25,
      totalCostUsd: 0.5,
      durationMs: 60000,
    },
    {
      ...env,
      type: "run.result",
      subtype: "success",
      isError: false,
      numTurns: -1,
      totalCostUsd: 0,
      durationMs: 0,
    },
  );
});

test("run.error round-trips; missing message throws", () => {
  checkSchema(
    RunErrorEventSchema,
    { ...env, type: "run.error", message: "spawn failed" },
    { ...env, type: "run.error" },
  );
});

test("status round-trips (with + without note); bad state throws", () => {
  assertRoundTrips(StatusEventSchema, {
    ...env,
    type: "status",
    state: "running",
    note: "compiling",
  });
  checkSchema(
    StatusEventSchema,
    { ...env, type: "status", state: "idle" },
    { ...env, type: "status", state: "sleeping" },
  );
});

test("envelope guards reject bad version, negative seq, non-datetime ts, empty ids", () => {
  const base = { ...env, type: "status", state: "idle" } as const;
  assertRoundTrips(StatusEventSchema, base);
  assert.throws(() => StatusEventSchema.parse({ ...base, v: 2 }), z.ZodError);
  assert.throws(() => StatusEventSchema.parse({ ...base, seq: -1 }), z.ZodError);
  assert.throws(() => StatusEventSchema.parse({ ...base, seq: 1.5 }), z.ZodError);
  assert.throws(
    () => StatusEventSchema.parse({ ...base, ts: "not-a-date" }),
    z.ZodError,
  );
  assert.throws(
    () => StatusEventSchema.parse({ ...base, projectId: "" }),
    z.ZodError,
  );
  assert.throws(() => StatusEventSchema.parse({ ...base, runId: "" }), z.ZodError);
});

test("RunnerEvent discriminated union accepts every variant; unknown type throws", () => {
  // One representative of each variant flows through the union unchanged.
  assertRoundTrips(RunnerEventSchema, {
    ...env,
    sessionId: "sess-1",
    type: "run.started",
    cwd: "/w",
    model: "m",
    tools: ["Read"],
    permissionMode: "plan",
  });
  assertRoundTrips(RunnerEventSchema, { ...env, type: "assistant.delta", text: "a" });
  assertRoundTrips(RunnerEventSchema, {
    ...env,
    type: "assistant.message",
    text: "b",
  });
  assertRoundTrips(RunnerEventSchema, { ...env, type: "thinking.delta", text: "c" });
  assertRoundTrips(RunnerEventSchema, {
    ...env,
    type: "tool.use",
    toolUseId: "t",
    name: "Bash",
    input: { command: "ls" },
  });
  assertRoundTrips(RunnerEventSchema, {
    ...env,
    type: "tool.result",
    toolUseId: "t",
    ok: true,
    content: "ok",
  });
  assertRoundTrips(RunnerEventSchema, {
    ...env,
    type: "file.edit",
    toolUseId: "t",
    path: "a.ts",
    kind: "write",
  });
  assertRoundTrips(RunnerEventSchema, {
    ...env,
    type: "command.run",
    toolUseId: "t",
    command: "ls",
  });
  assertRoundTrips(RunnerEventSchema, {
    ...env,
    type: "command.output",
    toolUseId: "t",
    ok: true,
    output: "out",
  });
  assertRoundTrips(RunnerEventSchema, {
    ...env,
    type: "permission.request",
    requestId: "r",
    toolName: "Bash",
    input: { command: "rm" },
  });
  assertRoundTrips(RunnerEventSchema, {
    ...env,
    type: "permission.resolved",
    requestId: "r",
    behavior: "deny",
  });
  assertRoundTrips(RunnerEventSchema, {
    ...env,
    type: "run.result",
    subtype: "success",
    isError: false,
    numTurns: 1,
    totalCostUsd: 0.01,
    durationMs: 10,
  });
  assertRoundTrips(RunnerEventSchema, { ...env, type: "run.error", message: "x" });
  assertRoundTrips(RunnerEventSchema, { ...env, type: "status", state: "idle" });

  // An unmodelled discriminant is rejected by the union.
  assert.throws(
    () => RunnerEventSchema.parse({ ...env, type: "totally.unknown" }),
    z.ZodError,
  );
});

test("RunnerEventType enum round-trips; unknown discriminant throws", () => {
  checkSchema(RunnerEventTypeSchema, "permission.request", "permission.unknown");
  checkSchema(RunnerEventTypeSchema, "status", 0);
});

/* -------------------------------------------------------------------------- */
/*  B. Client -> server messages                                              */
/* -------------------------------------------------------------------------- */

test("CommandInput round-trips (with + without optionals); empty text throws", () => {
  assertRoundTrips(CommandInputSchema, {
    text: "build the thing",
    model: "claude-opus-4",
    permissionMode: "acceptEdits",
    resume: "sess-prev",
  });
  checkSchema(CommandInputSchema, { text: "hi" }, { text: "" });
});

test("PermissionDecision round-trips (with + without optionals); bad behavior throws", () => {
  assertRoundTrips(PermissionDecisionSchema, {
    requestId: "req-1",
    behavior: "allow",
    updatedInput: { command: "ls -la" },
    message: "ok",
  });
  checkSchema(
    PermissionDecisionSchema,
    { requestId: "req-1", behavior: "deny" },
    { requestId: "req-1", behavior: "meh" },
  );
});

test("InterruptInput (strict) round-trips empty; extra key throws", () => {
  checkSchema(InterruptInputSchema, {}, { extra: 1 });
});

test("SubscribeInput round-trips; empty projectId throws", () => {
  checkSchema(SubscribeInputSchema, { projectId: "proj-1" }, { projectId: "" });
});

test("WS client frames round-trip; malformed frames throw", () => {
  checkSchema(
    CommandFrameSchema,
    { type: "command", text: "hi" },
    { type: "command" },
  );
  checkSchema(
    PermissionDecisionFrameSchema,
    { type: "permission.decision", requestId: "r", behavior: "deny" },
    { type: "permission.decision", requestId: "r" },
  );
  checkSchema(InterruptFrameSchema, { type: "interrupt" }, { type: "interrupt?" });
  checkSchema(
    SubscribeFrameSchema,
    { type: "subscribe", projectId: "p1" },
    { type: "subscribe", projectId: "" },
  );
});

test("WsClientFrame discriminated union accepts each frame; unknown type throws", () => {
  assertRoundTrips(WsClientFrameSchema, { type: "command", text: "go" });
  assertRoundTrips(WsClientFrameSchema, {
    type: "permission.decision",
    requestId: "r",
    behavior: "allow",
  });
  assertRoundTrips(WsClientFrameSchema, { type: "interrupt" });
  assertRoundTrips(WsClientFrameSchema, { type: "subscribe", projectId: "p1" });
  assert.throws(
    () => WsClientFrameSchema.parse({ type: "unknown", text: "x" }),
    z.ZodError,
  );
});

/* -------------------------------------------------------------------------- */
/*  C. REST DTOs                                                              */
/* -------------------------------------------------------------------------- */

const projectSummaryExample = {
  id: "proj-1",
  name: "My Project",
  path: "/work/project",
  createdAt: "2026-07-04T16:00:00.000Z",
  lastRunId: "run-1",
  status: "idle",
} as const;

test("ProjectSummary round-trips (with + without lastRunId); bad createdAt throws", () => {
  assertRoundTrips(ProjectSummarySchema, projectSummaryExample);
  checkSchema(
    ProjectSummarySchema,
    {
      id: "proj-2",
      name: "Other",
      path: "/x",
      createdAt: "2026-07-04T16:00:00.000Z",
      status: "running",
    },
    {
      id: "proj-2",
      name: "Other",
      path: "/x",
      createdAt: "not-a-date",
      status: "idle",
    },
  );
});

test("RegisterProjectInput round-trips; missing path throws", () => {
  checkSchema(
    RegisterProjectInputSchema,
    { name: "existing", path: "/work/existing" },
    { name: "existing" },
  );
});

test("CreateProjectInput round-trips (with + without optionals); missing name throws", () => {
  assertRoundTrips(CreateProjectInputSchema, {
    name: "new-app",
    idea: "a todo app",
    layers: "api:node:3000,web:react:5173",
    dir: "/work/new-app",
  });
  checkSchema(CreateProjectInputSchema, { name: "minimal" }, {});
});

test("CreateOrRegisterProjectInput union accepts both branches; missing name throws", () => {
  // Register branch (carries path).
  assertRoundTrips(CreateOrRegisterProjectInputSchema, {
    name: "reg",
    path: "/work/reg",
  });
  // Create branch (no path).
  assertRoundTrips(CreateOrRegisterProjectInputSchema, {
    name: "cre",
    idea: "pitch",
  });
  assert.throws(
    () => CreateOrRegisterProjectInputSchema.parse({}),
    z.ZodError,
  );
});

test("CommandAccepted round-trips (with + without sessionId); missing runId throws", () => {
  assertRoundTrips(CommandAcceptedSchema, { runId: "run-1", sessionId: "sess-1" });
  checkSchema(CommandAcceptedSchema, { runId: "run-1" }, {});
});

test("HealthResponse round-trips; wrong protocolVersion throws", () => {
  checkSchema(
    HealthResponseSchema,
    {
      ok: true,
      name: "agent-runner",
      version: "0.1.0",
      protocolVersion: PROTOCOL_VERSION,
      uptimeMs: 1234,
    },
    {
      ok: true,
      name: "agent-runner",
      version: "0.1.0",
      protocolVersion: 2,
      uptimeMs: 1234,
    },
  );
});

test("ProjectListResponse round-trips; non-array projects throws", () => {
  checkSchema(
    ProjectListResponseSchema,
    { projects: [projectSummaryExample] },
    { projects: "nope" },
  );
});

test("EventsPage round-trips (nested events); an invalid nested event throws", () => {
  checkSchema(
    EventsPageSchema,
    {
      runId: "run-1",
      since: 0,
      nextSeq: 1,
      events: [{ ...env, type: "status", state: "idle" }],
    },
    {
      runId: "run-1",
      since: 0,
      nextSeq: 1,
      events: [{ ...env, type: "status", state: "sleeping" }],
    },
  );
});

test("OkResponse round-trips; ok:false throws", () => {
  checkSchema(OkResponseSchema, { ok: true }, { ok: false });
});

test("ErrorResponse round-trips (with + without code); missing error throws", () => {
  assertRoundTrips(ErrorResponseSchema, { error: "boom", code: "E_BOOM" });
  checkSchema(ErrorResponseSchema, { error: "boom" }, {});
});
