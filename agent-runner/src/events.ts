/**
 * events.ts — the EVENT MAPPER for the Agent Runner.
 *
 * A pure, side-effect-free translation layer from the Claude Agent SDK's
 * `SDKMessage` stream to our frozen wire protocol's {@link RunnerEvent}s.
 *
 * Design contract:
 *   - {@link mapSdkMessage} takes ONE `SDKMessage` and returns zero-or-more
 *     partial events. Each partial is a {@link RunnerEventBody} (i.e. just
 *     `{ type, ...payload }`) OPTIONALLY carrying a `sessionId` hint.
 *   - It NEVER stamps the envelope (`v`, `seq`, `ts`, `projectId`, `runId`).
 *     The session module owns sequencing + identity and calls
 *     `makeEvent(ctx, body)` for each returned body. The `sessionId` hint lets
 *     the session capture / refresh `ctx.sessionId` (established by `run.started`).
 *   - It is a PURE function: no I/O, no clocks, no randomness. This makes it
 *     trivially unit-testable with hand-built fixtures (see test/events.test.ts).
 *
 * Why the defensive, guard-heavy reads?  The SDK ships its message content
 * blocks via `@anthropic-ai/sdk` types (`BetaMessage`, `MessageParam`,
 * `BetaRawMessageStreamEvent`). That package is an (uninstalled) peer dep, so in
 * this workspace those fields type-resolve to `any`. Rather than trust an
 * unchecked `any`, we treat every content block / stream event as `unknown` and
 * narrow it at runtime with small type guards. This is also robust against the
 * SDK adding new block variants — we simply ignore what we do not recognise.
 */

import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  type RunnerEventBody,
  type FileEditKind,
  type PermissionMode,
  PermissionModeSchema,
} from "./protocol.js";

/* -------------------------------------------------------------------------- */
/*  Public shape                                                              */
/* -------------------------------------------------------------------------- */

/**
 * A protocol event MINUS the envelope the session module stamps, plus an
 * optional `sessionId` hint the mapper extracts from the SDK message.
 *
 * The session module typically does:
 * ```ts
 * for (const { sessionId, ...body } of mapSdkMessage(msg)) {
 *   if (sessionId) ctx.sessionId = sessionId;      // captured at run.started
 *   emit(makeEvent(ctx, body));                    // body is a RunnerEventBody
 * }
 * ```
 */
export type MappedRunnerEvent = RunnerEventBody & { sessionId?: string };

/**
 * Map exactly one {@link SDKMessage} to the protocol events it implies.
 * Unknown / unhandled SDK message variants yield `[]` (a graceful no-op) — the
 * `SDKMessage` union has ~40 members and we deliberately map only the few that
 * carry user-facing signal.
 */
export function mapSdkMessage(msg: SDKMessage): MappedRunnerEvent[] {
  // The session id rides on nearly every SDK message; we forward it as a hint
  // on every emitted event so the session module always has the latest value.
  const sessionId = sessionIdOf(msg);

  const out: MappedRunnerEvent[] = [];
  /** Push a protocol body, attaching the sessionId hint when we have one. */
  const emit = (body: RunnerEventBody): void => {
    out.push(
      sessionId !== undefined
        ? ({ ...body, sessionId } as MappedRunnerEvent)
        : body,
    );
  };

  switch (msg.type) {
    /* ---- system/init -> run.started -------------------------------------- */
    case "system": {
      // The 'system' type covers many subtypes (status, compact_boundary, …).
      // Only the first `init` frame establishes the run.
      if (msg.subtype !== "init") break;
      emit({
        type: "run.started",
        cwd: msg.cwd,
        model: msg.model,
        tools: msg.tools,
        permissionMode: coercePermissionMode(msg.permissionMode),
      });
      break;
    }

    /* ---- assistant -> walk content blocks -------------------------------- */
    case "assistant": {
      for (const block of contentBlocks(msg.message)) {
        mapAssistantBlock(block, emit);
      }
      break;
    }

    /* ---- user -> walk content blocks for tool_result --------------------- */
    case "user": {
      for (const block of contentBlocks(msg.message)) {
        mapUserBlock(block, emit);
      }
      break;
    }

    /* ---- partial (stream_event) -> assistant.delta ----------------------- */
    case "stream_event": {
      const text = extractTextDelta(msg.event);
      if (text !== undefined && text.length > 0) {
        emit({ type: "assistant.delta", text });
      }
      break;
    }

    /* ---- result -> run.result -------------------------------------------- */
    case "result": {
      const totalTokens = sumUsageTokens((msg as { usage?: unknown }).usage);
      emit({
        type: "run.result",
        subtype: msg.subtype,
        isError: msg.is_error,
        // `result` text is only present on the success member.
        ...(msg.subtype === "success" && typeof msg.result === "string"
          ? { result: msg.result }
          : {}),
        numTurns: msg.num_turns,
        totalCostUsd: msg.total_cost_usd,
        // Tokens consumed this run (input + output + cache), surfaced to the phone
        // in place of a dollar figure. Omitted when the SDK reports no usage.
        ...(totalTokens !== undefined ? { totalTokens } : {}),
        durationMs: msg.duration_ms,
      });
      break;
    }

    /* ---- everything else -> no-op ---------------------------------------- */
    default:
      break;
  }

  return out;
}

/* -------------------------------------------------------------------------- */
/*  Assistant / user block mappers                                            */
/* -------------------------------------------------------------------------- */

/** Tool names whose `tool_use` we also surface as a semantic `file.edit`. */
const FILE_EDIT_KIND_BY_TOOL: Readonly<Record<string, FileEditKind>> = {
  Write: "write",
  Edit: "edit",
  MultiEdit: "multiedit",
};

/**
 * Map a single assistant content block to zero-or-more protocol events.
 *   text     -> assistant.message
 *   thinking -> thinking.delta
 *   tool_use -> tool.use  (+ derived file.edit / command.run)
 * Anything else (redacted_thinking, server_tool_use, …) is ignored.
 */
function mapAssistantBlock(
  block: unknown,
  emit: (body: RunnerEventBody) => void,
): void {
  if (!isRecord(block)) return;

  switch (block.type) {
    case "text": {
      const text = asString(block.text);
      if (text !== undefined) emit({ type: "assistant.message", text });
      break;
    }

    case "thinking": {
      const text = asString(block.thinking);
      if (text !== undefined) emit({ type: "thinking.delta", text });
      break;
    }

    case "tool_use": {
      const toolUseId = asString(block.id) ?? "";
      const name = asString(block.name) ?? "";
      const input = asRecord(block.input) ?? {};

      // 1) The raw tool invocation.
      emit({ type: "tool.use", toolUseId, name, input });

      // 2) A derived, semantic event so the phone's feed reads cleanly.
      const editKind = FILE_EDIT_KIND_BY_TOOL[name];
      if (editKind !== undefined) {
        const path = asString(input.file_path);
        if (path !== undefined) {
          emit({ type: "file.edit", toolUseId, path, kind: editKind });
        }
      } else if (name === "Bash") {
        const command = asString(input.command);
        if (command !== undefined) {
          emit({ type: "command.run", toolUseId, command });
        }
      }
      break;
    }

    default:
      break;
  }
}

/**
 * Map a single user content block. We only care about `tool_result` blocks
 * (the outcome of a prior `tool_use`). Text blocks in user messages are the
 * prompt echo and carry no runner signal.
 *
 * We intentionally emit ONLY `tool.result` here (never `command.output`): the
 * mapper cannot know which origin tool a result belongs to without correlation
 * state, so the client correlates by `toolUseId` and derives `command.output`
 * for Bash results on its side. Keeping the mapper stateless keeps it pure.
 */
function mapUserBlock(
  block: unknown,
  emit: (body: RunnerEventBody) => void,
): void {
  if (!isRecord(block)) return;
  if (block.type !== "tool_result") return;

  const toolUseId = asString(block.tool_use_id) ?? "";
  const ok = !(block.is_error === true);
  emit({
    type: "tool.result",
    toolUseId,
    ok,
    content: normalizeToolResultContent(block.content),
  });
}

/* -------------------------------------------------------------------------- */
/*  Small, exported helpers (fixtures-friendly)                               */
/* -------------------------------------------------------------------------- */

/**
 * Read the plain text out of a content block, if it is a text block.
 * Exported because it is the single most useful primitive when asserting on,
 * or building, message fixtures in tests.
 */
export function readBlockText(block: unknown): string | undefined {
  if (!isRecord(block)) return undefined;
  if (block.type === "text") return asString(block.text);
  if (block.type === "thinking") return asString(block.thinking);
  return undefined;
}

/**
 * Pull the token-level text delta out of a raw Anthropic stream event.
 * We map only `content_block_delta` events whose `delta` is a `text_delta`
 * (assistant prose). `thinking_delta` stream events are intentionally NOT
 * mapped: the full `thinking` block on the final assistant message already
 * yields a `thinking.delta`, and mapping both would duplicate the text.
 */
export function extractTextDelta(event: unknown): string | undefined {
  if (!isRecord(event)) return undefined;
  if (event.type !== "content_block_delta") return undefined;
  const delta = event.delta;
  if (!isRecord(delta)) return undefined;
  if (delta.type === "text_delta") return asString(delta.text);
  return undefined;
}

/* -------------------------------------------------------------------------- */
/*  Internal utilities                                                        */
/* -------------------------------------------------------------------------- */

/** The SDK session id, forwarded as a hint. Present on nearly every message. */
function sessionIdOf(msg: SDKMessage): string | undefined {
  const sid = (msg as { session_id?: unknown }).session_id;
  return typeof sid === "string" && sid.length > 0 ? sid : undefined;
}

/**
 * Extract the content-block array from an SDK `message` object. The SDK types
 * resolve to `any` here (uninstalled peer dep), so we narrow defensively:
 * `message.content` may be an array of blocks, a bare string, or absent.
 */
function contentBlocks(message: unknown): unknown[] {
  if (!isRecord(message)) return [];
  const content = message.content;
  return Array.isArray(content) ? content : [];
}

/**
 * Coerce the SDK-supplied permission mode onto our protocol enum. The SDK and
 * protocol unions are identical today, but validating here means a future SDK
 * value we do not model degrades to "default" instead of producing an event
 * that would fail `RunnerEventSchema.parse` downstream.
 */
function coercePermissionMode(mode: unknown): PermissionMode {
  const parsed = PermissionModeSchema.safeParse(mode);
  return parsed.success ? parsed.data : "default";
}

/**
 * Normalize a `tool_result` block's `content` to the protocol's
 * `string | unknown[]` shape. Strings and block-arrays pass through; anything
 * else is JSON-encoded so the wire value is always well-formed.
 */
function normalizeToolResultContent(content: unknown): string | unknown[] {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content;
  if (content === undefined || content === null) return "";
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

/**
 * Sum the token counts out of an SDK result `usage` object into a single
 * "tokens consumed" figure: input + output + cache-creation + cache-read (every
 * numeric token field present). Returns `undefined` when there is no usable
 * usage object so the caller can omit the field. Defensive by design — the SDK's
 * `usage` type resolves to `any` here (uninstalled peer dep).
 */
export function sumUsageTokens(usage: unknown): number | undefined {
  if (!isRecord(usage)) return undefined;
  const fields = [
    "input_tokens",
    "output_tokens",
    "cache_creation_input_tokens",
    "cache_read_input_tokens",
  ];
  let total = 0;
  let sawAny = false;
  for (const f of fields) {
    const v = usage[f];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      total += v;
      sawAny = true;
    }
  }
  return sawAny ? total : undefined;
}

/** Narrow to a plain object (not null, not an array). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Return `value` when it is a string, else `undefined`. */
function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Return `value` when it is a plain object, else `undefined`. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}
