/**
 * protocol.ts — app-local mirror of the Control Relay wire contract (v1).
 *
 * These are PLAIN TypeScript interfaces (no zod, no runtime schema) that mirror
 * `control-relay/src/protocol.ts`. The relay validates the event ENVELOPE
 * strictly but treats each payload as opaque pass-through and accepts unknown
 * `type`s — so we model the known events as a discriminated union PLUS an
 * `UnknownRunnerEvent` fall-through, and consumers must ignore types they do not
 * recognise (forward-compat).
 *
 * The only runtime exports here are a couple of light type guards
 * ({@link isRunnerEvent}, {@link isEvent}) — everything else is types.
 */

/** Wire-protocol major version, stamped as `v` on every event. */
export const PROTOCOL_VERSION = 1 as const;
export type ProtocolVersion = typeof PROTOCOL_VERSION;

/* -------------------------------------------------------------------------- */
/*  Shared enums / primitives                                                 */
/* -------------------------------------------------------------------------- */

/** Mirrors the SDK `PermissionMode` union. */
export type PermissionMode =
  | "default"
  | "acceptEdits"
  | "bypassPermissions"
  | "plan"
  | "dontAsk"
  | "auto";

/** The two terminal outcomes of a permission prompt. */
export type PermissionBehavior = "allow" | "deny";

/** Coarse run / project state — drives the mobile status dot. */
export type RunState = "idle" | "running" | "needs-approval";

/** Which file-mutating tool produced a `file.edit` event. */
export type FileEditKind = "write" | "edit" | "multiedit";

/** Opaque tool input — forwarded verbatim; the wire never knows a tool's schema. */
export type ToolInput = Record<string, unknown>;

/** Permission "suggestions" — opaque SDK `PermissionUpdate[]`. */
export type PermissionSuggestions = Array<Record<string, unknown>>;

/* -------------------------------------------------------------------------- */
/*  A. RunnerEvent — the server -> client structured event stream             */
/* -------------------------------------------------------------------------- */

/**
 * The strict envelope every event carries. `sessionId` is absent until
 * `run.started` establishes it.
 */
export interface EnvelopeBase {
  v: ProtocolVersion;
  seq: number;
  ts: string;
  projectId: string;
  runId: string;
  sessionId?: string;
}

/* --- Known event payloads (envelope + discriminant + payload) ------------- */

export interface RunStartedEvent extends EnvelopeBase {
  type: "run.started";
  sessionId: string;
  cwd: string;
  model: string;
  tools: string[];
  permissionMode: PermissionMode;
}

export interface AssistantDeltaEvent extends EnvelopeBase {
  type: "assistant.delta";
  text: string;
}

export interface AssistantMessageEvent extends EnvelopeBase {
  type: "assistant.message";
  text: string;
}

export interface ThinkingDeltaEvent extends EnvelopeBase {
  type: "thinking.delta";
  text: string;
}

export interface ToolUseEvent extends EnvelopeBase {
  type: "tool.use";
  toolUseId: string;
  name: string;
  input: ToolInput;
}

export interface ToolResultEvent extends EnvelopeBase {
  type: "tool.result";
  toolUseId: string;
  ok: boolean;
  content: string | unknown[];
}

export interface FileEditEvent extends EnvelopeBase {
  type: "file.edit";
  toolUseId: string;
  path: string;
  kind: FileEditKind;
  summary?: string;
}

export interface CommandRunEvent extends EnvelopeBase {
  type: "command.run";
  toolUseId: string;
  command: string;
}

export interface CommandOutputEvent extends EnvelopeBase {
  type: "command.output";
  toolUseId: string;
  ok: boolean;
  output: string;
}

export interface PermissionRequestEvent extends EnvelopeBase {
  type: "permission.request";
  requestId: string;
  toolUseId?: string;
  toolName: string;
  input: ToolInput;
  suggestions?: PermissionSuggestions;
}

export interface PermissionResolvedEvent extends EnvelopeBase {
  type: "permission.resolved";
  requestId: string;
  behavior: PermissionBehavior;
}

/** A project's managed dev-server status (mirrors the runner's AppServerStatus). */
export interface AppServerStatus {
  running: boolean;
  command: string;
  port?: number;
  ports?: number[];
  pid?: number;
  startedAt?: string;
  logTail?: string[];
  /** `true` when detected under the project path rather than started by the card. */
  untracked?: boolean;
}

export interface RunResultEvent extends EnvelopeBase {
  type: "run.result";
  subtype: string;
  isError: boolean;
  result?: string;
  numTurns: number;
  totalCostUsd: number;
  /** Tokens consumed this run (input+output+cache); shown instead of cost. */
  totalTokens?: number;
  durationMs: number;
}

export interface RunErrorEvent extends EnvelopeBase {
  type: "run.error";
  message: string;
}

export interface StatusEvent extends EnvelopeBase {
  type: "status";
  state: RunState;
  note?: string;
}

/**
 * A well-enveloped event whose `type` we do not (yet) model. The index
 * signature lets a consumer read arbitrary payload fields as `unknown` after a
 * runtime check. New runner `type`s flow through here untouched (forward-compat).
 */
export interface UnknownRunnerEvent extends EnvelopeBase {
  type: string;
  [key: string]: unknown;
}

/** The discriminated union of every event `type` we model with field-level types. */
export type KnownRunnerEvent =
  | RunStartedEvent
  | AssistantDeltaEvent
  | AssistantMessageEvent
  | ThinkingDeltaEvent
  | ToolUseEvent
  | ToolResultEvent
  | FileEditEvent
  | CommandRunEvent
  | CommandOutputEvent
  | PermissionRequestEvent
  | PermissionResolvedEvent
  | RunResultEvent
  | RunErrorEvent
  | StatusEvent;

/** All known event discriminants. */
export type KnownEventType = KnownRunnerEvent["type"];

/**
 * RunnerEvent — anything that can arrive on the stream: a modelled event or a
 * forward-compatible unknown one. Narrow with {@link isEvent} for field types.
 */
export type RunnerEvent = KnownRunnerEvent | UnknownRunnerEvent;

/** The 14 known event `type` strings, as a runtime array (handy for filtering). */
export const KNOWN_EVENT_TYPES = [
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
] as const;

/**
 * PermissionRequestPayload — the shape stored in a view's `pendingPermissions`.
 * Aliased to the full {@link PermissionRequestEvent} so it carries the envelope
 * (`runId`, `ts`, …) alongside the payload the approve/deny UI needs.
 */
export type PermissionRequestPayload = PermissionRequestEvent;

/* -------------------------------------------------------------------------- */
/*  B. Client -> relay messages (REST bodies + WS client frames)              */
/* -------------------------------------------------------------------------- */

/** Send a prompt to a project (starts / continues a run). */
export interface CommandInput {
  text: string;
  model?: string;
  permissionMode?: PermissionMode;
  /** SDK session id to continue a prior conversation. */
  resume?: string;
}

/** A client's answer to a `permission.request`. */
export interface PermissionDecision {
  requestId: string;
  behavior: PermissionBehavior;
  /** allow: optionally override the tool input. */
  updatedInput?: Record<string, unknown>;
  /** deny: optionally explain the denial to the model. */
  message?: string;
}

/** Bind a client WebSocket to a project's event stream. */
export interface SubscribeInput {
  projectId: string;
  /** Optional replay cursor: deliver stored events with seq > since first. */
  since?: number;
}

/* -- Client WebSocket frames: tagged with `type`. -------------------------- */

export interface SubscribeFrame extends SubscribeInput {
  type: "subscribe";
}
export interface CommandFrame extends CommandInput {
  type: "command";
}
export interface PermissionDecisionFrame extends PermissionDecision {
  type: "permission.decision";
}
export interface InterruptFrame {
  type: "interrupt";
}

/** Everything a CLIENT may send over its WebSocket. */
export type WsClientFrame =
  | SubscribeFrame
  | CommandFrame
  | PermissionDecisionFrame
  | InterruptFrame;

/* -------------------------------------------------------------------------- */
/*  C. Client-facing REST DTOs                                                */
/* -------------------------------------------------------------------------- */

/** A project registry row, as shown in the chat-style project list. */
export interface ProjectSummary {
  id: string;
  name: string;
  path: string;
  createdAt: string;
  lastRunId?: string;
  status: RunState;
  /** Whether the owning runner is currently connected to the relay. */
  online: boolean;
}

/** Adopt an EXISTING directory as a project. */
export interface RegisterProjectInput {
  name: string;
  path: string;
}

/** Scaffold a NEW project via the Setup Engine. */
export interface CreateProjectInput {
  name: string;
  idea?: string;
  layers?: string;
  dir?: string;
}

/** `POST /projects` body — register an existing dir OR create a new one. */
export type CreateOrRegisterProjectInput =
  | RegisterProjectInput
  | CreateProjectInput;

/** 202 response to a command: the run id (+ session if already known). */
export interface CommandAccepted {
  runId: string;
  sessionId?: string;
}

/** `GET /runs/:runId/events?since=seq` response (replay page). */
export interface EventsPage {
  runId: string;
  since: number;
  nextSeq: number;
  events: RunnerEvent[];
}

/** `GET /health` response. */
export interface HealthResponse {
  ok: true;
  name: string;
  version: string;
  protocolVersion: ProtocolVersion;
  /** Best-effort count of runners currently connected to the gateway. */
  runnersOnline?: number;
  uptimeMs?: number;
}

/** `GET /projects` response. */
export interface ProjectListResponse {
  projects: ProjectSummary[];
}

/** Generic success acknowledgement. */
export interface OkResponse {
  ok: true;
}

/** Generic error body for any failing REST call. */
export interface ErrorResponse {
  error: string;
  code?: string;
}

/* -------------------------------------------------------------------------- */
/*  D. Client-auth DTOs                                                        */
/* -------------------------------------------------------------------------- */

export type TokenKind = "client" | "enrollment";

/** Response to minting a client bearer token (plaintext returned once). */
export interface TokenResponse {
  token: string;
  kind: TokenKind;
  expiresAt?: string;
}

/** Admin body to mint a client bearer token. */
export interface MintClientTokenInput {
  label?: string;
}

/* -------------------------------------------------------------------------- */
/*  E. Type guards (the only runtime code in this module)                     */
/* -------------------------------------------------------------------------- */

/**
 * Light envelope check for an inbound value (no zod). Verifies the fields the
 * relay validates strictly; the payload is left opaque. Use before casting a
 * parsed WS/REST frame to {@link RunnerEvent}.
 */
export function isRunnerEvent(value: unknown): value is RunnerEvent {
  if (typeof value !== "object" || value === null) return false;
  const e = value as Record<string, unknown>;
  return (
    e.v === PROTOCOL_VERSION &&
    typeof e.seq === "number" &&
    Number.isFinite(e.seq) &&
    typeof e.ts === "string" &&
    typeof e.projectId === "string" &&
    e.projectId.length > 0 &&
    typeof e.runId === "string" &&
    e.runId.length > 0 &&
    typeof e.type === "string" &&
    e.type.length > 0
  );
}

/**
 * Narrow a {@link RunnerEvent} to a specific known event by its `type`.
 * `isEvent(e, "assistant.message")` narrows `e` to {@link AssistantMessageEvent}.
 */
export function isEvent<T extends KnownEventType>(
  e: RunnerEvent,
  type: T,
): e is Extract<KnownRunnerEvent, { type: T }> {
  return e.type === type;
}
