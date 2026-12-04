/**
 * protocol.ts — the FULL wire protocol for the Control Relay (Phase 3).
 *
 * The relay is a broker sitting between two populations of peers:
 *
 *   • CLIENTS  (mobile app / web dashboard) — talk to the relay over REST + a
 *     client WebSocket. They send commands + permission decisions and receive a
 *     live {@link RunnerEvent} stream (with replay).
 *   • RUNNERS  (Agent Runner, Phase 2) — DIAL OUT to the relay and open a single
 *     "runner-gateway" WebSocket (`GET /runner`). Over it the relay pushes
 *     commands / decisions / interrupts down, and the runner pushes events up.
 *
 * This module is the SINGLE source of truth for every frame the relay speaks.
 * It is deliberately SELF-CONTAINED — it re-declares (does NOT import) the
 * shapes shared with the Agent Runner (`agent-runner/src/protocol.ts`) so the
 * relay package has no cross-package build dependency. When this file and the
 * runner's protocol disagree, they are simply out of sync — keep them aligned.
 *
 * Shared-contract rule (forward compatibility):
 *   The {@link RunnerEvent} ENVELOPE is validated STRICTLY (v/seq/ts/projectId/
 *   runId/type must be well-formed) but the per-event PAYLOAD is treated as
 *   opaque PASS-THROUGH. New runner event `type`s — and new payload fields on
 *   existing types — flow through the relay unchanged, with no relay code change.
 *   The typed catalogue below ({@link KnownRunnerEventSchema}) is provided for
 *   documentation + typed client consumption, NOT as the relay's gatekeeper.
 *
 * Everything is a zod schema (`<Name>Schema`) whose TypeScript type is inferred
 * (`<Name>`), so the runtime validator and compile-time types can never drift.
 */

import { z } from "zod";

/* -------------------------------------------------------------------------- */
/*  Protocol version                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Wire-protocol major version. Identical to the Agent Runner's — the relay
 * brokers the same event envelope. Stamped as `v` on every {@link RunnerEvent}.
 */
export const PROTOCOL_VERSION = 1 as const;
export type ProtocolVersion = typeof PROTOCOL_VERSION;

/* -------------------------------------------------------------------------- */
/*  Shared enums / primitives (mirrors agent-runner/src/protocol.ts)          */
/* -------------------------------------------------------------------------- */

/**
 * Permission mode — a 1:1 mirror of the SDK `PermissionMode` union. Rides along
 * on a {@link CommandInput} and is echoed back in the `run.started` payload.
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
 * Coarse run / project state — the mobile "status dot"
 * (idle · running · needs-approval). Reused by `status` events and
 * {@link ProjectSummarySchema}.
 */
export const RunStateSchema = z.enum(["idle", "running", "needs-approval"]);
export type RunState = z.infer<typeof RunStateSchema>;

/** Which file-mutating tool produced a `file.edit` event. */
export const FileEditKindSchema = z.enum(["write", "edit", "multiedit"]);
export type FileEditKind = z.infer<typeof FileEditKindSchema>;

/**
 * Opaque tool input — the SDK hands tool inputs as `Record<string, unknown>`;
 * forwarded verbatim so the wire never has to know a tool's schema.
 */
export const ToolInputSchema = z.record(z.unknown());
export type ToolInput = z.infer<typeof ToolInputSchema>;

/**
 * Permission "suggestions" — the SDK `PermissionUpdate[]` offered alongside a
 * prompt. Passed through as opaque objects.
 */
export const PermissionSuggestionsSchema = z.array(z.record(z.unknown()));
export type PermissionSuggestions = z.infer<typeof PermissionSuggestionsSchema>;

/* -------------------------------------------------------------------------- */
/*  A. RunnerEvent — the server -> client structured event stream             */
/* -------------------------------------------------------------------------- */

/**
 * The STRICT envelope every event carries. These fields are validated hard by
 * the relay (they drive storage keys, replay cursors, and fan-out routing):
 *
 *   v         — protocol version (always {@link PROTOCOL_VERSION}).
 *   seq       — per-run, 0-based, monotonically increasing (gap detection).
 *   ts        — ISO-8601 UTC timestamp.
 *   projectId — owning project.
 *   runId     — owning run.
 *   sessionId — SDK session id; absent until `run.started` establishes it.
 *   type      — the event discriminant (any non-empty string — see below).
 */
export const RunnerEventEnvelopeSchema = z.object({
  v: z.literal(PROTOCOL_VERSION),
  seq: z.number().int().nonnegative(),
  ts: z.string().datetime(),
  projectId: z.string().min(1),
  runId: z.string().min(1),
  sessionId: z.string().min(1).optional(),
  type: z.string().min(1),
});
export type RunnerEventEnvelope = z.infer<typeof RunnerEventEnvelopeSchema>;

/**
 * RunnerEvent — the relay's PRIMARY event validator.
 *
 * Strict envelope + `.passthrough()` payload: the envelope fields above are
 * checked, but ALL other keys (the per-event payload) are preserved as-is and
 * NOT rejected. This is the forward-compat contract — the relay stores and
 * fans out any well-enveloped event, including `type`s it has never seen.
 *
 * The inferred type is widened with an index signature so payload access
 * (`event.text`, `event.requestId`, …) type-checks; narrow to a concrete
 * payload via {@link KnownRunnerEventSchema} when you need field-level types.
 */
export const RunnerEventSchema = RunnerEventEnvelopeSchema.passthrough();
export type RunnerEvent = RunnerEventEnvelope & Record<string, unknown>;

/* --- Known event catalogue (typed; documentation + typed client access) --- */
/*                                                                            */
/* These mirror the Agent Runner's concrete events. They are NOT used to      */
/* gate the wire (that is RunnerEventSchema, above). A client that wants       */
/* field-level types can `KnownRunnerEventSchema.safeParse(event)` and switch  */
/* on `.type`, treating a parse miss as "an event type I don't model yet".    */

/** Fields common to the typed catalogue members (the envelope, spelled out). */
const envelopeBase = {
  v: z.literal(PROTOCOL_VERSION),
  seq: z.number().int().nonnegative(),
  ts: z.string().datetime(),
  projectId: z.string().min(1),
  runId: z.string().min(1),
  sessionId: z.string().optional(),
} as const;

/** `run.started` — first event of a run (SDK `system/init` summary). */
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

/** `assistant.delta` — token-level streamed assistant text. */
export const AssistantDeltaEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("assistant.delta"),
  text: z.string(),
});
export type AssistantDeltaEvent = z.infer<typeof AssistantDeltaEventSchema>;

/** `assistant.message` — a completed assistant text block. */
export const AssistantMessageEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("assistant.message"),
  text: z.string(),
});
export type AssistantMessageEvent = z.infer<typeof AssistantMessageEventSchema>;

/** `thinking.delta` — streamed extended-thinking text. */
export const ThinkingDeltaEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("thinking.delta"),
  text: z.string(),
});
export type ThinkingDeltaEvent = z.infer<typeof ThinkingDeltaEventSchema>;

/** `tool.use` — the agent invoked a tool. */
export const ToolUseEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("tool.use"),
  toolUseId: z.string(),
  name: z.string(),
  input: ToolInputSchema,
});
export type ToolUseEvent = z.infer<typeof ToolUseEventSchema>;

/** `tool.result` — a tool finished (`ok = !is_error`). */
export const ToolResultEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("tool.result"),
  toolUseId: z.string(),
  ok: z.boolean(),
  content: z.union([z.string(), z.array(z.unknown())]),
});
export type ToolResultEvent = z.infer<typeof ToolResultEventSchema>;

/** `file.edit` — semantic view of a Write/Edit/MultiEdit tool call. */
export const FileEditEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("file.edit"),
  toolUseId: z.string(),
  path: z.string(),
  kind: FileEditKindSchema,
  summary: z.string().optional(),
});
export type FileEditEvent = z.infer<typeof FileEditEventSchema>;

/** `command.run` — semantic view of a Bash tool call (the command line). */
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

/** `permission.request` — `canUseTool` fell through to a prompt; run blocks. */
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

/** `run.result` — end-of-turn summary (mirrors SDK `SDKResultMessage`). */
export const RunResultEventSchema = z.object({
  ...envelopeBase,
  type: z.literal("run.result"),
  subtype: z.string(),
  isError: z.boolean(),
  result: z.string().optional(),
  numTurns: z.number().int().nonnegative(),
  totalCostUsd: z.number(),
  /** Tokens consumed this run (input+output+cache); optional (older runners omit). */
  totalTokens: z.number().int().nonnegative().optional(),
  durationMs: z.number().nonnegative(),
});
export type RunResultEvent = z.infer<typeof RunResultEventSchema>;

/** `run.error` — the run failed outside the normal result path. */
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
 * KnownRunnerEvent — the discriminated union of every event `type` the relay
 * currently understands. Use this for TYPED consumption. Unknown `type`s still
 * traverse the relay via {@link RunnerEventSchema}; they simply won't parse here.
 */
export const KnownRunnerEventSchema = z.discriminatedUnion("type", [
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
export type KnownRunnerEvent = z.infer<typeof KnownRunnerEventSchema>;

/** All KNOWN event `type` discriminants, as a zod enum (handy for filtering). */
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
/*  B. Client -> relay messages (shared by client WS frames and REST bodies)  */
/* -------------------------------------------------------------------------- */

/**
 * CommandInput — send a prompt to a project (starts / continues a run).
 * `resume` carries an SDK session id to continue a prior conversation.
 */
export const CommandInputSchema = z.object({
  text: z.string().min(1),
  model: z.string().optional(),
  permissionMode: PermissionModeSchema.optional(),
  resume: z.string().optional(),
});
export type CommandInput = z.infer<typeof CommandInputSchema>;

/**
 * PermissionDecision — a client's answer to a `permission.request`.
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

/** SubscribeInput — bind a client WebSocket to a project's event stream. */
export const SubscribeInputSchema = z.object({
  projectId: z.string().min(1),
  /** Optional replay cursor: deliver stored events with seq > since first. */
  since: z.number().int().nonnegative().optional(),
});
export type SubscribeInput = z.infer<typeof SubscribeInputSchema>;

/* -- Client WebSocket frames: the four inputs above, tagged with `type`. --- */

/** WS frame: `{ type:"subscribe", ...SubscribeInput }`. */
export const SubscribeFrameSchema = SubscribeInputSchema.extend({
  type: z.literal("subscribe"),
});
export type SubscribeFrame = z.infer<typeof SubscribeFrameSchema>;

/** WS frame: `{ type:"command", ...CommandInput }`. */
export const CommandFrameSchema = CommandInputSchema.extend({
  type: z.literal("command"),
});
export type CommandFrame = z.infer<typeof CommandFrameSchema>;

/** WS frame: `{ type:"permission.decision", ...PermissionDecision }`. */
export const PermissionDecisionFrameSchema = PermissionDecisionSchema.extend({
  type: z.literal("permission.decision"),
});
export type PermissionDecisionFrame = z.infer<
  typeof PermissionDecisionFrameSchema
>;

/** WS frame: `{ type:"interrupt" }`. */
export const InterruptFrameSchema = z.object({
  type: z.literal("interrupt"),
});
export type InterruptFrame = z.infer<typeof InterruptFrameSchema>;

/**
 * WsClientFrame — everything a CLIENT may send over its WebSocket.
 * (Relay -> client WS frames are {@link RunnerEvent}s.)
 */
export const WsClientFrameSchema = z.discriminatedUnion("type", [
  SubscribeFrameSchema,
  CommandFrameSchema,
  PermissionDecisionFrameSchema,
  InterruptFrameSchema,
]);
export type WsClientFrame = z.infer<typeof WsClientFrameSchema>;

/* -------------------------------------------------------------------------- */
/*  C. Client-facing REST DTOs                                                */
/* -------------------------------------------------------------------------- */

/**
 * ProjectSummary — a project registry row, as shown in the mobile "project
 * list". IDENTICAL to the Agent Runner's shape, so the runner can announce its
 * projects to the relay verbatim (`projects` gateway frame). The relay binds
 * each summary to the announcing runner internally (see `runner_id` in db.ts) —
 * that binding is NOT part of this wire shape.
 */
export const ProjectSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  createdAt: z.string().datetime(),
  lastRunId: z.string().optional(),
  status: RunStateSchema,
  /**
   * Owning team id. OPTIONAL for backward compatibility: a runner announcing a
   * project need not set it (a NULL/absent team resolves to the DEFAULT team
   * server-side), and the relay STAMPS it on the summaries it returns so a client
   * can tell which team a project belongs to. Never part of the runner→relay
   * binding contract — it is a relay-resolved annotation.
   */
  teamId: z.string().optional(),
});
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;

/** RegisterProjectInput — adopt an EXISTING directory as a project. */
export const RegisterProjectInputSchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1),
});
export type RegisterProjectInput = z.infer<typeof RegisterProjectInputSchema>;

/** CreateProjectInput — scaffold a NEW project via the Setup Engine (Phase 1). */
export const CreateProjectInputSchema = z.object({
  name: z.string().min(1),
  idea: z.string().optional(),
  layers: z.string().optional(),
  dir: z.string().optional(),
});
export type CreateProjectInput = z.infer<typeof CreateProjectInputSchema>;

/** `POST /projects` body: register an existing dir OR create a new one. */
export const CreateOrRegisterProjectInputSchema = z.union([
  RegisterProjectInputSchema,
  CreateProjectInputSchema,
]);
export type CreateOrRegisterProjectInput = z.infer<
  typeof CreateOrRegisterProjectInputSchema
>;

/** CommandAccepted — 202 response to a command: the run id (+ session if known). */
export const CommandAcceptedSchema = z.object({
  runId: z.string(),
  sessionId: z.string().optional(),
});
export type CommandAccepted = z.infer<typeof CommandAcceptedSchema>;

/**
 * EventsPage — `GET /runs/:runId/events?since=seq` response (replay page).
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

/** `GET /health` response. */
export const HealthResponseSchema = z.object({
  ok: z.literal(true),
  name: z.string(),
  version: z.string(),
  protocolVersion: z.literal(PROTOCOL_VERSION),
  uptimeMs: z.number().nonnegative(),
  /** Count of runners currently connected to the gateway (best-effort). */
  runnersOnline: z.number().int().nonnegative().optional(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

/** `GET /projects` response. */
export const ProjectListResponseSchema = z.object({
  projects: z.array(ProjectSummarySchema),
});
export type ProjectListResponse = z.infer<typeof ProjectListResponseSchema>;

/** Generic success acknowledgement. */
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

/* -------------------------------------------------------------------------- */
/*  D. Client-auth + admin DTOs                                               */
/* -------------------------------------------------------------------------- */

/** The kind of opaque bearer token a mint endpoint issues. */
export const TokenKindSchema = z.enum(["client", "enrollment"]);
export type TokenKind = z.infer<typeof TokenKindSchema>;

/**
 * TokenResponse — the response to minting a durable CLIENT bearer token.
 * The plaintext `token` is returned EXACTLY ONCE (only its sha-256 hash is
 * stored); `expiresAt` is absent when the token never expires.
 */
export const TokenResponseSchema = z.object({
  token: z.string(),
  kind: TokenKindSchema,
  expiresAt: z.string().datetime().optional(),
});
export type TokenResponse = z.infer<typeof TokenResponseSchema>;

/**
 * EnrollmentTokenResponse — the response to minting a ONE-TIME runner
 * enrollment token. The runner presents it once in an `enroll` frame; the relay
 * consumes it and issues a durable runner token in return.
 */
export const EnrollmentTokenResponseSchema = z.object({
  enrollmentToken: z.string(),
  expiresAt: z.string().datetime().optional(),
});
export type EnrollmentTokenResponse = z.infer<
  typeof EnrollmentTokenResponseSchema
>;

/** MintClientTokenInput — admin body to mint a client bearer token. */
export const MintClientTokenInputSchema = z.object({
  label: z.string().optional(),
});
export type MintClientTokenInput = z.infer<typeof MintClientTokenInputSchema>;

/** MintEnrollmentTokenInput — admin body to mint a runner enrollment token. */
export const MintEnrollmentTokenInputSchema = z.object({
  name: z.string().optional(),
});
export type MintEnrollmentTokenInput = z.infer<
  typeof MintEnrollmentTokenInputSchema
>;

/* -------------------------------------------------------------------------- */
/*  D2. Teams / roles / secrets DTOs (multi-tenancy)                          */
/* -------------------------------------------------------------------------- */

/**
 * Role — a team member's authority level, totally ordered
 * `owner` > `admin` > `member` (see `auth.ts` for the ordering + legacy
 * fallback). Rides on a minted client token and gates the team/secret endpoints.
 */
export const RoleSchema = z.enum(["owner", "admin", "member"]);
export type Role = z.infer<typeof RoleSchema>;

/**
 * BootstrapTeamInput — `POST /admin/teams` body: create a brand-new team with an
 * initial OWNER token. ADMIN-token only.
 */
export const BootstrapTeamInputSchema = z.object({
  name: z.string().min(1),
});
export type BootstrapTeamInput = z.infer<typeof BootstrapTeamInputSchema>;

/**
 * TeamCreated — `POST /admin/teams` 201 response: the new team id + the OWNER
 * client token minted for it (plaintext, returned EXACTLY ONCE — only its hash
 * is stored). Use the owner token to mint further teammate tokens.
 */
export const TeamCreatedSchema = z.object({
  teamId: z.string(),
  ownerToken: z.string(),
});
export type TeamCreated = z.infer<typeof TeamCreatedSchema>;

/**
 * MintTeamTokenInput — `POST /teams/:teamId/tokens` body: mint a role-scoped
 * client token in an existing team. Caller must be owner/admin of that team (or
 * the ADMIN token).
 */
export const MintTeamTokenInputSchema = z.object({
  role: RoleSchema,
  label: z.string().optional(),
});
export type MintTeamTokenInput = z.infer<typeof MintTeamTokenInputSchema>;

/**
 * SecretInput — `POST /projects/:id/secrets` body: a secret NAME + VALUE. The
 * value is encrypted at-rest server-side (`SecretsCrypto`) and is NEVER returned
 * or logged; the response echoes only the name.
 */
export const SecretInputSchema = z.object({
  name: z.string().min(1),
  value: z.string(),
});
export type SecretInput = z.infer<typeof SecretInputSchema>;

/**
 * SecretMeta — NON-SENSITIVE metadata about a stored secret (name + provenance).
 * Deliberately carries NO value/ciphertext — safe to return to clients.
 */
export const SecretMetaSchema = z.object({
  name: z.string(),
  createdAt: z.string(),
  createdBy: z.string().optional(),
});
export type SecretMeta = z.infer<typeof SecretMetaSchema>;

/** SecretListResponse — `GET /projects/:id/secrets`: names/metadata only. */
export const SecretListResponseSchema = z.object({
  secrets: z.array(SecretMetaSchema),
});
export type SecretListResponse = z.infer<typeof SecretListResponseSchema>;

/**
 * SecretCreatedResponse — `POST /projects/:id/secrets` 201 response: the secret
 * NAME only. The value is never surfaced back to the caller.
 */
export const SecretCreatedResponseSchema = z.object({
  name: z.string(),
});
export type SecretCreatedResponse = z.infer<typeof SecretCreatedResponseSchema>;

/**
 * DeviceRegisterInput — `POST /devices` body: a device push token (+ optional
 * platform tag). The token is an opaque routing handle (e.g. an ExpoPushToken);
 * it is stored team-scoped and used only to dispatch push notifications.
 */
export const DeviceRegisterInputSchema = z.object({
  token: z.string().min(1),
  platform: z.string().optional(),
});
export type DeviceRegisterInput = z.infer<typeof DeviceRegisterInputSchema>;

/** DeviceRegisteredResponse — `POST /devices` 201: acknowledges registration. */
export const DeviceRegisteredResponseSchema = z.object({
  ok: z.literal(true),
});
export type DeviceRegisteredResponse = z.infer<
  typeof DeviceRegisteredResponseSchema
>;

/* -------------------------------------------------------------------------- */
/*  E. Runner-gateway frames (relay <-> runner over GET /runner)              */
/* -------------------------------------------------------------------------- */
/*                                                                            */
/* NEW in Phase 3. The runner DIALS OUT and holds one WebSocket to the relay. */
/* Both directions are discriminated on `type`.                               */

/* ---- Runner -> Relay ---------------------------------------------------- */

/**
 * `enroll` — FIRST connect. The runner presents its one-time enrollment token
 * (minted by an admin). The relay consumes it and replies `enrolled` with a
 * durable runner token + the assigned runnerId. `runnerId` may be supplied to
 * request a stable id (e.g. a re-enroll after losing the token).
 */
export const EnrollFrameSchema = z.object({
  type: z.literal("enroll"),
  enrollmentToken: z.string().min(1),
  name: z.string().min(1),
  runnerId: z.string().min(1).optional(),
});
export type EnrollFrame = z.infer<typeof EnrollFrameSchema>;

/**
 * `hello` — RECONNECT. The runner presents the durable runner token it was
 * issued at enroll time. The relay verifies it and replies `ready`.
 */
export const HelloFrameSchema = z.object({
  type: z.literal("hello"),
  runnerToken: z.string().min(1),
});
export type HelloFrame = z.infer<typeof HelloFrameSchema>;

/**
 * `projects` — the runner announces its CURRENT project set. The relay upserts
 * each row and (re)binds it to this runner. Sent right after `ready`/`enrolled`
 * and whenever the runner's project list changes.
 */
export const ProjectsFrameSchema = z.object({
  type: z.literal("projects"),
  projects: z.array(ProjectSummarySchema),
});
export type ProjectsFrame = z.infer<typeof ProjectsFrameSchema>;

/**
 * `event` — one {@link RunnerEvent} to STORE + FAN OUT to subscribed clients.
 * The event is envelope-validated but payload-pass-through (forward-compatible).
 */
export const EventFrameSchema = z.object({
  type: z.literal("event"),
  event: RunnerEventSchema,
});
export type EventFrame = z.infer<typeof EventFrameSchema>;

/**
 * `command.accepted` — the runner's ACK of a relay `command`, correlated by
 * `commandId`. Carries the started run's `runId` (+ `sessionId` when known), or
 * an `error` string if the run could not be started (in which case `runId` is
 * typically absent). This is what unblocks the client's original POST.
 */
export const CommandAcceptedFrameSchema = z.object({
  type: z.literal("command.accepted"),
  commandId: z.string().min(1),
  runId: z.string().optional(),
  sessionId: z.string().optional(),
  error: z.string().optional(),
});
export type CommandAcceptedFrame = z.infer<typeof CommandAcceptedFrameSchema>;

/**
 * `project.created` — the runner's reply to a relay `project.create`, correlated
 * by `createId`. Carries the scaffolded/registered `project` on success, or an
 * `error` string on failure (in which case `project` is absent).
 */
export const ProjectCreatedFrameSchema = z.object({
  type: z.literal("project.created"),
  createId: z.string().min(1),
  project: ProjectSummarySchema.optional(),
  error: z.string().optional(),
});
export type ProjectCreatedFrame = z.infer<typeof ProjectCreatedFrameSchema>;

/** `pong` — heartbeat reply to a relay `ping`. */
export const PongFrameSchema = z.object({
  type: z.literal("pong"),
});
export type PongFrame = z.infer<typeof PongFrameSchema>;

/**
 * A project's managed dev-server status (mirrors the runner's `AppServerStatus`).
 * The relay passes it through opaquely from runner to client.
 */
export const AppServerStatusSchema = z.object({
  running: z.boolean(),
  command: z.string(),
  port: z.number().int().positive().optional(),
  ports: z.array(z.number().int().positive()).optional(),
  pid: z.number().int().nonnegative().optional(),
  startedAt: z.string().optional(),
  logTail: z.array(z.string()).optional(),
  untracked: z.boolean().optional(),
});
export type AppServerStatus = z.infer<typeof AppServerStatusSchema>;

/** The set of app-control actions a client can request. */
export const AppActionSchema = z.enum(["start", "stop", "status"]);
export type AppAction = z.infer<typeof AppActionSchema>;

/**
 * `app.result` — the runner's reply to a relay `app.control`, correlated by
 * `requestId`. Carries the dev-server `status` on success, or an `error` string.
 */
export const AppResultFrameSchema = z.object({
  type: z.literal("app.result"),
  requestId: z.string().min(1),
  status: AppServerStatusSchema.optional(),
  error: z.string().optional(),
});
export type AppResultFrame = z.infer<typeof AppResultFrameSchema>;

/**
 * RunnerToRelayFrame — everything a runner may send up the gateway socket.
 */
export const RunnerToRelayFrameSchema = z.discriminatedUnion("type", [
  EnrollFrameSchema,
  HelloFrameSchema,
  ProjectsFrameSchema,
  EventFrameSchema,
  CommandAcceptedFrameSchema,
  ProjectCreatedFrameSchema,
  AppResultFrameSchema,
  PongFrameSchema,
]);
export type RunnerToRelayFrame = z.infer<typeof RunnerToRelayFrameSchema>;

/* ---- Relay -> Runner ---------------------------------------------------- */

/** `enrolled` — reply to a successful `enroll`: the durable token + runnerId. */
export const EnrolledFrameSchema = z.object({
  type: z.literal("enrolled"),
  runnerToken: z.string().min(1),
  runnerId: z.string().min(1),
});
export type EnrolledFrame = z.infer<typeof EnrolledFrameSchema>;

/** `ready` — reply to a successful `hello`: the session is live. */
export const ReadyFrameSchema = z.object({
  type: z.literal("ready"),
  runnerId: z.string().min(1),
});
export type ReadyFrame = z.infer<typeof ReadyFrameSchema>;

/** `error` — an auth / protocol failure. The relay may then close the socket. */
export const GatewayErrorFrameSchema = z.object({
  type: z.literal("error"),
  message: z.string(),
  /** Optional stable, machine-readable slug (e.g. `bad_token`, `expired`). */
  code: z.string().optional(),
});
export type GatewayErrorFrame = z.infer<typeof GatewayErrorFrameSchema>;

/**
 * `command` — the relay asks the runner to START a run. `commandId` correlates
 * the client's POST → this frame → the runner's `command.accepted` → the client
 * response. `input` is the same {@link CommandInput} the client sent.
 */
export const CommandFrameToRunnerSchema = z.object({
  type: z.literal("command"),
  commandId: z.string().min(1),
  projectId: z.string().min(1),
  input: CommandInputSchema,
  /**
   * Server-INJECTED project secrets as a `{ name: value }` map, decrypted by the
   * relay instance that owns the runner IMMEDIATELY before this frame is written
   * to the local runner socket. NEVER client-supplied (the client
   * {@link CommandInput} has no secrets field) and NEVER carried across the
   * cross-instance bus in plaintext — only the owning instance decrypts. Omitted
   * entirely when the project has no secrets. The runner injects these into the
   * run's environment; the relay never logs the values.
   */
  secrets: z.record(z.string()).optional(),
});
export type CommandFrameToRunner = z.infer<typeof CommandFrameToRunnerSchema>;

/**
 * `permission.decision` — the relay forwards a client's decision for a pending
 * `permission.request`. Carries `projectId` + `runId` for routing (the runner's
 * gateway socket multiplexes many runs), then the {@link PermissionDecision}
 * fields.
 */
export const PermissionDecisionFrameToRunnerSchema = z.object({
  type: z.literal("permission.decision"),
  projectId: z.string().min(1),
  runId: z.string().min(1),
  requestId: z.string().min(1),
  behavior: PermissionBehaviorSchema,
  updatedInput: z.record(z.unknown()).optional(),
  message: z.string().optional(),
});
export type PermissionDecisionFrameToRunner = z.infer<
  typeof PermissionDecisionFrameToRunnerSchema
>;

/** `interrupt` — the relay asks the runner to abort a specific run. */
export const InterruptFrameToRunnerSchema = z.object({
  type: z.literal("interrupt"),
  projectId: z.string().min(1),
  runId: z.string().min(1),
});
export type InterruptFrameToRunner = z.infer<typeof InterruptFrameToRunnerSchema>;

/** `interrupt` handled above. `project.create` — the relay asks the runner to
 * SCAFFOLD (or register) a new project on its machine, correlated by `createId`.
 * `input` is the same {@link CreateOrRegisterProjectInput} a client sent. The
 * runner replies `project.created`. */
export const ProjectCreateFrameToRunnerSchema = z.object({
  type: z.literal("project.create"),
  createId: z.string().min(1),
  input: CreateOrRegisterProjectInputSchema,
});
export type ProjectCreateFrameToRunner = z.infer<
  typeof ProjectCreateFrameToRunnerSchema
>;

/**
 * `app.control` — the relay asks the runner to start/stop/report a project's dev
 * server, correlated by `requestId`. The runner replies `app.result`.
 */
export const AppControlFrameToRunnerSchema = z.object({
  type: z.literal("app.control"),
  requestId: z.string().min(1),
  projectId: z.string().min(1),
  action: AppActionSchema,
  command: z.string().optional(),
});
export type AppControlFrameToRunner = z.infer<
  typeof AppControlFrameToRunnerSchema
>;

/** `ping` — heartbeat; the runner should reply `pong`. */
export const PingFrameSchema = z.object({
  type: z.literal("ping"),
});
export type PingFrame = z.infer<typeof PingFrameSchema>;

/**
 * RelayToRunnerFrame — everything the relay may push down the gateway socket.
 */
export const RelayToRunnerFrameSchema = z.discriminatedUnion("type", [
  EnrolledFrameSchema,
  ReadyFrameSchema,
  GatewayErrorFrameSchema,
  CommandFrameToRunnerSchema,
  PermissionDecisionFrameToRunnerSchema,
  InterruptFrameToRunnerSchema,
  ProjectCreateFrameToRunnerSchema,
  AppControlFrameToRunnerSchema,
  PingFrameSchema,
]);
export type RelayToRunnerFrame = z.infer<typeof RelayToRunnerFrameSchema>;
