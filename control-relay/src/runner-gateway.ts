/**
 * runner-gateway.ts — the RUNNER dial-in WebSocket surface (`GET /runner`).
 *
 * Runners live behind NAT/firewalls, so they DIAL OUT to the relay and hold one
 * long-lived WebSocket each. This module owns the server side of that socket:
 *
 *   1. AUTH HANDSHAKE. The very first frame a runner sends must be either
 *        • `enroll` — a fresh runner presenting its one-time enrollment token.
 *          We consume it ({@link AuthService.consumeEnrollmentToken}) and reply
 *          `enrolled` with a durable runner token + the assigned runnerId; or
 *        • `hello`  — a returning runner presenting its durable runner token. We
 *          verify it ({@link AuthService.verifyRunnerToken}) and reply `ready`.
 *      Any other first frame — or an auth failure — gets an `error` frame and an
 *      immediate close.
 *
 *   2. REGISTRATION. Once authenticated we hand the {@link Hub} a send callback
 *      bound to this socket ({@link Hub.registerRunner}). The hub can now push
 *      `command` / `permission.decision` / `interrupt` frames down to this runner
 *      and marks it ONLINE in the registry. The returned `unregister()` closure
 *      (called on close) flips it back OFFLINE — identity-guarded, so a stale
 *      close after a reconnect can't yank the fresh connection down.
 *
 *   3. PUMP. Every subsequent inbound frame is zod-validated against
 *      {@link RunnerToRelayFrameSchema} and handed to {@link Hub.onRunnerFrame},
 *      which stores events, correlates command acks, and (re)binds projects.
 *
 *   4. HEARTBEAT. We send an application-level `ping` on an interval; the runner
 *      replies `pong` (any inbound traffic counts as liveness). A socket that
 *      misses a full interval without a peep is terminated.
 *
 * The gateway owns ALL socket lifecycle concerns; the Hub stays transport-
 * agnostic (it only ever sees plain frames + send callbacks).
 */

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import { WebSocket, WebSocketServer, type RawData } from "ws";

import { AuthError, type AuthService } from "./auth.js";
import { clientIp, type RateLimiter } from "./rate-limit.js";
import type { Hub } from "./hub.js";
import type { ProjectRegistry } from "./registry.js";
import {
  RunnerToRelayFrameSchema,
  type RelayToRunnerFrame,
  type RunnerToRelayFrame,
} from "./protocol.js";

/* -------------------------------------------------------------------------- */
/*  Options                                                                    */
/* -------------------------------------------------------------------------- */

export interface RunnerGatewayOptions {
  /** Auth service — consumes enrollment tokens, verifies runner tokens. */
  auth: AuthService;
  /** The message bus — registration, frame routing, command correlation. */
  hub: Hub;
  /**
   * Project registry — records durable runner OWNERSHIP (`owner_instance`) as a
   * runner's socket opens (this instance) and closes (cleared).
   */
  registry: ProjectRegistry;
  /**
   * Interval between heartbeat `ping` frames (ms). A socket that goes a full
   * interval with no inbound traffic is terminated. Default 30_000.
   */
  heartbeatIntervalMs?: number;
  /**
   * How long to wait for the first `enroll`/`hello` before closing an
   * unauthenticated socket (ms). Default 15_000.
   */
  authTimeoutMs?: number;
  /**
   * Optional per-instance rate limiter guarding `/runner` upgrade attempts
   * (enrollment/runner-token guessing — SEC-4). Omitted ⇒ not throttled.
   */
  rateLimiter?: RateLimiter;
  /** Trust `X-Forwarded-For` for the client IP (behind a TLS-terminating proxy). */
  trustProxy?: boolean;
  /** Number of trusted proxy hops in front of the relay (default 1). */
  trustedProxyHops?: number;
}

/** Default heartbeat cadence (30 s). */
const DEFAULT_HEARTBEAT_MS = 30_000;
/** Default window to complete the auth handshake (15 s). */
const DEFAULT_AUTH_TIMEOUT_MS = 15_000;

/** Max bytes in a single runner WS frame (bounds pre-auth memory; ws default ~100 MB). */
const RUNNER_MAX_FRAME_BYTES = 1_000_000;

/** WebSocket close code for a policy/auth violation (RFC 6455 §7.4.1). */
const CLOSE_POLICY_VIOLATION = 1008;

/* -------------------------------------------------------------------------- */
/*  RunnerGateway                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Handles WebSocket connections at `/runner`. Construct it with the shared
 * {@link AuthService} + {@link Hub}, then feed it upgrades from the HTTP server's
 * `upgrade` event via {@link handleUpgrade}.
 */
export class RunnerGateway {
  /**
   * `noServer` — the shared HTTP server performs the upgrade routing for us.
   * `maxPayload` caps a single frame at 1 MB: the pre-auth `enroll`/`hello`
   * handshake is tiny, so this bounds pre-auth memory on an exposed relay (the
   * `ws` default is ~100 MB).
   */
  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: RUNNER_MAX_FRAME_BYTES,
  });

  private readonly auth: AuthService;
  private readonly hub: Hub;
  private readonly registry: ProjectRegistry;
  private readonly heartbeatIntervalMs: number;
  private readonly authTimeoutMs: number;
  private readonly rateLimiter?: RateLimiter;
  private readonly trustProxy: boolean;
  private readonly trustedProxyHops: number;

  constructor(options: RunnerGatewayOptions) {
    this.auth = options.auth;
    this.hub = options.hub;
    this.registry = options.registry;
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;
    this.authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
    this.rateLimiter = options.rateLimiter;
    this.trustProxy = options.trustProxy ?? false;
    this.trustedProxyHops = options.trustedProxyHops ?? 1;
  }

  /**
   * Complete a WebSocket upgrade for a `/runner` request. The server routes only
   * `/runner` upgrades here (path matching lives in server.ts). Upgrade attempts
   * are rate-limited per IP BEFORE the socket is accepted (the auth handshake
   * itself happens in `onConnection`), throttling enrollment/token guessing.
   */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.rateLimiter !== undefined) {
      const ip = clientIp(req, this.trustProxy, this.trustedProxyHops);
      if (!this.rateLimiter.check(`runner:${ip}`).allowed) {
        socket.write(
          "HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n",
        );
        socket.destroy();
        return;
      }
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws));
  }

  /** Terminate every live runner socket and stop the WS server (shutdown). */
  close(): void {
    for (const ws of this.wss.clients) ws.terminate();
    this.wss.close();
  }

  /* ---- per-connection lifecycle ---------------------------------------- */

  private onConnection(ws: WebSocket): void {
    /** Serialize + write one relay→runner frame (drops silently if not open). */
    const send = (frame: RelayToRunnerFrame): void => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
    };

    /** Send an `error` frame then close with a policy-violation code. */
    const fail = (message: string, code: string): void => {
      send({ type: "error", message, code });
      ws.close(CLOSE_POLICY_VIOLATION, code);
    };

    // Per-socket state. `runnerId`/`unregister` are set once auth succeeds.
    let authed = false;
    let runnerId: string | undefined;
    let unregister: (() => void) | undefined;
    /** Liveness flag toggled by the heartbeat loop; reset by any inbound frame. */
    let alive = true;
    let heartbeat: ReturnType<typeof setInterval> | undefined;

    // Drop the socket if the runner never authenticates in time.
    const authTimer = setTimeout(() => {
      if (!authed) fail("authentication handshake timed out", "auth_timeout");
    }, this.authTimeoutMs);
    authTimer.unref();

    /** Begin the heartbeat loop once the socket is authenticated. */
    const startHeartbeat = (): void => {
      heartbeat = setInterval(() => {
        if (!alive) {
          // Missed a whole interval with no traffic — assume the socket is dead.
          ws.terminate();
          return;
        }
        alive = false;
        send({ type: "ping" });
      }, this.heartbeatIntervalMs);
      heartbeat.unref();
    };

    /** Consume the FIRST frame as an `enroll` or `hello`; anything else fails. */
    const handleAuthFrame = async (frame: RunnerToRelayFrame): Promise<void> => {
      if (frame.type === "enroll") {
        let result;
        try {
          result = await this.auth.consumeEnrollmentToken(
            frame.enrollmentToken,
            { name: frame.name, runnerId: frame.runnerId },
          );
        } catch (err) {
          const code = err instanceof AuthError ? err.code : "enroll_failed";
          const message =
            err instanceof Error ? err.message : "enrollment failed";
          fail(message, code);
          return;
        }
        runnerId = result.runnerId;
        send({
          type: "enrolled",
          runnerToken: result.runnerToken,
          runnerId: result.runnerId,
        });
      } else if (frame.type === "hello") {
        const id = await this.auth.verifyRunnerToken(frame.runnerToken);
        if (id === null) {
          fail("runner token is invalid", "bad_token");
          return;
        }
        runnerId = id;
        send({ type: "ready", runnerId: id });
      } else {
        fail("first frame must be 'enroll' or 'hello'", "expected_auth");
        return;
      }

      // Auth succeeded — promote the socket and start serving it.
      authed = true;
      clearTimeout(authTimer);
      // registerRunner marks the runner ONLINE locally and returns the offline
      // teardown; then record durable OWNERSHIP (owner_instance = this instance).
      unregister = this.hub.registerRunner(runnerId, send);
      await this.registry.setRunnerOwner(runnerId, true);
      startHeartbeat();
    };

    /**
     * Process one inbound frame: pre-auth it must be the `enroll`/`hello`
     * handshake; post-auth it is routed to the hub. Returns a promise so the
     * caller can SERIALIZE processing per connection (async event appends stay
     * ordered — frame N+1 only starts after frame N settles).
     */
    const handleFrame = async (data: RawData): Promise<void> => {
      let json: unknown;
      try {
        json = JSON.parse(data.toString());
      } catch {
        // Pre-auth: a malformed first frame is fatal. Post-auth: ignore noise.
        if (!authed) fail("first frame is not valid JSON", "bad_frame");
        return;
      }

      const parsed = RunnerToRelayFrameSchema.safeParse(json);
      if (!parsed.success) {
        if (!authed) fail("first frame is not a valid runner frame", "bad_frame");
        return; // post-auth: silently drop unrecognized frames
      }

      if (!authed) {
        await handleAuthFrame(parsed.data);
      } else {
        // runnerId is defined once authed === true.
        await this.hub.onRunnerFrame(runnerId as string, parsed.data);
      }
    };

    // Per-connection FIFO: each frame's async handling is chained after the
    // previous one so ordered appends (seq N, N+1, …) never race or reorder.
    let queue: Promise<void> = Promise.resolve();
    ws.on("message", (data: RawData) => {
      // Any inbound traffic (including `pong`) proves the socket is alive — mark
      // it synchronously, independent of when the queued handler actually runs.
      alive = true;
      queue = queue
        .then(() => handleFrame(data))
        .catch((err) => {
          console.error("[control-relay] runner frame handling failed:", err);
        });
    });

    ws.on("close", () => {
      clearTimeout(authTimer);
      if (heartbeat !== undefined) clearInterval(heartbeat);
      // Marks the runner OFFLINE locally (identity-guarded: a no-op if the
      // runner has already reconnected on a newer socket).
      unregister?.();
      // Clear durable OWNERSHIP, but only if this close actually took the runner
      // offline HERE — if a newer socket replaced it, isRunnerConnected stays
      // true and we must not clear the fresh owner (mirrors the identity guard).
      const id = runnerId;
      if (id !== undefined && !this.hub.isRunnerConnected(id)) {
        void this.registry.setRunnerOwner(id, false).catch((err) => {
          console.error("[control-relay] clearing runner owner failed:", err);
        });
        // The runner is gone. Arm the grace timer that ends its still-active runs
        // if it does not reconnect — otherwise a run blocked on a permission would
        // stay pending forever and a reconnecting client would loop on the dead
        // prompt. A prompt reconnect (same runnerId) cancels this in registerRunner.
        this.hub.scheduleRunnerReconcile(id);
      }
    });

    // Swallow socket-level errors; the `close` handler performs all cleanup.
    ws.on("error", () => {
      /* ignore */
    });
  }
}

/** Factory mirror of `new RunnerGateway(options)`. */
export function createRunnerGateway(options: RunnerGatewayOptions): RunnerGateway {
  return new RunnerGateway(options);
}
