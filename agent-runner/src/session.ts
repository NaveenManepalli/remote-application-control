/**
 * session.ts — the SESSION ENGINE for the Agent Runner (the heart of Phase 2).
 *
 * A {@link RunSession} drives ONE Claude conversation on a project workspace via
 * the Claude Agent SDK's `query()` and translates the SDK's `SDKMessage` stream
 * into our frozen wire protocol's {@link RunnerEvent}s (fully envelope-stamped).
 *
 * It owns three responsibilities the pure {@link mapSdkMessage} mapper and the
 * transport-agnostic {@link PermissionRelay} deliberately leave out:
 *
 *   1. IDENTITY + SEQUENCING — it stamps every emitted event with the run's
 *      `{ v, seq, ts, projectId, runId, sessionId }` envelope via `makeEvent`,
 *      keeping a single monotonic per-run `seq` counter. `sessionId` is captured
 *      from the first `system/init` message (surfaced as a mapper hint).
 *
 *   2. LIFECYCLE + STATUS — it emits a coarse `status` dot (idle · running ·
 *      needs-approval) around the run: `running` at start, `needs-approval` while
 *      a permission prompt is outstanding, `running` again once resolved, and
 *      `idle` at end-of-turn / teardown. Any errors thrown by the SDK loop are
 *      surfaced as a `run.error` event rather than crashing the process.
 *
 *   3. STREAMING INPUT — it feeds the SDK through an async-iterable message queue
 *      ({@link MessageQueue}), so the same live session can accept follow-up user
 *      turns via {@link RunSession.pushMessage} without re-spawning the CLI. The
 *      queue is seeded with the initial `input.text`.
 *
 * Auth note: by default we pass NO `env` and NO API key, so the SDK auto-uses
 * this machine's Claude Code login (subscription / OAuth — see config.ts). The
 * only exception is SERVER-INJECTED per-run secrets: when `input.secrets` is
 * present we set `env` to `{ ...process.env, ...secrets }` (a MERGE that keeps
 * the machine login intact — see `buildOptions`).
 */

import {
  query,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

import {
  makeEvent,
  type RunnerEvent,
  type RunnerEventBody,
  type CommandInput,
  type PermissionMode,
  type PermissionDecision,
  type RunState,
} from "./protocol.js";
import { mapSdkMessage } from "./events.js";
import { PermissionRelay } from "./permissions.js";
import { isRiskyToolCall } from "./risk.js";

/* -------------------------------------------------------------------------- */
/*  Construction options                                                      */
/* -------------------------------------------------------------------------- */

/** Everything a {@link RunSession} needs to drive one run. */
export interface RunSessionOptions {
  /** Project the run belongs to (stamped on every event). */
  projectId: string;
  /** This run's id — one prompt + its follow-ups (stamped on every event). */
  runId: string;
  /** Absolute project working directory handed to `options.cwd`. */
  cwd: string;
  /** The command that starts the run (prompt text, model, mode, resume). */
  input: CommandInput;
  /**
   * Sink for every fully-stamped {@link RunnerEvent} the run emits. Invoked
   * synchronously as messages arrive; keep it non-throwing and cheap (fan it out
   * to the WS/replay layer). Events arrive strictly in ascending `seq` order.
   */
  onEvent: (evt: RunnerEvent) => void;
  /**
   * Permission mode to use when `input.permissionMode` is omitted. Wire this to
   * `Config.defaultPermissionMode`. Falls back to `"default"` if unset.
   */
  defaultPermissionMode?: PermissionMode;
  /**
   * Optional default-deny deadline (ms) for an unanswered permission prompt.
   * Omit / 0 to wait indefinitely for the human (the usual case).
   */
  permissionTimeoutMs?: number;
  /**
   * Optional text appended to the `claude_code` system-prompt preset to shape the
   * assistant's chat narration (see {@link import("./config.js").Config.assistantPersona}).
   * Omit / empty = no append (raw narration). Only affects prose, not tool use.
   */
  assistantPersona?: string;
  /** requestId generator for the permission relay — override in tests. */
  generateRequestId?: () => string;
}

/* -------------------------------------------------------------------------- */
/*  MessageQueue — an async-iterable, push-driven SDKUserMessage stream        */
/* -------------------------------------------------------------------------- */

/**
 * A single-consumer async iterable the SDK pulls user turns from. `push` enqueues
 * a message (delivering it immediately if the consumer is parked awaiting one);
 * `close` ends the stream so the SDK's `for await` completes gracefully.
 *
 * Single-threaded by construction: the consumer is the SDK's internal iteration,
 * producers are `push`/`close` on the event-loop thread, so no locking is needed.
 */
class MessageQueue implements AsyncIterable<SDKUserMessage> {
  private readonly buffer: SDKUserMessage[] = [];
  /** Set while the consumer is parked awaiting the next message. */
  private waiting?: (result: IteratorResult<SDKUserMessage>) => void;
  private closed = false;

  /** Enqueue a user message (no-op once closed). */
  push(message: SDKUserMessage): void {
    if (this.closed) return;
    if (this.waiting !== undefined) {
      const deliver = this.waiting;
      this.waiting = undefined;
      deliver({ value: message, done: false });
    } else {
      this.buffer.push(message);
    }
  }

  /** End the stream; a parked consumer is released with `done: true`. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.waiting !== undefined) {
      const deliver = this.waiting;
      this.waiting = undefined;
      deliver({ value: undefined, done: true });
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    for (;;) {
      const buffered = this.buffer.shift();
      if (buffered !== undefined) {
        yield buffered;
        continue;
      }
      if (this.closed) return;
      const next = await new Promise<IteratorResult<SDKUserMessage>>(
        (resolve) => {
          this.waiting = resolve;
        },
      );
      if (next.done) return;
      yield next.value;
    }
  }
}

/** Build the SDK user-message frame for a plain prompt string. */
function makeUserMessage(text: string): SDKUserMessage {
  return {
    type: "user",
    // `message` is an Anthropic `MessageParam`; the peer type resolves to `any`
    // in this workspace, so this object literal is the faithful wire shape.
    message: { role: "user", content: text },
    parent_tool_use_id: null,
  };
}

/* -------------------------------------------------------------------------- */
/*  RunSession                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Drives one Claude run and emits fully-stamped {@link RunnerEvent}s.
 *
 * ```ts
 * const session = new RunSession({
 *   projectId, runId, cwd, input,
 *   onEvent: (evt) => hub.broadcast(evt),
 * });
 * const sessionId = await session.sessionReady;   // once system/init lands
 * // phone answers a prompt:
 * session.decidePermission(requestId, decision);
 * // follow-up turn on the same live session:
 * session.pushMessage("now add tests");
 * await session.done;                             // loop finished / torn down
 * ```
 */
export class RunSession {
  /* ---- identity (stamped onto every event) ------------------------------ */
  readonly projectId: string;
  readonly runId: string;
  readonly cwd: string;

  /** Resolves with the SDK session id once `system/init` establishes it. */
  readonly sessionReady: Promise<string>;
  /** Settles when the run loop finishes (normal end, teardown, or error). */
  readonly done: Promise<void>;

  private readonly input: CommandInput;
  private readonly onEvent: (evt: RunnerEvent) => void;
  private readonly permissionMode: PermissionMode;
  /** Plain-English narration append for the system prompt (empty = disabled). */
  private readonly assistantPersona: string;

  private readonly relay: PermissionRelay;
  private readonly inputQueue = new MessageQueue();

  /** Monotonic, 0-based per-run sequence number. */
  private seq = 0;
  /** Captured SDK session id (undefined until `system/init`). */
  private currentSessionId: string | undefined;
  private sessionResolved = false;
  private resolveSession!: (id: string) => void;

  /** Current coarse run state; `status` events are emitted only on change. */
  private state: RunState | undefined;
  /** True once teardown was requested, so SDK-loop errors are suppressed. */
  private closing = false;

  /** The live SDK query — retained for `.interrupt()` / `.close()`. */
  private queryHandle: Query | undefined;

  constructor(options: RunSessionOptions) {
    this.projectId = options.projectId;
    this.runId = options.runId;
    this.cwd = options.cwd;
    this.input = options.input;
    this.onEvent = options.onEvent;
    this.assistantPersona = options.assistantPersona?.trim() ?? "";
    this.permissionMode =
      this.input.permissionMode ?? options.defaultPermissionMode ?? "default";

    this.sessionReady = new Promise<string>((resolve) => {
      this.resolveSession = resolve;
    });

    // Wire the permission relay to emit protocol events + drive the status dot.
    this.relay = new PermissionRelay({
      onRequest: (requestId, toolName, input, suggestions, toolUseId) => {
        this.emit({
          type: "permission.request",
          requestId,
          toolName,
          input,
          // `PermissionUpdate[]` is structurally a `Record<string, unknown>[]`,
          // which is exactly the protocol's opaque `suggestions` shape.
          ...(suggestions !== undefined ? { suggestions } : {}),
          ...(toolUseId !== undefined ? { toolUseId } : {}),
        });
        this.setState("needs-approval");
      },
      onResolve: (requestId, behavior) => {
        this.emit({ type: "permission.resolved", requestId, behavior });
        // Resume "running" once the last outstanding prompt clears.
        if (this.relay.pendingCount === 0 && this.state === "needs-approval") {
          this.setState("running");
        }
      },
      // "auto" mode: auto-approve everything the risk gate deems safe (file
      // reads/writes inside the project, routine commands); only genuinely risky
      // operations still prompt. Other modes never auto-approve.
      ...(this.permissionMode === "auto"
        ? {
            autoApprove: (toolName: string, input: Record<string, unknown>): boolean =>
              !isRiskyToolCall(toolName, input, this.cwd),
          }
        : {}),
      ...(options.permissionTimeoutMs !== undefined
        ? { timeoutMs: options.permissionTimeoutMs }
        : {}),
      ...(options.generateRequestId !== undefined
        ? { generateId: options.generateRequestId }
        : {}),
    });

    // Seed the input stream with the initial prompt, then start driving.
    this.inputQueue.push(makeUserMessage(this.input.text));
    this.done = this.run();
  }

  /* ---- public surface --------------------------------------------------- */

  /** The SDK session id, once `system/init` has been seen (else `undefined`). */
  get sessionId(): string | undefined {
    return this.currentSessionId;
  }

  /** The current coarse run state (`undefined` before the loop starts). */
  get runState(): RunState | undefined {
    return this.state;
  }

  /**
   * Forward the phone's decision to the parked permission request. Returns
   * `false` (no-op) if the `requestId` is unknown or already settled — safe
   * against duplicate / late frames.
   */
  decidePermission(requestId: string, decision: PermissionDecision): boolean {
    return this.relay.resolve(requestId, decision);
  }

  /**
   * Enqueue a follow-up user turn on this live session (streaming input mode).
   * No-op once the session has been closed.
   */
  pushMessage(text: string): void {
    this.inputQueue.push(makeUserMessage(text));
  }

  /**
   * Abort the in-flight turn. Maps to the SDK `Query.interrupt()`; any parked
   * permission prompt is auto-denied by the relay's abort wiring. The session
   * stays open for further input unless {@link close} is also called.
   */
  async interrupt(): Promise<void> {
    await this.queryHandle?.interrupt();
  }

  /**
   * Tear the session down: deny outstanding prompts, end the input stream, and
   * close the SDK query. The {@link done} promise resolves once the loop unwinds.
   * Idempotent.
   */
  close(): void {
    this.closing = true;
    this.relay.abortAll();
    this.inputQueue.close();
    this.queryHandle?.close();
  }

  /* ---- the run loop ----------------------------------------------------- */

  /**
   * Create the SDK query and pump its message stream to {@link handleMessage}.
   * Never rejects: SDK/transport failures become a `run.error` event, and the
   * `finally` always lands the status on `idle`.
   */
  private async run(): Promise<void> {
    this.setState("running");
    try {
      this.queryHandle = query({
        prompt: this.inputQueue,
        options: this.buildOptions(),
      });
      for await (const msg of this.queryHandle) {
        this.handleMessage(msg);
      }
    } catch (err) {
      // Suppress the AbortError-style throw that a deliberate close() provokes.
      if (!this.closing) {
        this.emit({ type: "run.error", message: describeError(err) });
      }
    } finally {
      // Settle any still-pending prompts, then land the status dot on idle.
      this.relay.abortAll();
      this.setState("idle");
    }
  }

  /**
   * Assemble the SDK `Options`.
   *
   * `env`: by default we set NO `env`, so the SDK subprocess inherits this
   * machine's `process.env` — including the Claude Code login/auth. When the run
   * carries SERVER-INJECTED `input.secrets` (attached by the relay, never by a
   * client — see protocol.ts), we set `env` to a MERGE of `{ ...process.env,
   * ...secrets }`. The merge is mandatory: the SDK REPLACES the subprocess
   * environment entirely when `env` is provided, so spreading `process.env`
   * first is what preserves the machine's Claude login (and PATH/HOME/…). Secret
   * VALUES are never logged.
   */
  private buildOptions(): Options {
    const options: Options = {
      // Append the plain-English persona (when set) to the claude_code preset so
      // the assistant's chat prose stays non-technical; the raw detail lives on the
      // Technical Log screen. An empty persona leaves the preset untouched.
      systemPrompt:
        this.assistantPersona.length > 0
          ? { type: "preset", preset: "claude_code", append: this.assistantPersona }
          : { type: "preset", preset: "claude_code" },
      cwd: this.cwd,
      // "auto" is a RUNNER concept (risk-gated auto-approval via canUseTool), not
      // an SDK mode we want here: the SDK's own "auto" classifier is too permissive
      // (it silently runs even destructive commands). Map it to "default" so the SDK
      // routes every gated call through our canUseTool, where the risk gate decides
      // silently-allow vs. ask. Other modes pass straight through.
      permissionMode:
        this.permissionMode === "auto" ? "default" : this.permissionMode,
      includePartialMessages: true,
      canUseTool: this.relay.canUseTool,
    };
    if (this.input.model !== undefined) options.model = this.input.model;
    if (this.input.resume !== undefined) options.resume = this.input.resume;
    if (
      this.input.secrets !== undefined &&
      Object.keys(this.input.secrets).length > 0
    ) {
      // MERGE, never REPLACE: keep process.env (Claude login/auth) intact.
      options.env = { ...process.env, ...this.input.secrets };
    }
    return options;
  }

  /**
   * Translate one SDK message to protocol events and manage the status dot:
   *   - any non-`result` activity resumes `running` from an idle follow-up gap;
   *   - the mapper's bodies are stamped + emitted (capturing `sessionId` first
   *     so `run.started`'s own envelope carries it);
   *   - a `result` message lands the turn on `idle`.
   */
  private handleMessage(msg: SDKMessage): void {
    // A fresh turn after an idle gap: flip the dot back to running. (Never
    // overrides needs-approval — only the relay clears that.)
    if (msg.type !== "result" && this.state === "idle") {
      this.setState("running");
    }

    for (const mapped of mapSdkMessage(msg)) {
      const { sessionId, ...body } = mapped;
      if (sessionId !== undefined) this.captureSessionId(sessionId);
      // Report the RUNNER-level mode on run.started: the SDK's system/init echoes
      // the coerced SDK mode ("default" for our "auto"), which would hide from the
      // client that this run is risk-gated. Restore the requested mode.
      if (body.type === "run.started") {
        this.emit({ ...body, permissionMode: this.permissionMode });
      } else {
        this.emit(body);
      }
    }

    if (msg.type === "result") this.setState("idle");
  }

  /* ---- emit / state helpers -------------------------------------------- */

  /** Stamp a protocol body with the run envelope and hand it to `onEvent`. */
  private emit(body: RunnerEventBody): void {
    const evt = makeEvent(
      {
        seq: this.seq++,
        projectId: this.projectId,
        runId: this.runId,
        ...(this.currentSessionId !== undefined
          ? { sessionId: this.currentSessionId }
          : {}),
      },
      body,
    );
    this.onEvent(evt);
  }

  /** Emit a `status` event only when the coarse state actually changes. */
  private setState(state: RunState, note?: string): void {
    if (this.state === state) return;
    this.state = state;
    this.emit({ type: "status", state, ...(note !== undefined ? { note } : {}) });
  }

  /** Record the session id; resolve {@link sessionReady} on the first sighting. */
  private captureSessionId(id: string): void {
    this.currentSessionId = id;
    if (!this.sessionResolved) {
      this.sessionResolved = true;
      this.resolveSession(id);
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  Internal utilities                                                        */
/* -------------------------------------------------------------------------- */

/** Best-effort human-readable message from an unknown thrown value. */
function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
