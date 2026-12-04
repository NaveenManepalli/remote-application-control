/**
 * protocol.test.ts — round-trip / rejection tests for the relay's FULL wire
 * protocol (src/protocol.ts).
 *
 * The contract locked down here, for every exported zod schema: a valid example
 * `Schema.parse(example)`s successfully and returns a value deep-equal to the
 * input (no silent stripping / coercion of fields we care about), and a
 * deliberately malformed example throws a `ZodError`.
 *
 * Coverage spans every family the relay speaks:
 *   - the {@link RunnerEvent} ENVELOPE + the PASS-THROUGH contract (a well-
 *     enveloped event of an UNKNOWN `type`, with an arbitrary payload, must
 *     survive verbatim — this is the whole point of the relay), plus a
 *     representative of the typed known-event catalogue,
 *   - the client -> relay inputs + WS frames + the `WsClientFrame` union,
 *   - the runner-gateway frame unions (both directions) + every member frame,
 *   - the client-auth / admin DTOs,
 *   - the client-facing REST DTOs,
 * plus the shared enums / primitives they are built from.
 *
 * No transport, no SQLite, no clock — pure schema validation, fully deterministic.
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
  // A. RunnerEvent envelope + pass-through + typed catalogue
  RunnerEventEnvelopeSchema,
  RunnerEventSchema,
  RunStartedEventSchema,
  StatusEventSchema,
  PermissionRequestEventSchema,
  KnownRunnerEventSchema,
  RunnerEventTypeSchema,
  type RunnerEvent,
  // B. client -> relay messages + WS frames
  CommandInputSchema,
  PermissionDecisionSchema,
  InterruptInputSchema,
  SubscribeInputSchema,
  SubscribeFrameSchema,
  CommandFrameSchema,
  PermissionDecisionFrameSchema,
  InterruptFrameSchema,
  WsClientFrameSchema,
  // C. REST DTOs
  ProjectSummarySchema,
  RegisterProjectInputSchema,
  CreateProjectInputSchema,
  CreateOrRegisterProjectInputSchema,
  CommandAcceptedSchema,
  EventsPageSchema,
  HealthResponseSchema,
  ProjectListResponseSchema,
  OkResponseSchema,
  ErrorResponseSchema,
  // D. client-auth + admin DTOs
  TokenKindSchema,
  TokenResponseSchema,
  EnrollmentTokenResponseSchema,
  MintClientTokenInputSchema,
  MintEnrollmentTokenInputSchema,
  // E. runner-gateway frames — runner -> relay
  EnrollFrameSchema,
  HelloFrameSchema,
  ProjectsFrameSchema,
  EventFrameSchema,
  CommandAcceptedFrameSchema,
  PongFrameSchema,
  RunnerToRelayFrameSchema,
  // E. runner-gateway frames — relay -> runner
  EnrolledFrameSchema,
  ReadyFrameSchema,
  GatewayErrorFrameSchema,
  CommandFrameToRunnerSchema,
  PermissionDecisionFrameToRunnerSchema,
  InterruptFrameToRunnerSchema,
  PingFrameSchema,
  RelayToRunnerFrameSchema,
} from "../src/protocol.js";

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Assert both halves of the round-trip contract for one schema:
 *   1. `valid` parses and the result is deep-equal to the input.
 *   2. `malformed` throws a {@link z.ZodError}.
 *
 * `valid` is typed as the schema's inferred type (a compile-time structural
 * check on every good example); `malformed` is `unknown` so the bad cases can
 * violate the type freely.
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
 * The strict envelope every {@link RunnerEvent} carries. `as const` pins `v` to
 * the literal `1` (satisfying `z.literal(PROTOCOL_VERSION)`) when spread into the
 * examples below. `sessionId` is intentionally omitted (optional on every event
 * except `run.started`).
 */
const env = {
  v: PROTOCOL_VERSION,
  seq: 0,
  ts: "2026-07-04T16:00:00.000Z",
  projectId: "proj-1",
  runId: "run-1",
} as const;

/** A well-enveloped event of a KNOWN type (reused by nested-event tests). */
const knownEvent: RunnerEvent = { ...env, type: "status", state: "idle" };

/**
 * A well-enveloped event of an UNKNOWN type with an arbitrary payload — the
 * pass-through case the relay is built around.
 */
const passThroughEvent: RunnerEvent = {
  ...env,
  seq: 7,
  type: "telemetry.custom.v2",
  cpuPct: 42,
  labels: ["a", "b"],
  nested: { deep: { ok: true } },
};

/* -------------------------------------------------------------------------- */
/*  Shared enums / primitives                                                 */
/* -------------------------------------------------------------------------- */

test("shared enums and primitives round-trip; bad values throw", () => {
  checkSchema(PermissionModeSchema, "default", "not-a-mode");
  checkSchema(PermissionModeSchema, "bypassPermissions", 1);
  checkSchema(PermissionModeSchema, "dontAsk", null);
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
/*  A. RunnerEvent — envelope, pass-through, typed catalogue                   */
/* -------------------------------------------------------------------------- */

test("RunnerEventEnvelope round-trips; bad version / seq / ts / ids throw", () => {
  const base = { ...env, type: "status" };
  assertRoundTrips(RunnerEventEnvelopeSchema, base);
  // The optional sessionId is honoured when present.
  assertRoundTrips(RunnerEventEnvelopeSchema, { ...base, sessionId: "sess-1" });

  assert.throws(() => RunnerEventEnvelopeSchema.parse({ ...base, v: 2 }), z.ZodError);
  assert.throws(
    () => RunnerEventEnvelopeSchema.parse({ ...base, seq: -1 }),
    z.ZodError,
  );
  assert.throws(
    () => RunnerEventEnvelopeSchema.parse({ ...base, seq: 1.5 }),
    z.ZodError,
  );
  assert.throws(
    () => RunnerEventEnvelopeSchema.parse({ ...base, ts: "not-a-date" }),
    z.ZodError,
  );
  assert.throws(
    () => RunnerEventEnvelopeSchema.parse({ ...base, projectId: "" }),
    z.ZodError,
  );
  assert.throws(
    () => RunnerEventEnvelopeSchema.parse({ ...base, runId: "" }),
    z.ZodError,
  );
  assert.throws(
    () => RunnerEventEnvelopeSchema.parse({ ...base, type: "" }),
    z.ZodError,
  );
  // Missing `type` entirely.
  assert.throws(() => RunnerEventEnvelopeSchema.parse({ ...env }), z.ZodError);
});

test("RunnerEvent PASSES THROUGH an unknown type with its payload intact", () => {
  // A known-type event survives verbatim (payload preserved by .passthrough()).
  assert.deepEqual(RunnerEventSchema.parse(knownEvent), knownEvent);

  // The forward-compat contract: an UNKNOWN `type` is accepted, not rejected,
  // and every payload field survives unchanged.
  assert.deepEqual(RunnerEventSchema.parse(passThroughEvent), passThroughEvent);

  // A brand-new type with no payload also passes.
  const bare: RunnerEvent = { ...env, type: "some.future.event" };
  assert.deepEqual(RunnerEventSchema.parse(bare), bare);
});

test("RunnerEvent still validates the envelope STRICTLY", () => {
  // Pass-through applies to the payload only — a broken envelope still throws,
  // even for an otherwise-plausible unknown type.
  assert.throws(
    () => RunnerEventSchema.parse({ ...env, v: 2, type: "telemetry.custom" }),
    z.ZodError,
  );
  assert.throws(
    () => RunnerEventSchema.parse({ ...env, seq: -1, type: "telemetry.custom" }),
    z.ZodError,
  );
  assert.throws(
    () => RunnerEventSchema.parse({ ...env, ts: "nope", type: "telemetry.custom" }),
    z.ZodError,
  );
  assert.throws(
    () => RunnerEventSchema.parse({ ...env, projectId: "", type: "telemetry" }),
    z.ZodError,
  );
  // Missing `type` fails even though the rest of the envelope is fine.
  assert.throws(() => RunnerEventSchema.parse({ ...env }), z.ZodError);
});

test("typed known-event catalogue: run.started + a KnownRunnerEvent representative", () => {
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
    // missing required sessionId AND a bogus permissionMode
    {
      ...env,
      type: "run.started",
      cwd: "/w",
      model: "m",
      tools: [],
      permissionMode: "BOGUS",
    },
  );

  // The discriminated known catalogue accepts a modelled type…
  assertRoundTrips(KnownRunnerEventSchema, {
    ...env,
    type: "status",
    state: "running",
    note: "compiling",
  });
  // …and REJECTS an unknown discriminant (the typed view is not the gatekeeper).
  assert.throws(
    () => KnownRunnerEventSchema.parse({ ...env, type: "telemetry.custom" }),
    z.ZodError,
  );
});

test("RunnerEventType enum round-trips; unknown discriminant throws", () => {
  checkSchema(RunnerEventTypeSchema, "permission.request", "permission.unknown");
  checkSchema(RunnerEventTypeSchema, "status", 0);
});

/* -------------------------------------------------------------------------- */
/*  B. Client -> relay messages + WS frames                                   */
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

test("SubscribeInput round-trips (with + without since); empty projectId throws", () => {
  assertRoundTrips(SubscribeInputSchema, { projectId: "proj-1", since: 12 });
  checkSchema(SubscribeInputSchema, { projectId: "proj-1" }, { projectId: "" });
});

test("WS client frames round-trip; malformed frames throw", () => {
  checkSchema(
    SubscribeFrameSchema,
    { type: "subscribe", projectId: "p1", since: 3 },
    { type: "subscribe", projectId: "" },
  );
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
});

test("WsClientFrame discriminated union accepts each frame; unknown type throws", () => {
  assertRoundTrips(WsClientFrameSchema, { type: "subscribe", projectId: "p1" });
  assertRoundTrips(WsClientFrameSchema, { type: "command", text: "go" });
  assertRoundTrips(WsClientFrameSchema, {
    type: "permission.decision",
    requestId: "r",
    behavior: "allow",
  });
  assertRoundTrips(WsClientFrameSchema, { type: "interrupt" });
  assert.throws(
    () => WsClientFrameSchema.parse({ type: "unknown", text: "x" }),
    z.ZodError,
  );
});

/* -------------------------------------------------------------------------- */
/*  C. Client-facing REST DTOs                                                */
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

test("CreateOrRegisterProjectInput union accepts both branches; empty object throws", () => {
  assertRoundTrips(CreateOrRegisterProjectInputSchema, {
    name: "reg",
    path: "/work/reg",
  });
  assertRoundTrips(CreateOrRegisterProjectInputSchema, {
    name: "cre",
    idea: "pitch",
  });
  assert.throws(() => CreateOrRegisterProjectInputSchema.parse({}), z.ZodError);
});

test("CommandAccepted round-trips (with + without sessionId); missing runId throws", () => {
  assertRoundTrips(CommandAcceptedSchema, { runId: "run-1", sessionId: "sess-1" });
  checkSchema(CommandAcceptedSchema, { runId: "run-1" }, {});
});

test("EventsPage round-trips (pass-through nested events); a bad nested envelope throws", () => {
  assertRoundTrips(EventsPageSchema, {
    runId: "run-1",
    since: 0,
    nextSeq: 7,
    events: [knownEvent, passThroughEvent],
  });
  assert.throws(
    () =>
      EventsPageSchema.parse({
        runId: "run-1",
        since: 0,
        nextSeq: 1,
        events: [{ ...env, v: 2, type: "status" }],
      }),
    z.ZodError,
  );
});

test("HealthResponse round-trips (with + without runnersOnline); wrong protocolVersion throws", () => {
  assertRoundTrips(HealthResponseSchema, {
    ok: true,
    name: "@rac/control-relay",
    version: "0.1.0",
    protocolVersion: PROTOCOL_VERSION,
    uptimeMs: 1234,
    runnersOnline: 2,
  });
  checkSchema(
    HealthResponseSchema,
    {
      ok: true,
      name: "@rac/control-relay",
      version: "0.1.0",
      protocolVersion: PROTOCOL_VERSION,
      uptimeMs: 1234,
    },
    {
      ok: true,
      name: "@rac/control-relay",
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

test("OkResponse round-trips; ok:false throws", () => {
  checkSchema(OkResponseSchema, { ok: true }, { ok: false });
});

test("ErrorResponse round-trips (with + without code); missing error throws", () => {
  assertRoundTrips(ErrorResponseSchema, { error: "boom", code: "E_BOOM" });
  checkSchema(ErrorResponseSchema, { error: "boom" }, {});
});

/* -------------------------------------------------------------------------- */
/*  D. Client-auth + admin DTOs                                               */
/* -------------------------------------------------------------------------- */

test("TokenKind round-trips; unknown kind throws", () => {
  checkSchema(TokenKindSchema, "client", "runner");
  checkSchema(TokenKindSchema, "enrollment", 0);
});

test("TokenResponse round-trips (with + without expiresAt); bad kind throws", () => {
  assertRoundTrips(TokenResponseSchema, {
    token: "ct_abc",
    kind: "client",
    expiresAt: "2026-07-04T16:00:00.000Z",
  });
  checkSchema(
    TokenResponseSchema,
    { token: "ct_abc", kind: "client" },
    { token: "ct_abc", kind: "admin" },
  );
});

test("EnrollmentTokenResponse round-trips; bad expiresAt throws", () => {
  assertRoundTrips(EnrollmentTokenResponseSchema, {
    enrollmentToken: "et_abc",
    expiresAt: "2026-07-04T16:15:00.000Z",
  });
  checkSchema(
    EnrollmentTokenResponseSchema,
    { enrollmentToken: "et_abc" },
    { enrollmentToken: "et_abc", expiresAt: "not-a-date" },
  );
});

test("MintClientTokenInput round-trips (empty + labelled); non-string label throws", () => {
  assertRoundTrips(MintClientTokenInputSchema, {});
  checkSchema(
    MintClientTokenInputSchema,
    { label: "my phone" },
    { label: 123 },
  );
});

test("MintEnrollmentTokenInput round-trips (empty + named); non-string name throws", () => {
  assertRoundTrips(MintEnrollmentTokenInputSchema, {});
  checkSchema(
    MintEnrollmentTokenInputSchema,
    { name: "dev-box" },
    { name: 123 },
  );
});

/* -------------------------------------------------------------------------- */
/*  E. Runner-gateway frames — runner -> relay                                */
/* -------------------------------------------------------------------------- */

test("EnrollFrame round-trips (with + without runnerId); missing token / empty name throws", () => {
  assertRoundTrips(EnrollFrameSchema, {
    type: "enroll",
    enrollmentToken: "et_abc",
    name: "dev-box",
    runnerId: "runner-1",
  });
  checkSchema(
    EnrollFrameSchema,
    { type: "enroll", enrollmentToken: "et_abc", name: "dev-box" },
    { type: "enroll", enrollmentToken: "et_abc", name: "" },
  );
});

test("HelloFrame round-trips; missing runnerToken throws", () => {
  checkSchema(
    HelloFrameSchema,
    { type: "hello", runnerToken: "rt_abc" },
    { type: "hello" },
  );
});

test("ProjectsFrame round-trips; non-array / invalid summary throws", () => {
  assertRoundTrips(ProjectsFrameSchema, {
    type: "projects",
    projects: [projectSummaryExample],
  });
  assert.throws(
    () => ProjectsFrameSchema.parse({ type: "projects", projects: "nope" }),
    z.ZodError,
  );
  assert.throws(
    () =>
      ProjectsFrameSchema.parse({
        type: "projects",
        projects: [{ id: "p", name: "n", path: "x", createdAt: "bad", status: "idle" }],
      }),
    z.ZodError,
  );
});

test("EventFrame round-trips (known + pass-through event); bad event envelope throws", () => {
  assertRoundTrips(EventFrameSchema, { type: "event", event: knownEvent });
  assertRoundTrips(EventFrameSchema, { type: "event", event: passThroughEvent });
  assert.throws(
    () =>
      EventFrameSchema.parse({
        type: "event",
        event: { ...env, v: 2, type: "status" },
      }),
    z.ZodError,
  );
});

test("CommandAcceptedFrame round-trips (ack + error variants); empty commandId throws", () => {
  assertRoundTrips(CommandAcceptedFrameSchema, {
    type: "command.accepted",
    commandId: "cmd_1",
    runId: "run-9",
    sessionId: "sess-1",
  });
  assertRoundTrips(CommandAcceptedFrameSchema, {
    type: "command.accepted",
    commandId: "cmd_1",
    error: "could not start run",
  });
  checkSchema(
    CommandAcceptedFrameSchema,
    { type: "command.accepted", commandId: "cmd_1" },
    { type: "command.accepted", commandId: "" },
  );
});

test("PongFrame round-trips; wrong type throws", () => {
  checkSchema(PongFrameSchema, { type: "pong" }, { type: "ping" });
});

test("RunnerToRelayFrame union accepts every member; unknown type throws", () => {
  assertRoundTrips(RunnerToRelayFrameSchema, {
    type: "enroll",
    enrollmentToken: "et",
    name: "dev-box",
  });
  assertRoundTrips(RunnerToRelayFrameSchema, {
    type: "hello",
    runnerToken: "rt",
  });
  assertRoundTrips(RunnerToRelayFrameSchema, {
    type: "projects",
    projects: [projectSummaryExample],
  });
  assertRoundTrips(RunnerToRelayFrameSchema, { type: "event", event: knownEvent });
  assertRoundTrips(RunnerToRelayFrameSchema, {
    type: "command.accepted",
    commandId: "cmd_1",
    runId: "run-9",
  });
  assertRoundTrips(RunnerToRelayFrameSchema, { type: "pong" });
  assert.throws(
    () => RunnerToRelayFrameSchema.parse({ type: "totally.unknown" }),
    z.ZodError,
  );
});

/* -------------------------------------------------------------------------- */
/*  E. Runner-gateway frames — relay -> runner                                */
/* -------------------------------------------------------------------------- */

test("EnrolledFrame round-trips; empty runnerToken throws", () => {
  checkSchema(
    EnrolledFrameSchema,
    { type: "enrolled", runnerToken: "rt_abc", runnerId: "runner-1" },
    { type: "enrolled", runnerToken: "", runnerId: "runner-1" },
  );
});

test("ReadyFrame round-trips; empty runnerId throws", () => {
  checkSchema(
    ReadyFrameSchema,
    { type: "ready", runnerId: "runner-1" },
    { type: "ready", runnerId: "" },
  );
});

test("GatewayErrorFrame round-trips (with + without code); missing message throws", () => {
  assertRoundTrips(GatewayErrorFrameSchema, {
    type: "error",
    message: "bad token",
    code: "bad_token",
  });
  checkSchema(
    GatewayErrorFrameSchema,
    { type: "error", message: "boom" },
    { type: "error" },
  );
});

test("CommandFrameToRunner round-trips; missing projectId / bad input throws", () => {
  assertRoundTrips(CommandFrameToRunnerSchema, {
    type: "command",
    commandId: "cmd_1",
    projectId: "proj-1",
    input: { text: "do it", permissionMode: "plan" },
  });
  checkSchema(
    CommandFrameToRunnerSchema,
    {
      type: "command",
      commandId: "cmd_1",
      projectId: "proj-1",
      input: { text: "hi" },
    },
    {
      type: "command",
      commandId: "cmd_1",
      projectId: "proj-1",
      input: { text: "" }, // empty command text is invalid
    },
  );
});

test("PermissionDecisionFrameToRunner round-trips (with + without optionals); bad behavior throws", () => {
  assertRoundTrips(PermissionDecisionFrameToRunnerSchema, {
    type: "permission.decision",
    projectId: "proj-1",
    runId: "run-1",
    requestId: "req-1",
    behavior: "allow",
    updatedInput: { command: "ls -la" },
    message: "ok",
  });
  checkSchema(
    PermissionDecisionFrameToRunnerSchema,
    {
      type: "permission.decision",
      projectId: "proj-1",
      runId: "run-1",
      requestId: "req-1",
      behavior: "deny",
    },
    {
      type: "permission.decision",
      projectId: "proj-1",
      runId: "run-1",
      requestId: "req-1",
      behavior: "meh",
    },
  );
});

test("InterruptFrameToRunner round-trips; empty runId throws", () => {
  checkSchema(
    InterruptFrameToRunnerSchema,
    { type: "interrupt", projectId: "proj-1", runId: "run-1" },
    { type: "interrupt", projectId: "proj-1", runId: "" },
  );
});

test("PingFrame round-trips; wrong type throws", () => {
  checkSchema(PingFrameSchema, { type: "ping" }, { type: "pong" });
});

test("RelayToRunnerFrame union accepts every member; unknown type throws", () => {
  assertRoundTrips(RelayToRunnerFrameSchema, {
    type: "enrolled",
    runnerToken: "rt",
    runnerId: "runner-1",
  });
  assertRoundTrips(RelayToRunnerFrameSchema, { type: "ready", runnerId: "runner-1" });
  assertRoundTrips(RelayToRunnerFrameSchema, { type: "error", message: "boom" });
  assertRoundTrips(RelayToRunnerFrameSchema, {
    type: "command",
    commandId: "cmd_1",
    projectId: "proj-1",
    input: { text: "hi" },
  });
  assertRoundTrips(RelayToRunnerFrameSchema, {
    type: "permission.decision",
    projectId: "proj-1",
    runId: "run-1",
    requestId: "req-1",
    behavior: "allow",
  });
  assertRoundTrips(RelayToRunnerFrameSchema, {
    type: "interrupt",
    projectId: "proj-1",
    runId: "run-1",
  });
  assertRoundTrips(RelayToRunnerFrameSchema, { type: "ping" });
  assert.throws(
    () => RelayToRunnerFrameSchema.parse({ type: "totally.unknown" }),
    z.ZodError,
  );
});
