/**
 * protocol.ts — the FROZEN wire protocol for the Agent Runner (Phase 2).
 *
 * This single module is the source of truth for every byte that crosses the
 * Agent Runner boundary:
 *
 *   • RunnerEvent      — server -> client structured event stream (WS + replay)
 *   • Client frames    — client -> server messages (WS frames AND REST bodies)
 *   • REST DTOs        — request/response bodies for the control API
 *
 * It is deliberately transport-agnostic. The exact same schemas are reused by:
 *   - the local WebSocket server (`GET /ws`)
 *   - the local REST server (actions + event replay)
 *   - the Phase-3 Control Relay, which brokers these frames phone <-> runner.
 *
 * Everything is defined once as a zod schema and its TypeScript type is
 * *inferred* from that schema, so the runtime validator and the compile-time
 * types can never drift. Every schema is exported as `<Name>Schema` and its
 * type as `<Name>`.
 *
 * Design notes tied to the Claude Agent SDK ground truth:
 *   - `permissionMode` values mirror the SDK `PermissionMode` union exactly.
 *   - Tool inputs are opaque `Record<string, unknown>` (SDK `canUseTool` input).
 *   - `run.result` mirrors the SDK `SDKResultMessage` end-of-turn summary.
 *   - `suggestions` on a permission request are the SDK `PermissionUpdate[]`,
 *     passed through untyped so the wire never couples to the SDK's internal
 *     permission-update shape.
 */

import { z } from "zod";

/* -------------------------------------------------------------------------- */
/*  Protocol version                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Wire-protocol major version. Bumped only on a breaking envelope change.
 * Stamped onto every {@link RunnerEvent} as `v`.
 */
export const PROTOCOL_VERSION = 1 as const;
export type ProtocolVersion = typeof PROTOCOL_VERSION;

/* -------------------------------------------------------------------------- */
/*  Shared enums / primitives                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Permission mode — a 1:1 mirror of the SDK `PermissionMode` union
 * (`@anthropic-ai/claude-agent-sdk`). Drives `options.permissionMode`.
 *   - default          prompt for dangerous ops (relayed to the phone)
 *   - acceptEdits      auto-accept file edits
 *   - bypassPermissions skip all checks
 *   - plan             planning only, no tool execution
 *   - dontAsk          never prompt; deny if not pre-approved
 *   - auto             model-classifier approves/denies
 */
export const PermissionModeSchema = z.enum([
  "default",
  "acceptEdits",
  "bypassPermissions",
  "plan",
  "dontAsk",
  "auto",
]);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

/** The two terminal outcomes of a permission prompt. */
export const PermissionBehaviorSchema = z.enum(["allow", "deny"]);
export type PermissionBehavior = z.infer<typeof PermissionBehaviorSchema>;

/**
 * Coarse run / project state, matching the mobile "status dot"
 * (idle · running · needs-approval). Reused by the `status` event and by
 * {@link ProjectSummarySchema}.
 */
export const RunStateSchema = z.enum(["idle", "running", "needs-approval"]);
export type RunState = z.infer<typeof RunStateSchema>;

/** Which file-mutating tool produced a `file.edit` event. */
export const FileEditKindSchema = z.enum(["write", "edit", "multiedit"]);
export type FileEditKind = z.infer<typeof FileEditKindSchema>;

/**
 * Opaque tool input — the SDK hands tool inputs to `canUseTool` as
 * `Record<string, unknown>`; we forward them verbatim so the wire never has to
 * know a given tool's schema.
 */
export const ToolInputSchema = z.record(z.unknown());
export type ToolInput = z.infer<typeof ToolInputSchema>;

/**
 * Permission "suggestions" — the SDK `PermissionUpdate[]` offered alongside a
 * prompt ("always allow …"). Passed through as opaque objects so the phone can
 * render / echo them back without this protocol depending on the SDK's
 * internal permission-update union.
 */
export const PermissionSuggestionsSchema = z.array(z.record(z.unknown()));
export type PermissionSuggestions = z.infer<typeof PermissionSuggestionsSchema>;

/* -------------------------------------------------------------------------- */
/*  A. RunnerEvent — server -> client structured event stream                 */
/* -------------------------------------------------------------------------- */

/**
 * The common envelope every event carries. `type` and the per-event payload
 * are added by each concrete member below.
 *
 *   v         — protocol version (always {@link PROTOCOL_VERSION})
 *   seq       — monotonically increasing per-run sequence number (0-based).
 *               Used for gap detection and `?since=` replay.
 *   ts        — ISO-8601 UTC timestamp the event was emitted.
 *   projectId — the project the run belongs to.
 *   runId     — the run (one prompt/turn set) this event belongs to.
 *   sessionId — the SDK session id; absent until `run.started` establishes it.
 */
const envelopeBase = {
  v: z.literal(PROTOCOL_VERSION),
  seq: z.number().int().nonnegative(),
  ts: z.string().datetime(),
  projectId: z.string().min(1),
  runId: z.string().min(1),
  sessionId: z.string().optional(),
} as const;

/**
 * `run.started` — first event of a run. Carries the SDK `system/init` summary.
 * Note `sessionId` is *required* here (this is the event that establishes it).
 */
export const RunStartedEventSchema = z.object({
  ...envelopeBase,
  sessionId: z.string().min(1),
  type: z.literal("run.started"),
  cwd: z.string(),
  model: z.string(),
  tools: z.array(z.string()),
  permissionMode: PermissionModeSchema,
});
export type RunStartedEvent = z.infer<typeof RunStartedEventSchema>;

/** `assistant.delta` — token-level streamed assistant text (partial message). */
export const AssistantDeltaEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("assistant.delta"),
  text: z.string(),
});
export type AssistantDeltaEvent = z.infer<typeof AssistantDeltaEventSchema>;

/** `assistant.message` — a completed assistant text block (final, not a delta). */
export const AssistantMessageEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("assistant.message"),
  text: z.string(),
});
export type AssistantMessageEvent = z.infer<typeof AssistantMessageEventSchema>;

/** `thinking.delta` — streamed extended-thinking text (from `thinking` blocks). */
export const ThinkingDeltaEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("thinking.delta"),
  text: z.string(),
});
export type ThinkingDeltaEvent = z.infer<typeof ThinkingDeltaEventSchema>;

/** `tool.use` — the agent invoked a tool (from an assistant `tool_use` block). */
export const ToolUseEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("tool.use"),
  toolUseId: z.string(),
  name: z.string(),
  input: ToolInputSchema,
});
export type ToolUseEvent = z.infer<typeof ToolUseEventSchema>;

/**
 * `tool.result` — a tool finished (from a user `tool_result` block).
 *   ok      — `!is_error`
 *   content — the result payload: a string, or the raw block array for
 *             structured/multimodal results.
 */
export const ToolResultEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("tool.result"),
  toolUseId: z.string(),
  ok: z.boolean(),
  content: z.union([z.string(), z.array(z.unknown())]),
});
export type ToolResultEvent = z.infer<typeof ToolResultEventSchema>;

/**
 * `file.edit` — a semantic view of a Write/Edit/MultiEdit tool call, so the
 * phone's activity feed can show "edited src/foo.ts" without parsing tool input.
 */
export const FileEditEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("file.edit"),
  toolUseId: z.string(),
  path: z.string(),
  kind: FileEditKindSchema,
  summary: z.string().optional(),
});
export type FileEditEvent = z.infer<typeof FileEditEventSchema>;

/** `command.run` — a semantic view of a Bash tool call (the command line). */
export const CommandRunEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("command.run"),
  toolUseId: z.string(),
  command: z.string(),
});
export type CommandRunEvent = z.infer<typeof CommandRunEventSchema>;

/** `command.output` — the result of a Bash tool call. */
export const CommandOutputEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("command.output"),
  toolUseId: z.string(),
  ok: z.boolean(),
  output: z.string(),
});
export type CommandOutputEvent = z.infer<typeof CommandOutputEventSchema>;

/**
 * `permission.request` — the SDK `canUseTool` fell through to a prompt. The
 * run is now blocked (needs-approval) until a matching {@link PermissionDecision}
 * arrives (keyed by `requestId`).
 */
export const PermissionRequestEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("permission.request"),
  requestId: z.string(),
  toolUseId: z.string().optional(),
  toolName: z.string(),
  input: ToolInputSchema,
  suggestions: PermissionSuggestionsSchema.optional(),
});
export type PermissionRequestEvent = z.infer<typeof PermissionRequestEventSchema>;

/** `permission.resolved` — a pending permission request was decided. */
export const PermissionResolvedEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("permission.resolved"),
  requestId: z.string(),
  behavior: PermissionBehaviorSchema,
});
export type PermissionResolvedEvent = z.infer<typeof PermissionResolvedEventSchema>;

/**
 * `run.result` — end-of-turn summary, mirroring the SDK `SDKResultMessage`.
 * `subtype` is kept as a free string for forward-compat with the SDK result
 * subtypes (`success`, `error_max_turns`, `error_during_execution`,
 * `error_max_budget_usd`, `error_max_structured_output_retries`, …).
 */
export const RunResultEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("run.result"),
  subtype: z.string(),
  isError: z.boolean(),
  result: z.string().optional(),
  numTurns: z.number().int().nonnegative(),
  totalCostUsd: z.number(),
  /** Tokens consumed this run (input+output+cache). Optional — the phone shows
   *  this instead of a dollar figure; older runners simply omit it. */
  totalTokens: z.number().int().nonnegative().optional(),
  durationMs: z.number().nonnegative(),
});
export type RunResultEvent = z.infer<typeof RunResultEventSchema>;

/** `run.error` — the run failed outside the normal result path (spawn/transport). */
export const RunErrorEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("run.error"),
  message: z.string(),
});
export type RunErrorEvent = z.infer<typeof RunErrorEventSchema>;

/** `status` — coarse run-state transitions, for the mobile status dot. */
export const StatusEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("status"),
  state: RunStateSchema,
  note: z.string().optional(),
});
export type StatusEvent = z.infer<typeof StatusEventSchema>;

/**
 * RunnerEvent — the discriminated union of every server -> client event.
 * Consumers should `switch (event.type)` and treat unknown types as a no-op
 * (new event types may be added in a minor, non-breaking revision).
 */
export const RunnerEventSchema = z.discriminatedUnion("type", [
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
]);
export type RunnerEvent = z.infer<typeof RunnerEventSchema>;

/** All event `type` discriminants, as a zod enum (handy for filtering). */
export const RunnerEventTypeSchema = z.enum([
  "run.started",
  "assistant.delta",
  "assistant.message",
  "thinking.delta",
  "tool.use",
  "tool.result",
  "file.edit",
  "command.run",
  "command.output",
  "permission.request",
  "permission.resolved",
  "run.result",
  "run.error",
  "status",
]);
export type RunnerEventType = z.infer<typeof RunnerEventTypeSchema>;

/* -------------------------------------------------------------------------- */
/*  makeEvent — trivial, typed envelope stamper                               */
/* -------------------------------------------------------------------------- */

/** Distributive `Omit` so it maps over each member of a discriminated union. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/** The envelope fields makeEvent stamps automatically. */
type EnvelopeStampedKeys = "v" | "seq" | "ts" | "projectId" | "runId" | "sessionId";

/**
 * A RunnerEvent stripped of its envelope — i.e. just `{ type, ...payload }`.
 * This is what a caller passes to {@link makeEvent}.
 */
export type RunnerEventBody = DistributiveOmit<RunnerEvent, EnvelopeStampedKeys>;

/** Per-event context supplied by the emitter (the run's identity + sequence). */
export interface EventContext {
  /** Monotonic per-run sequence number (0-based). */
  seq: number;
  projectId: string;
  runId: string;
  /** SDK session id, once known. */
  sessionId?: string;
  /** ISO timestamp; defaults to `new Date().toISOString()`. */
  ts?: string;
}

/**
 * Build a fully-formed {@link RunnerEvent} from a run context + a payload body.
 * Trivial by design — stamps `v`, `seq`, `ts`, and the ids, then merges the
 * body. Callers that want a hard runtime guarantee can `RunnerEventSchema.parse`
 * the result.
 */
export function makeEvent(ctx: EventContext, body: RunnerEventBody): RunnerEvent {
  return {
    v: PROTOCOL_VERSION,
    seq: ctx.seq,
    ts: ctx.ts ?? new Date().toISOString(),
    projectId: ctx.projectId,
    runId: ctx.runId,
    ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
    ...body,
  } as RunnerEvent;
}

/* -------------------------------------------------------------------------- */
/*  B. Client -> server messages (shared by WS frames and REST bodies)        */
/* -------------------------------------------------------------------------- */

/**
 * CommandInput — send a prompt to a project (starts / continues a run).
 * `resume` carries an SDK session id to continue a prior conversation.
 *
 * `secrets` is SERVER-INJECTED ONLY. A phone / web UI NEVER sends it (the
 * client-facing wire protocol has no secrets field); it is attached server-side
 * by the Control Relay, which decrypts a project's vault entries and forwards
 * them on the runner-gateway `command` frame — the relay-bridge then passes them
 * through into this POST body. The runner MERGES them onto `process.env` for the
 * Claude Agent SDK run (see session.ts). Values are never logged.
 */
export const CommandInputSchema = z.object({
  text: z.string().min(1),
  model: z.string().optional(),
  permissionMode: PermissionModeSchema.optional(),
  resume: z.string().optional(),
  /** Server-injected env secrets (`{ NAME: value }`). Never client-supplied. */
  secrets: z.record(z.string()).optional(),
});
export type CommandInput = z.infer<typeof CommandInputSchema>;

/**
 * PermissionDecision — the phone's answer to a `permission.request`.
 *   allow: optionally override the tool input via `updatedInput`.
 *   deny:  optionally attach a `message` explaining the denial to the model.
 */
export const PermissionDecisionSchema = z.object({
  requestId: z.string(),
  behavior: PermissionBehaviorSchema,
  updatedInput: z.record(z.unknown()).optional(),
  message: z.string().optional(),
});
export type PermissionDecision = z.infer<typeof PermissionDecisionSchema>;

/** InterruptInput — abort the in-flight run (maps to SDK `query.interrupt()`). */
export const InterruptInputSchema = z.object({}).strict();
export type InterruptInput = z.infer<typeof InterruptInputSchema>;

/** SubscribeInput — bind a WebSocket to a project's event stream. */
export const SubscribeInputSchema = z.object({
  projectId: z.string().min(1),
});
export type SubscribeInput = z.infer<typeof SubscribeInputSchema>;

/* -- WebSocket client frames: the four inputs above, tagged with `type`. --- */

/** WS frame: `{ type:"command", ...CommandInput }`. */
export const CommandFrameSchema = CommandInputSchema.extend({
  type: z.literal("command"),
});
export type CommandFrame = z.infer<typeof CommandFrameSchema>;

/** WS frame: `{ type:"permission.decision", ...PermissionDecision }`. */
export const PermissionDecisionFrameSchema = PermissionDecisionSchema.extend({
  type: z.literal("permission.decision"),
});
export type PermissionDecisionFrame = z.infer<typeof PermissionDecisionFrameSchema>;

/** WS frame: `{ type:"interrupt" }`. */
export const InterruptFrameSchema = z.object({
  type: z.literal("interrupt"),
});
export type InterruptFrame = z.infer<typeof InterruptFrameSchema>;

/** WS frame: `{ type:"subscribe", ...SubscribeInput }`. */
export const SubscribeFrameSchema = SubscribeInputSchema.extend({
  type: z.literal("subscribe"),
});
export type SubscribeFrame = z.infer<typeof SubscribeFrameSchema>;

/**
 * WsClientFrame — the discriminated union of everything a client may send over
 * the WebSocket. (Server -> client WS frames are {@link RunnerEvent}s.)
 */
export const WsClientFrameSchema = z.discriminatedUnion("type", [
  CommandFrameSchema,
  PermissionDecisionFrameSchema,
  InterruptFrameSchema,
  SubscribeFrameSchema,
]);
export type WsClientFrame = z.infer<typeof WsClientFrameSchema>;

/* -------------------------------------------------------------------------- */
/*  C. REST DTOs                                                              */
/* -------------------------------------------------------------------------- */

/**
 * ProjectSummary — a project registry row, as shown in the mobile "project
 * list" (chat-style). `status` reuses {@link RunStateSchema}.
 */
export const ProjectSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  createdAt: z.string().datetime(),
  lastRunId: z.string().optional(),
  status: RunStateSchema,
});
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;

/**
 * RegisterProjectInput — register an EXISTING directory as a project
 * (no scaffolding). Distinguished from {@link CreateProjectInputSchema} by the
 * presence of `path`.
 */
export const RegisterProjectInputSchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1),
});
export type RegisterProjectInput = z.infer<typeof RegisterProjectInputSchema>;

/**
 * CreateProjectInput — scaffold a NEW project via the Setup Engine (Phase 1).
 * Mirrors the `create-project` CLI: `idea` = one-line pitch, `layers` =
 * `role:stack:port,…`, `dir` = target directory.
 */
export const CreateProjectInputSchema = z.object({
  name: z.string().min(1),
  idea: z.string().optional(),
  layers: z.string().optional(),
  dir: z.string().optional(),
});
export type CreateProjectInput = z.infer<typeof CreateProjectInputSchema>;

/**
 * The `POST /projects` body: either register an existing dir OR create a new
 * one. Register is tried first; a body carrying `path` registers, otherwise it
 * scaffolds. (Register is the narrower shape, so it is listed first.)
 */
export const CreateOrRegisterProjectInputSchema = z.union([
  RegisterProjectInputSchema,
  CreateProjectInputSchema,
]);
export type CreateOrRegisterProjectInput = z.infer<
  typeof CreateOrRegisterProjectInputSchema
>;

/** CommandAccepted — 202 response to a command: the run id (and session if known). */
export const CommandAcceptedSchema = z.object({
  runId: z.string(),
  sessionId: z.string().optional(),
});
export type CommandAccepted = z.infer<typeof CommandAcceptedSchema>;

/* -- Additional REST response envelopes (round out the contract) ----------- */

/** `GET /health` response. */
export const HealthResponseSchema = z.object({
  ok: z.literal(true),
  name: z.string(),
  version: z.string(),
  protocolVersion: z.literal(PROTOCOL_VERSION),
  uptimeMs: z.number().nonnegative(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

/** `GET /projects` response. */
export const ProjectListResponseSchema = z.object({
  projects: z.array(ProjectSummarySchema),
});
export type ProjectListResponse = z.infer<typeof ProjectListResponseSchema>;

/**
 * `GET /runs/:runId/events?since=seq` response — a replayable page of events.
 *   since   — the `?since` cursor echoed back (events with seq > since).
 *   nextSeq — cursor to pass as `?since` on the next poll.
 *   events  — ordered by `seq` ascending.
 */
export const EventsPageSchema = z.object({
  runId: z.string(),
  since: z.number().int().nonnegative(),
  nextSeq: z.number().int().nonnegative(),
  events: z.array(RunnerEventSchema),
});
export type EventsPage = z.infer<typeof EventsPageSchema>;

/** Generic success acknowledgement (e.g. interrupt / permission over REST). */
export const OkResponseSchema = z.object({
  ok: z.literal(true),
});
export type OkResponse = z.infer<typeof OkResponseSchema>;

/** Generic error body for any failing REST call. */
export const ErrorResponseSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
});
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;
