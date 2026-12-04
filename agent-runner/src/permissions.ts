/**
 * permissions.ts — the PERMISSION RELAY for the Agent Runner.
 *
 * The Claude Agent SDK asks for permission through `options.canUseTool`, an
 * async callback the SDK AWAITS before running a tool. This module turns that
 * synchronous-looking await into an asynchronous round-trip to a remote human:
 *
 *      SDK ──canUseTool()──►  PermissionRelay
 *                               │  (a) mint a requestId
 *                               │  (b) park a pending Promise
 *                               │  (c) onRequest(...)  ──► session emits
 *                               │                          `permission.request`
 *                               ▼
 *                          (returns the pending Promise; SDK is now blocked)
 *
 *      phone ──PermissionDecision──► session ──relay.resolve(requestId, …)──►
 *                               │
 *                               ▼  the parked Promise fulfils with a SDK
 *                                  PermissionResult, unblocking the SDK.
 *
 * The relay is transport-agnostic: it knows nothing about WebSockets, REST, or
 * the wire protocol beyond the small {@link PermissionDecision} DTO. The session
 * module wires `onRequest` -> emit `permission.request`, and `onResolve` ->
 * emit `permission.resolved`.
 *
 * Safety valves:
 *   - AbortSignal: if the SDK aborts the request (run interrupted / torn down),
 *     the pending Promise settles as a `deny` so the SDK never hangs.
 *   - Optional default-deny timeout: if configured, an unanswered request
 *     auto-denies after `timeoutMs`. Off by default (wait forever for a human).
 *   - `abortAll()`: deny every outstanding request at once (run teardown).
 */

import type {
  CanUseTool,
  PermissionResult,
  PermissionUpdate,
} from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import type { PermissionBehavior, PermissionDecision } from "./protocol.js";

/* -------------------------------------------------------------------------- */
/*  Callback + option types                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Fired when a tool call falls through to a prompt, AFTER the pending Promise
 * is registered (so a `resolve()` racing in from the wire can never miss it).
 * The session module turns this into a `permission.request` event.
 *
 *   requestId  — correlation id the phone echoes back in a PermissionDecision.
 *   toolName   — the tool the model wants to run.
 *   input      — the tool's opaque input (`Record<string, unknown>`).
 *   suggestions— SDK "always allow …" `PermissionUpdate[]`, if the SDK offered any.
 *   toolUseId  — the id of the originating assistant `tool_use` block, if known.
 */
export type OnPermissionRequest = (
  requestId: string,
  toolName: string,
  input: Record<string, unknown>,
  suggestions: PermissionUpdate[] | undefined,
  toolUseId: string | undefined,
) => void;

/**
 * Fired whenever a pending request settles — by {@link PermissionRelay.resolve},
 * by the abort signal, by timeout, or by {@link PermissionRelay.abortAll}. The
 * session module turns this into a `permission.resolved` event. `behavior` is
 * the terminal decision (`allow` | `deny`).
 */
export type OnPermissionResolve = (
  requestId: string,
  behavior: PermissionBehavior,
) => void;

/** Construction options for {@link PermissionRelay}. */
export interface PermissionRelayOptions {
  /** Emit-side hook: a new request needs a human decision. */
  onRequest?: OnPermissionRequest;
  /** Emit-side hook: a request reached a terminal decision. */
  onResolve?: OnPermissionResolve;
  /**
   * "auto" mode gate: return `true` to AUTO-APPROVE a tool call immediately (no
   * human prompt, no `permission.request`/`resolved` events — the call just runs
   * and still appears in the technical log as a normal `tool.use`). Return
   * `false` to route it to the human as usual. Omitted ⇒ every call prompts (the
   * default-deny, human-in-the-loop behaviour). The tool still shows in the log
   * either way; this only decides whether the human is asked first.
   */
  autoApprove?: (toolName: string, input: Record<string, unknown>) => boolean;
  /**
   * Default-deny deadline in milliseconds. When set (> 0), an unanswered
   * request auto-denies after this long. Omit / 0 to wait indefinitely.
   */
  timeoutMs?: number;
  /** `deny` message used when a decision is `deny` but carries no message. */
  defaultDenyMessage?: string;
  /** `deny` message used when a request times out. */
  timeoutMessage?: string;
  /** `deny` message used when the SDK aborts the request. */
  abortMessage?: string;
  /** requestId generator — override for deterministic tests. */
  generateId?: () => string;
}

/* -------------------------------------------------------------------------- */
/*  Internal pending-request record                                           */
/* -------------------------------------------------------------------------- */

interface PendingRequest {
  /** Fulfil the Promise handed back to the SDK's `canUseTool`. */
  readonly resolve: (result: PermissionResult) => void;
  /** Detach the abort listener and clear the timeout timer. */
  readonly cleanup: () => void;
  /**
   * The tool input exactly as the SDK presented it. Used as the default
   * `updatedInput` for an `allow` decision that doesn't override it: the CLI's
   * permission-control schema requires `updatedInput` to be present on allow,
   * so we echo the original input back rather than omit the field.
   */
  readonly originalInput: Record<string, unknown>;
}

/* -------------------------------------------------------------------------- */
/*  PermissionRelay                                                           */
/* -------------------------------------------------------------------------- */

const DEFAULT_DENY_MESSAGE = "Permission denied.";
const DEFAULT_TIMEOUT_MESSAGE = "Permission request timed out.";
const DEFAULT_ABORT_MESSAGE = "Permission request aborted.";

/**
 * Brokers SDK permission prompts to an out-of-band decider (the phone).
 *
 * Usage:
 * ```ts
 * const relay = new PermissionRelay({
 *   onRequest: (id, name, input, sugg, tuid) => emitPermissionRequest(...),
 *   onResolve: (id, behavior) => emitPermissionResolved(...),
 * });
 * const q = query({ prompt, options: { canUseTool: relay.canUseTool, ... } });
 * // later, when the phone answers:
 * relay.resolve(decision.requestId, decision);
 * ```
 */
export class PermissionRelay {
  private readonly pending = new Map<string, PendingRequest>();

  private readonly onRequest?: OnPermissionRequest;
  private readonly onResolve?: OnPermissionResolve;
  private readonly autoApprove?: (
    toolName: string,
    input: Record<string, unknown>,
  ) => boolean;
  private readonly timeoutMs?: number;
  private readonly defaultDenyMessage: string;
  private readonly timeoutMessage: string;
  private readonly abortMessage: string;
  private readonly generateId: () => string;

  constructor(options: PermissionRelayOptions = {}) {
    this.onRequest = options.onRequest;
    this.onResolve = options.onResolve;
    this.autoApprove = options.autoApprove;
    this.timeoutMs = options.timeoutMs;
    this.defaultDenyMessage = options.defaultDenyMessage ?? DEFAULT_DENY_MESSAGE;
    this.timeoutMessage = options.timeoutMessage ?? DEFAULT_TIMEOUT_MESSAGE;
    this.abortMessage = options.abortMessage ?? DEFAULT_ABORT_MESSAGE;
    this.generateId = options.generateId ?? (() => randomUUID());
  }

  /**
   * The SDK-compatible `canUseTool` callback. Pass this straight into
   * `query({ options: { canUseTool: relay.canUseTool } })`.
   *
   * Declared as an arrow-function property so `this` stays bound when the SDK
   * invokes it detached from the instance. Returns a Promise that stays pending
   * until {@link resolve} (or a timeout / abort) settles it.
   */
  readonly canUseTool: CanUseTool = (toolName, input, options) => {
    // "auto" mode: safe calls skip the human entirely — resolve allow at once,
    // emitting NO permission events (the tool still surfaces as a normal tool.use
    // in the technical log). Only calls the gate deems risky fall through to the
    // human round-trip below. `updatedInput` is echoed back (the CLI's allow arm
    // requires it). A throwing gate is treated as "ask" (fail safe).
    if (this.autoApprove !== undefined) {
      let approved = false;
      try {
        approved = this.autoApprove(toolName, input);
      } catch {
        approved = false;
      }
      if (approved) {
        return Promise.resolve<PermissionResult>({
          behavior: "allow",
          updatedInput: input,
        });
      }
    }

    const requestId = this.generateId();

    return new Promise<PermissionResult>((resolvePromise) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const signal = options.signal;

      const onAbort = (): void => {
        this.settle(requestId, this.denyResult(this.abortMessage), "deny");
      };

      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };

      // (b) Park the pending Promise BEFORE notifying, so a decision that races
      //     back in from the wire during onRequest() always finds it.
      this.pending.set(requestId, {
        resolve: resolvePromise,
        cleanup,
        originalInput: input,
      });

      // (c) Announce the request; the session emits `permission.request`.
      this.onRequest?.(
        requestId,
        toolName,
        input,
        options.suggestions,
        options.toolUseID,
      );

      // Abort wiring: settle as deny if the SDK gives up on this request.
      if (signal !== undefined) {
        if (signal.aborted) {
          this.settle(requestId, this.denyResult(this.abortMessage), "deny");
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      // Optional default-deny deadline.
      if (this.timeoutMs !== undefined && this.timeoutMs > 0) {
        timer = setTimeout(() => {
          this.settle(requestId, this.denyResult(this.timeoutMessage), "deny");
        }, this.timeoutMs);
        // Do not let a dangling permission timer keep the process alive.
        timer.unref?.();
      }
    });
  };

  /**
   * Resolve a pending permission request with the phone's decision, turning it
   * into an SDK {@link PermissionResult}. No-op (returns `false`) if the
   * requestId is unknown or already settled — safe against duplicate/late frames.
   *
   *   allow -> `{ behavior:"allow", updatedInput }`  (always present — see below)
   *   deny  -> `{ behavior:"deny", message }`
   *
   * On `allow` we ALWAYS send `updatedInput`: the CLI's permission-control
   * schema rejects an allow arm without it (`ZodError: invalid_union`). When the
   * client didn't override the input we echo the original tool input back.
   */
  resolve(requestId: string, decision: PermissionDecision): boolean {
    const entry = this.pending.get(requestId);
    const result: PermissionResult =
      decision.behavior === "allow"
        ? {
            behavior: "allow",
            updatedInput: decision.updatedInput ?? entry?.originalInput ?? {},
          }
        : {
            behavior: "deny",
            message: decision.message ?? this.defaultDenyMessage,
          };

    return this.settle(requestId, result, decision.behavior);
  }

  /**
   * Deny every outstanding request at once (e.g. the run was interrupted or the
   * session is being torn down). Each settles via the normal path, so
   * `onResolve` fires for all of them.
   */
  abortAll(message?: string): void {
    const deny = this.denyResult(message ?? this.abortMessage);
    // Snapshot ids first: settle() mutates the map as we go.
    for (const requestId of [...this.pending.keys()]) {
      this.settle(requestId, deny, "deny");
    }
  }

  /** Whether a request is still awaiting a decision. */
  isPending(requestId: string): boolean {
    return this.pending.has(requestId);
  }

  /** Count of requests still awaiting a decision. */
  get pendingCount(): number {
    return this.pending.size;
  }

  /* ---- internals -------------------------------------------------------- */

  /**
   * Settle a pending request exactly once: detach listeners, drop it from the
   * map, fulfil its Promise, and fire `onResolve`. Returns whether it matched a
   * live pending request.
   */
  private settle(
    requestId: string,
    result: PermissionResult,
    behavior: PermissionBehavior,
  ): boolean {
    const entry = this.pending.get(requestId);
    if (entry === undefined) return false;
    this.pending.delete(requestId);
    entry.cleanup();
    entry.resolve(result);
    this.onResolve?.(requestId, behavior);
    return true;
  }

  /** Build a `deny` PermissionResult with the given human-facing message. */
  private denyResult(message: string): PermissionResult {
    return { behavior: "deny", message };
  }
}

/**
 * Factory mirror of `new PermissionRelay(options)`, for call sites that prefer
 * a function over a constructor.
 */
export function createPermissionRelay(
  options: PermissionRelayOptions = {},
): PermissionRelay {
  return new PermissionRelay(options);
}
