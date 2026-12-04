/**
 * relay-bridge.ts — the RUNNER-SIDE RELAY BRIDGE.
 *
 * A small, standalone adapter process that makes a Phase-2 Agent Runner reachable
 * through the Phase-3 Control Relay by DIALING OUT to it. Runners live behind
 * NAT/firewalls, so instead of the relay reaching in, the bridge holds ONE
 * long-lived WebSocket UP to the relay's `/runner` gateway and drives the local
 * runner entirely through its documented localhost REST + WebSocket API
 * (see `PROTOCOL.md`). The runner is treated as an opaque black box — the bridge
 * never imports its internals, only speaks its wire protocol.
 *
 * What it does, end to end:
 *
 *   1. AUTH. Connect to `<RELAY_URL>/runner`. First time, present the one-time
 *      `RUNNER_ENROLLMENT_TOKEN` in an `enroll` frame; the relay replies
 *      `enrolled` with a durable runner token, which we persist to a small JSON
 *      file. On every later (re)connect we present that token in a `hello` frame.
 *
 *   2. ANNOUNCE. After `enrolled`/`ready`, `GET <RUNNER_API>/projects` and push a
 *      `{ type:"projects", projects }` frame up. Refreshed on an interval so the
 *      relay's project list tracks the runner.
 *
 *   3. EVENTS. For each project, open a WebSocket to `<RUNNER_API>/ws`, `subscribe`
 *      to it, and forward every `RunnerEvent` up as `{ type:"event", event }`.
 *
 *   4. COMMANDS. On a relay `command` frame, ensure a `/ws` subscription exists for
 *      the project (so its events flow), `POST <RUNNER_API>/projects/:id/messages`,
 *      and reply `{ type:"command.accepted", commandId, runId, sessionId? }` (or an
 *      `error`) — this is what unblocks the client's original POST at the relay.
 *
 *   5. CONTROL. On `permission.decision` → `POST /runs/:runId/permissions/:reqId`;
 *      on `interrupt` → `POST /runs/:runId/interrupt`; on `ping` → reply `pong`.
 *
 *   6. RESILIENCE. Reconnect to the relay with exponential backoff + jitter; an
 *      inbound-traffic watchdog terminates a silent socket; per-project runner
 *      sockets reconnect independently. Everything logs clearly.
 *
 * Dependencies: Node built-ins (global `fetch`, `node:*`) + `ws`. Nothing else.
 *
 * The runner-gateway frame shapes are declared LOCALLY here (mirroring
 * `control-relay/src/protocol.ts`) so the bridge stays a self-contained part of
 * the agent-runner package with no cross-package build dependency. The shared
 * shapes it does reuse (`CommandInput`, `ProjectSummary`, …) come from the
 * runner's own frozen `./protocol.js`.
 */

import { readFileSync, writeFileSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hostname } from "node:os";

import { WebSocket, type RawData } from "ws";
import { z } from "zod";

import {
  CommandInputSchema,
  PermissionBehaviorSchema,
  CommandAcceptedSchema,
  ProjectListResponseSchema,
  ProjectSummarySchema,
  CreateOrRegisterProjectInputSchema,
  type CommandInput,
  type CommandAccepted,
  type CreateOrRegisterProjectInput,
  type ProjectSummary,
} from "./protocol.js";

/* -------------------------------------------------------------------------- */
/*  Runner-gateway frames (mirror control-relay/src/protocol.ts)              */
/* -------------------------------------------------------------------------- */

/* ---- Relay -> Runner: validated with zod (an untrusted-ish wire source) -- */

const EnrolledFrameSchema = z.object({
  type: z.literal("enrolled"),
  runnerToken: z.string().min(1),
  runnerId: z.string().min(1),
});

const ReadyFrameSchema = z.object({
  type: z.literal("ready"),
  runnerId: z.string().min(1),
});

const GatewayErrorFrameSchema = z.object({
  type: z.literal("error"),
  message: z.string(),
  code: z.string().optional(),
});

const CommandFrameToRunnerSchema = z.object({
  type: z.literal("command"),
  commandId: z.string().min(1),
  projectId: z.string().min(1),
  input: CommandInputSchema,
  /**
   * Server-injected project secrets (`{ NAME: value }`), decrypted by the relay
   * just before it wrote this frame. NEVER client-supplied. Absent when the
   * project has no secrets. Passed THROUGH verbatim into the runner's POST body;
   * the values are never logged here.
   */
  secrets: z.record(z.string()).optional(),
});

const PermissionDecisionFrameToRunnerSchema = z.object({
  type: z.literal("permission.decision"),
  projectId: z.string().min(1),
  runId: z.string().min(1),
  requestId: z.string().min(1),
  behavior: PermissionBehaviorSchema,
  updatedInput: z.record(z.unknown()).optional(),
  message: z.string().optional(),
});

const InterruptFrameToRunnerSchema = z.object({
  type: z.literal("interrupt"),
  projectId: z.string().min(1),
  runId: z.string().min(1),
});

const ProjectCreateFrameToRunnerSchema = z.object({
  type: z.literal("project.create"),
  createId: z.string().min(1),
  /**
   * The `POST /projects` body — register an existing dir OR scaffold a new one
   * via the Setup Engine. Validated here and passed THROUGH verbatim to the
   * runner's own `POST /projects`, which re-validates it.
   */
  input: CreateOrRegisterProjectInputSchema,
});

const AppControlFrameToRunnerSchema = z.object({
  type: z.literal("app.control"),
  requestId: z.string().min(1),
  projectId: z.string().min(1),
  action: z.enum(["start", "stop", "status"]),
  command: z.string().optional(),
});

const PingFrameSchema = z.object({ type: z.literal("ping") });

/** Everything the relay may push DOWN the gateway socket. */
const RelayToRunnerFrameSchema = z.discriminatedUnion("type", [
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

/* ---- Runner -> Relay: constructed by us, so a plain typed union suffices -- */

/** Everything the bridge may send UP the gateway socket. */
export type RunnerToRelayFrame =
  | { type: "enroll"; enrollmentToken: string; name: string; runnerId?: string }
  | { type: "hello"; runnerToken: string }
  | { type: "projects"; projects: ProjectSummary[] }
  | { type: "event"; event: unknown }
  | {
      type: "command.accepted";
      commandId: string;
      runId?: string;
      sessionId?: string;
      error?: string;
    }
  | {
      type: "project.created";
      createId: string;
      project?: ProjectSummary;
      error?: string;
    }
  | { type: "app.result"; requestId: string; status?: unknown; error?: string }
  | { type: "pong" };

/* -------------------------------------------------------------------------- */
/*  Configuration                                                             */
/* -------------------------------------------------------------------------- */

/** Package root = one level up from this file's directory (src/ -> package). */
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Baked-in defaults (used when the matching env var / flag is unset). */
export const DEFAULTS = {
  /** ws base of the relay's runner gateway. */
  relayUrl: "ws://127.0.0.1:4700",
  /** http base of the local Agent Runner's control API. */
  runnerApi: "http://127.0.0.1:4600",
  /** Where the durable runner token is persisted between runs. */
  stateFile: resolve(PACKAGE_ROOT, ".runner-data", "relay-bridge.json"),
  /** How often to re-announce the project list to the relay. */
  refreshIntervalMs: 30_000,
} as const;

/** How long we wait for a runner REST call before aborting it. */
const HTTP_TIMEOUT_MS = 15_000;
/**
 * Longer abort for `POST /projects` — the runner scaffolds via the Setup Engine
 * (filesystem + `git init`) or adopts a dir. Kept under the relay's 60s create
 * window so a genuinely slow scaffold surfaces as a deterministic create_rejected.
 */
const CREATE_HTTP_TIMEOUT_MS = 45_000;
/** No inbound relay traffic (not even a `ping`) for this long ⇒ socket is dead. */
const WATCHDOG_MS = 90_000;
/** Best-effort wait for a project's `/ws` subscription before POSTing a command. */
const SUBSCRIBE_READY_TIMEOUT_MS = 2_000;
/** Cap on runs whose forward-progress we track (LRU-evicted). Bounds memory. */
const MAX_TRACKED_RUNS = 200;

/** Fully-resolved, typed bridge configuration. */
export interface BridgeConfig {
  /** ws base of the relay (no trailing slash); we append `/runner`. */
  relayUrl: string;
  /** http base of the local runner (no trailing slash). */
  runnerApi: string;
  /** One-time enrollment token — only needed for the FIRST connect. */
  enrollmentToken?: string;
  /** Human-readable runner name announced at enroll time. */
  name: string;
  /** Absolute path to the JSON file the durable runner token is persisted to. */
  stateFile: string;
  /** Interval between project-list re-announcements (ms). */
  refreshIntervalMs: number;
  /** Verbose logging. */
  debug: boolean;
}

/** Read a non-empty string env var, else `undefined`. */
function envStr(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Parse `--flag`, `--key value`, and `--key=value` into a lookup map. */
function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const body = arg.slice(2);
    const eq = body.indexOf("=");
    if (eq >= 0) {
      out[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[body] = next;
      i++;
    } else {
      out[body] = true;
    }
  }
  return out;
}

/** Drop trailing slashes so URL joins never double up. */
function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Parse a positive-integer string, else the fallback. */
function toPositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * Load configuration from an environment + argv. Precedence: argv flag > env var
 * > baked-in default.
 *
 * Recognised sources:
 *   RELAY_URL                / --relay-url          (default ws://127.0.0.1:4700)
 *   RUNNER_API               / --runner-api         (default http://127.0.0.1:4600)
 *   RUNNER_ENROLLMENT_TOKEN  / --enrollment-token   (first connect only)
 *   RUNNER_NAME              / --name               (default os.hostname())
 *   BRIDGE_STATE_FILE        / --state-file         (default <package>/.runner-data/relay-bridge.json)
 *   BRIDGE_REFRESH_MS        / --refresh-ms         (default 30000)
 *   BRIDGE_DEBUG | DEBUG     / --debug              (verbose logging)
 */
export function loadBridgeConfig(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2),
): BridgeConfig {
  const args = parseArgs(argv);
  const flag = (key: string): string | undefined =>
    typeof args[key] === "string" ? (args[key] as string) : undefined;
  const pick = (argKey: string, envKey: string): string | undefined =>
    flag(argKey) ?? envStr(env, envKey);

  const config: BridgeConfig = {
    relayUrl: stripTrailingSlash(pick("relay-url", "RELAY_URL") ?? DEFAULTS.relayUrl),
    runnerApi: stripTrailingSlash(
      pick("runner-api", "RUNNER_API") ?? DEFAULTS.runnerApi,
    ),
    name: pick("name", "RUNNER_NAME") ?? hostname() ?? "agent-runner",
    stateFile: resolve(pick("state-file", "BRIDGE_STATE_FILE") ?? DEFAULTS.stateFile),
    refreshIntervalMs: toPositiveInt(
      pick("refresh-ms", "BRIDGE_REFRESH_MS"),
      DEFAULTS.refreshIntervalMs,
    ),
    debug:
      args["debug"] === true ||
      envStr(env, "BRIDGE_DEBUG") !== undefined ||
      envStr(env, "DEBUG") !== undefined,
  };
  const enrollmentToken = pick("enrollment-token", "RUNNER_ENROLLMENT_TOKEN");
  if (enrollmentToken !== undefined) config.enrollmentToken = enrollmentToken;
  return config;
}

/* -------------------------------------------------------------------------- */
/*  Persisted state (the durable runner token)                                */
/* -------------------------------------------------------------------------- */

interface BridgeState {
  runnerToken?: string;
  runnerId?: string;
}

/** Read the persisted token file; a missing file is normal (first run). */
function loadState(file: string, log: Logger): BridgeState {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (parsed !== null && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      const state: BridgeState = {};
      if (typeof obj.runnerToken === "string") state.runnerToken = obj.runnerToken;
      if (typeof obj.runnerId === "string") state.runnerId = obj.runnerId;
      return state;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn(`could not read state file ${file}: ${errMsg(err)}`);
    }
  }
  return {};
}

/** Persist the token file, creating its parent directory if needed. */
function saveState(file: string, state: BridgeState, log: Logger): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    log.debug(`persisted runner token to ${file}`);
  } catch (err) {
    log.error(`could not write state file ${file}: ${errMsg(err)}`);
  }
}

/* -------------------------------------------------------------------------- */
/*  Small helpers                                                             */
/* -------------------------------------------------------------------------- */

/** Extract a human-readable message from an unknown thrown value. */
function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Convert an http(s) base URL to its ws(s) equivalent. */
function httpToWs(base: string): string {
  return base.replace(/^http/i, "ws");
}

/**
 * Tracks which `(runId, seq)` events have been DELIVERED to the relay, so a
 * gateway reconnect can backfill exactly the events dropped during an outage —
 * without double-sending or skipping any (closing the permanent seq gap).
 *
 * Per run: `contiguous` = the highest seq such that every event `0..contiguous`
 * has been delivered; `ahead` holds delivered seqs sitting above a gap (present
 * only transiently while a backfill interleaves with the live tail). The map is
 * insertion-ordered and LRU-capped to bound memory on a long-lived bridge.
 *
 * Exported for unit testing — the merge logic is subtle and correctness-critical.
 */
export class ForwardLedger {
  private readonly runs = new Map<string, { contiguous: number; ahead: Set<number> }>();

  constructor(private readonly maxRuns: number = MAX_TRACKED_RUNS) {}

  /** Has `(runId, seq)` already been delivered? */
  delivered(runId: string, seq: number): boolean {
    const st = this.runs.get(runId);
    return st !== undefined && (seq <= st.contiguous || st.ahead.has(seq));
  }

  /** Record a SUCCESSFUL delivery of `(runId, seq)` (idempotent). */
  record(runId: string, seq: number): void {
    let st = this.runs.get(runId);
    if (st === undefined) {
      if (this.runs.size >= this.maxRuns) {
        const oldest = this.runs.keys().next().value; // LRU: drop the oldest run
        if (oldest !== undefined) this.runs.delete(oldest);
      }
      st = { contiguous: -1, ahead: new Set<number>() };
      this.runs.set(runId, st);
    }
    if (seq <= st.contiguous || st.ahead.has(seq)) return; // already recorded
    if (seq === st.contiguous + 1) {
      st.contiguous = seq;
      // Absorb any now-contiguous seqs that had been delivered ahead of this one.
      while (st.ahead.delete(st.contiguous + 1)) st.contiguous++;
    } else {
      st.ahead.add(seq);
    }
  }

  /** Highest fully-contiguous delivered seq for a run (the backfill `since`); -1 if none. */
  contiguous(runId: string): number {
    return this.runs.get(runId)?.contiguous ?? -1;
  }

  /** The runIds currently tracked (snapshot). */
  runIds(): string[] {
    return [...this.runs.keys()];
  }
}

/** The strict envelope fields we need off a runner event (else forward blindly). */
function eventEnvelope(
  event: unknown,
): { runId: string; projectId: string; seq: number } | undefined {
  if (event === null || typeof event !== "object") return undefined;
  const e = event as Record<string, unknown>;
  if (
    typeof e.runId === "string" &&
    typeof e.projectId === "string" &&
    typeof e.seq === "number" &&
    Number.isFinite(e.seq)
  ) {
    return { runId: e.runId, projectId: e.projectId, seq: e.seq };
  }
  return undefined;
}

/** Exponential backoff with full jitter, clamped to `[base, max]`. */
class Backoff {
  private attempt = 0;
  constructor(
    private readonly base: number,
    private readonly max: number,
  ) {}

  /** Next delay in ms (and advance). */
  next(): number {
    const raw = Math.min(this.max, this.base * 2 ** this.attempt);
    this.attempt++;
    return Math.round(raw * (0.5 + Math.random() * 0.5));
  }

  reset(): void {
    this.attempt = 0;
  }
}

/* -------------------------------------------------------------------------- */
/*  Logger                                                                    */
/* -------------------------------------------------------------------------- */

type LogLevel = "debug" | "info" | "warn" | "error";

/** A tiny leveled logger with an ISO timestamp + `[relay-bridge]` prefix. */
export class Logger {
  constructor(private readonly debugEnabled: boolean) {}

  private emit(level: LogLevel, msg: string, ...rest: unknown[]): void {
    const line = `${new Date().toISOString()} [relay-bridge] ${level.toUpperCase().padEnd(5)} ${msg}`;
    if (level === "error") console.error(line, ...rest);
    else if (level === "warn") console.warn(line, ...rest);
    else console.log(line, ...rest);
  }

  debug(msg: string, ...rest: unknown[]): void {
    if (this.debugEnabled) this.emit("debug", msg, ...rest);
  }
  info(msg: string, ...rest: unknown[]): void {
    this.emit("info", msg, ...rest);
  }
  warn(msg: string, ...rest: unknown[]): void {
    this.emit("warn", msg, ...rest);
  }
  error(msg: string, ...rest: unknown[]): void {
    this.emit("error", msg, ...rest);
  }
}

/* -------------------------------------------------------------------------- */
/*  Runner REST client (over global fetch)                                    */
/* -------------------------------------------------------------------------- */

/** Thrown when a runner REST call fails (non-2xx or transport/parse error). */
class RunnerApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunnerApiError";
  }
}

/**
 * Perform a JSON REST call against the local runner, with a hard timeout. On a
 * non-2xx response the runner's `{ error, code? }` body is surfaced in the thrown
 * message. An empty body resolves to `{}`.
 */
async function fetchJson(
  url: string,
  opts: { method: string; body?: string },
  timeoutMs: number,
): Promise<unknown> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (opts.body !== undefined) headers["content-type"] = "application/json";

  let res: Response;
  try {
    res = await fetch(url, {
      method: opts.method,
      headers,
      body: opts.body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new RunnerApiError(`${opts.method} ${url} — ${errMsg(err)}`);
  }

  const text = await res.text();
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const body = JSON.parse(text) as { error?: unknown; code?: unknown };
      if (typeof body.error === "string") {
        detail =
          typeof body.code === "string"
            ? `${body.error} (${body.code})`
            : body.error;
      }
    } catch {
      /* non-JSON error body — keep the HTTP status detail */
    }
    throw new RunnerApiError(`${opts.method} ${url} → ${detail}`);
  }

  if (text.length === 0) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new RunnerApiError(`${opts.method} ${url} — response was not valid JSON`);
  }
}

/* -------------------------------------------------------------------------- */
/*  ProjectSubscription — one runner `/ws` socket per project                 */
/* -------------------------------------------------------------------------- */

/**
 * Holds a single WebSocket to the runner's `/ws` for one project: subscribes,
 * forwards every inbound `RunnerEvent` to `onEvent`, and reconnects with backoff
 * if the local socket drops. Lives only while the bridge is authenticated to the
 * relay; {@link close} tears it down for good.
 */
class ProjectSubscription {
  private ws: WebSocket | undefined;
  private closed = false;
  private subscribed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly backoff = new Backoff(500, 15_000);
  /** Resolvers waiting on {@link waitReady}. */
  private waiters: Array<() => void> = [];

  constructor(
    private readonly projectId: string,
    private readonly wsUrl: string,
    private readonly onEvent: (event: unknown) => void,
    private readonly log: Logger,
  ) {
    this.connect();
  }

  private connect(): void {
    if (this.closed) return;
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;

    ws.on("open", () => {
      try {
        ws.send(JSON.stringify({ type: "subscribe", projectId: this.projectId }));
      } catch (err) {
        this.log.warn(`[${this.projectId}] subscribe send failed: ${errMsg(err)}`);
        return;
      }
      this.subscribed = true;
      this.backoff.reset();
      this.log.debug(`[${this.projectId}] subscribed to runner /ws`);
      const waiters = this.waiters;
      this.waiters = [];
      for (const w of waiters) w();
    });

    ws.on("message", (data: RawData) => {
      let json: unknown;
      try {
        json = JSON.parse(data.toString());
      } catch {
        return; // ignore non-JSON frames
      }
      if (json !== null && typeof json === "object") this.onEvent(json);
    });

    ws.on("close", () => {
      this.subscribed = false;
      this.ws = undefined;
      if (!this.closed) this.scheduleReconnect();
    });

    // Socket-level errors are followed by `close`, which handles reconnect.
    ws.on("error", (err) =>
      this.log.debug(`[${this.projectId}] runner /ws error: ${err.message}`),
    );
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer !== undefined) return;
    const delay = this.backoff.next();
    this.log.debug(
      `[${this.projectId}] runner /ws down; reconnecting in ${delay}ms`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  /**
   * Resolve once this project's `/ws` subscription is live, or after `timeoutMs`
   * (whichever comes first). Lets the command handler avoid racing the first
   * events of a run it is about to start.
   */
  waitReady(timeoutMs: number): Promise<void> {
    if (this.subscribed || this.closed) return Promise.resolve();
    return new Promise<void>((resolvePromise) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout>;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters = this.waiters.filter((w) => w !== finish);
        resolvePromise();
      };
      timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      this.waiters.push(finish);
    });
  }

  /** Permanently stop this subscription. */
  close(): void {
    this.closed = true;
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
    const ws = this.ws;
    this.ws = undefined;
    if (ws !== undefined) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  RelayBridge                                                               */
/* -------------------------------------------------------------------------- */

/**
 * The bridge process. Construct with a {@link BridgeConfig}, then {@link start}.
 *
 * ```ts
 * const bridge = new RelayBridge(loadBridgeConfig());
 * await bridge.start();
 * // ... later:
 * await bridge.stop();
 * ```
 */
export class RelayBridge {
  private readonly config: BridgeConfig;
  private readonly log: Logger;
  private readonly backoff = new Backoff(1_000, 30_000);

  private state: BridgeState = {};
  private gateway: WebSocket | undefined;
  private authed = false;
  private stopped = false;
  /** Which auth frame we sent on the current connect (`enroll` vs `hello`). */
  private authMode: "enroll" | "hello" | undefined;

  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private refreshTimer: ReturnType<typeof setInterval> | undefined;
  private watchdogTimer: ReturnType<typeof setTimeout> | undefined;

  /** Live per-project runner `/ws` subscriptions. */
  private readonly subs = new Map<string, ProjectSubscription>();
  /**
   * Per-run delivery ledger. Survives gateway reconnects so
   * {@link backfillTrackedRuns} can refetch + re-forward the events dropped during
   * an outage, exactly once each.
   */
  private readonly ledger = new ForwardLedger();

  constructor(config: BridgeConfig) {
    this.config = config;
    this.log = new Logger(config.debug);
  }

  /* ---- lifecycle -------------------------------------------------------- */

  /** Load persisted state, sanity-check auth material, and dial the relay. */
  async start(): Promise<void> {
    this.stopped = false;
    this.state = loadState(this.config.stateFile, this.log);

    if (this.state.runnerToken === undefined && this.config.enrollmentToken === undefined) {
      throw new Error(
        "no saved runner token and RUNNER_ENROLLMENT_TOKEN is not set — nothing to " +
          "authenticate with. Mint an enrollment token on the relay and pass it via " +
          "RUNNER_ENROLLMENT_TOKEN (or --enrollment-token).",
      );
    }

    this.log.info(
      `starting: relay=${this.config.relayUrl} runnerApi=${this.config.runnerApi} name="${this.config.name}"`,
    );
    this.log.info(
      this.state.runnerToken !== undefined
        ? `found saved runner token (runnerId=${this.state.runnerId ?? "?"}) — will reconnect via 'hello'`
        : "no saved token — will 'enroll' with the enrollment token",
    );

    await this.checkRunnerHealth();
    this.connectGateway();
  }

  /** Tear everything down and stop reconnecting. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.log.info("shutting down");
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.stopRefresh();
    this.stopWatchdog();
    this.teardownSubscriptions();

    const ws = this.gateway;
    this.gateway = undefined;
    if (ws !== undefined) {
      try {
        ws.close(1000, "shutting down");
      } catch {
        /* ignore */
      }
    }
    return Promise.resolve();
  }

  /* ---- relay gateway socket --------------------------------------------- */

  private connectGateway(): void {
    if (this.stopped) return;
    if (
      this.gateway !== undefined &&
      (this.gateway.readyState === WebSocket.OPEN ||
        this.gateway.readyState === WebSocket.CONNECTING)
    ) {
      return; // already connecting/connected
    }

    const url = `${this.config.relayUrl}/runner`;
    this.log.info(`connecting to relay gateway ${url}`);
    this.authed = false;
    this.authMode = undefined;

    const ws = new WebSocket(url);
    this.gateway = ws;

    ws.on("open", () => this.onGatewayOpen());
    ws.on("message", (data: RawData) => this.onGatewayMessage(data));
    ws.on("close", (code: number, reason: Buffer) =>
      this.onGatewayClose(code, reason.toString()),
    );
    ws.on("error", (err) => this.log.warn(`gateway socket error: ${err.message}`));
  }

  private onGatewayOpen(): void {
    this.resetWatchdog();
    if (this.state.runnerToken !== undefined) {
      this.authMode = "hello";
      this.log.info("gateway open — authenticating via 'hello'");
      this.sendGateway({ type: "hello", runnerToken: this.state.runnerToken });
    } else if (this.config.enrollmentToken !== undefined) {
      this.authMode = "enroll";
      this.log.info("gateway open — enrolling");
      const frame: RunnerToRelayFrame = {
        type: "enroll",
        enrollmentToken: this.config.enrollmentToken,
        name: this.config.name,
      };
      if (this.state.runnerId !== undefined) frame.runnerId = this.state.runnerId;
      this.sendGateway(frame);
    } else {
      // Unreachable: start() guarantees one of the two is present.
      this.log.error("no auth material available — closing");
      this.gateway?.close();
    }
  }

  private onGatewayMessage(data: RawData): void {
    this.resetWatchdog();

    let json: unknown;
    try {
      json = JSON.parse(data.toString());
    } catch {
      this.log.warn("relay sent a non-JSON frame — ignoring");
      return;
    }

    const parsed = RelayToRunnerFrameSchema.safeParse(json);
    if (!parsed.success) {
      this.log.warn(
        `ignoring unrecognized relay frame: ${JSON.stringify(json).slice(0, 160)}`,
      );
      return;
    }

    const frame = parsed.data;
    switch (frame.type) {
      case "enrolled":
        this.onEnrolled(frame.runnerToken, frame.runnerId);
        break;
      case "ready":
        this.onReady(frame.runnerId);
        break;
      case "error":
        this.onGatewayError(frame.message, frame.code);
        break;
      case "command":
        void this.onCommand(frame);
        break;
      case "permission.decision":
        void this.onPermissionDecision(frame);
        break;
      case "interrupt":
        void this.onInterrupt(frame);
        break;
      case "project.create":
        void this.onProjectCreate(frame);
        break;
      case "app.control":
        void this.onAppControl(frame);
        break;
      case "ping":
        this.sendGateway({ type: "pong" });
        break;
    }
  }

  private onGatewayClose(code: number, reason: string): void {
    this.log.warn(`gateway closed (code ${code}${reason ? `, ${reason}` : ""})`);
    this.authed = false;
    this.gateway = undefined;
    this.stopWatchdog();
    this.stopRefresh();
    this.teardownSubscriptions();
    if (!this.stopped) this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== undefined) return;
    const delay = this.backoff.next();
    this.log.info(`reconnecting to relay in ${(delay / 1000).toFixed(1)}s`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connectGateway();
    }, delay);
    // NOTE: this timer is intentionally NOT unref'd. After a gateway drop every
    // other handle is torn down (subs, watchdog, refresh), so an unref'd reconnect
    // timer would let the bridge PROCESS EXIT during a relay outage instead of
    // reconnecting — killing the backfill. The bridge's job is to stay up and
    // reconnect; clean shutdown still works because stop() clears this timer.
  }

  /* ---- auth outcomes ---------------------------------------------------- */

  private onEnrolled(runnerToken: string, runnerId: string): void {
    this.state.runnerToken = runnerToken;
    this.state.runnerId = runnerId;
    saveState(this.config.stateFile, this.state, this.log);
    this.log.info(`enrolled as runnerId=${runnerId}; durable token persisted`);
    this.backoff.reset();
    this.afterAuth();
  }

  private onReady(runnerId: string): void {
    this.state.runnerId = runnerId;
    this.log.info(`authenticated (ready) as runnerId=${runnerId}`);
    this.backoff.reset();
    this.afterAuth();
  }

  private onGatewayError(message: string, code?: string): void {
    this.log.error(
      `relay rejected the connection: ${message}${code ? ` [${code}]` : ""}`,
    );
    // If our saved token was rejected but we still hold an enrollment token,
    // discard the stale token so the next attempt re-enrolls.
    if (this.authMode === "hello" && this.config.enrollmentToken !== undefined) {
      this.log.warn(
        "discarding the saved runner token; will re-enroll on the next attempt",
      );
      delete this.state.runnerToken;
      saveState(this.config.stateFile, this.state, this.log);
    }
    // The relay closes the socket after an error; onGatewayClose reconnects.
  }

  private afterAuth(): void {
    this.authed = true;
    this.startRefresh();
    // Re-forward any events dropped while the relay was unreachable (no-op on the
    // first connect, when nothing has been tracked yet).
    void this.backfillTrackedRuns();
  }

  /**
   * After a reconnect, refetch each tracked run's events from the runner
   * (`GET /runs/:id/events?since=contiguous`) and re-forward the gap. Seq-guarded
   * by {@link trackAndForward}, so it never double-sends or races the live tail.
   */
  private async backfillTrackedRuns(): Promise<void> {
    const runIds = this.ledger.runIds();
    if (runIds.length === 0) return;
    for (const runId of runIds) {
      if (!this.authed) return; // gateway dropped again mid-backfill
      let events: unknown[];
      try {
        events = await this.getRunEvents(runId, this.ledger.contiguous(runId));
      } catch (err) {
        // 404 (run gone / never persisted) or transport error — nothing to fill.
        this.log.debug(`backfill for run ${runId} skipped: ${errMsg(err)}`);
        continue;
      }
      if (events.length > 0) {
        this.log.info(
          `backfilling ${events.length} event(s) for run ${runId} after reconnect`,
        );
        for (const evt of events) this.trackAndForward(evt);
      }
    }
  }

  /* ---- project announce + subscriptions --------------------------------- */

  private startRefresh(): void {
    this.stopRefresh();
    void this.refreshProjects();
    this.refreshTimer = setInterval(() => {
      void this.refreshProjects();
    }, this.config.refreshIntervalMs);
    this.refreshTimer.unref?.();
  }

  private stopRefresh(): void {
    if (this.refreshTimer !== undefined) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = undefined;
    }
  }

  /**
   * Fetch the runner's current projects, announce them to the relay, and
   * reconcile the set of live `/ws` subscriptions (subscribe to new projects,
   * drop ones that vanished).
   */
  private async refreshProjects(): Promise<void> {
    if (!this.authed) return;
    let projects: ProjectSummary[];
    try {
      projects = await this.getProjects();
    } catch (err) {
      this.log.warn(`could not fetch projects from the runner: ${errMsg(err)}`);
      return;
    }

    this.sendGateway({ type: "projects", projects });
    this.log.debug(`announced ${projects.length} project(s) to the relay`);

    const wanted = new Set(projects.map((p) => p.id));
    for (const project of projects) this.ensureProjectSubscription(project.id);
    for (const id of [...this.subs.keys()]) {
      if (!wanted.has(id)) {
        this.subs.get(id)?.close();
        this.subs.delete(id);
        this.log.debug(`[${id}] project gone — dropped subscription`);
      }
    }
  }

  /** Ensure a live `/ws` subscription exists for a project (idempotent). */
  private ensureProjectSubscription(projectId: string): ProjectSubscription {
    let sub = this.subs.get(projectId);
    if (sub !== undefined) return sub;
    const wsUrl = `${httpToWs(this.config.runnerApi)}/ws`;
    sub = new ProjectSubscription(
      projectId,
      wsUrl,
      (event) => this.trackAndForward(event),
      this.log,
    );
    this.subs.set(projectId, sub);
    this.log.debug(`[${projectId}] opened runner /ws subscription`);
    return sub;
  }

  private teardownSubscriptions(): void {
    for (const sub of this.subs.values()) sub.close();
    this.subs.clear();
  }

  /**
   * Forward one runner event up the gateway, tracking per-run seq progress so a
   * later reconnect can backfill anything dropped here. Each (runId, seq) is
   * forwarded AT MOST ONCE — and `contiguous` only advances on a SUCCESSFUL send,
   * so an event dropped while the gateway is down stays in the gap for backfill.
   */
  private trackAndForward(event: unknown): void {
    const env = eventEnvelope(event);
    if (env === undefined) {
      // Non-conforming payload — can't track it; forward best-effort.
      this.sendGateway({ type: "event", event });
      return;
    }
    if (this.ledger.delivered(env.runId, env.seq)) return; // already forwarded
    // Record ONLY on a successful send — a drop (gateway down) leaves the seq in
    // the gap so backfillTrackedRuns re-forwards it on the next reconnect.
    if (this.sendGateway({ type: "event", event })) {
      this.ledger.record(env.runId, env.seq);
    }
  }

  /** `GET /runs/:runId/events?since=seq` on the runner → the events array. */
  private async getRunEvents(
    runId: string,
    sinceSeq: number,
  ): Promise<unknown[]> {
    const json = await fetchJson(
      `${this.config.runnerApi}/runs/${encodeURIComponent(runId)}/events?since=${sinceSeq}`,
      { method: "GET" },
      HTTP_TIMEOUT_MS,
    );
    const obj = (json ?? {}) as Record<string, unknown>;
    return Array.isArray(obj.events) ? obj.events : [];
  }

  /* ---- relay -> runner actions ------------------------------------------ */

  private async onCommand(
    frame: z.infer<typeof CommandFrameToRunnerSchema>,
  ): Promise<void> {
    this.log.info(
      `command ${frame.commandId} for project ${frame.projectId}: "${frame.input.text.slice(0, 80)}"`,
    );

    if (frame.secrets !== undefined) {
      // Log the COUNT only — never the names or values.
      this.log.debug(
        `command ${frame.commandId} carries ${Object.keys(frame.secrets).length} injected secret(s)`,
      );
    }

    // Make sure we are tailing this project's events BEFORE the run starts.
    const sub = this.ensureProjectSubscription(frame.projectId);
    await sub.waitReady(SUBSCRIBE_READY_TIMEOUT_MS);

    try {
      const accepted = await this.postMessage(
        frame.projectId,
        frame.input,
        frame.secrets,
      );
      const reply: RunnerToRelayFrame = {
        type: "command.accepted",
        commandId: frame.commandId,
        runId: accepted.runId,
      };
      if (accepted.sessionId !== undefined) reply.sessionId = accepted.sessionId;
      this.sendGateway(reply);
      this.log.info(`command ${frame.commandId} accepted → run ${accepted.runId}`);
    } catch (err) {
      this.log.warn(`command ${frame.commandId} failed: ${errMsg(err)}`);
      this.sendGateway({
        type: "command.accepted",
        commandId: frame.commandId,
        error: errMsg(err),
      });
    }
  }

  /**
   * Create (or register) a project on the local runner via its `POST /projects`
   * (the Setup Engine for a fresh scaffold; adoption for an existing dir), then
   * reply `project.created` with the new {@link ProjectSummary} — or an `error`
   * so the relay can fail the client's create. Also eagerly opens a `/ws`
   * subscription so the new project's events start flowing immediately.
   */
  private async onProjectCreate(
    frame: z.infer<typeof ProjectCreateFrameToRunnerSchema>,
  ): Promise<void> {
    const label = "path" in frame.input ? "register" : "scaffold";
    this.log.info(
      `project.create ${frame.createId}: ${label} "${frame.input.name}"`,
    );
    try {
      const project = await this.postCreateProject(frame.input);
      // The scaffold can take seconds; if we were torn down meanwhile, do NOT
      // resurrect a subscription. teardownSubscriptions() has already run and is
      // one-shot, so a sub opened here would self-reconnect forever, unreclaimed.
      // (onCommand is immune because it subscribes BEFORE its await.)
      if (this.stopped) return;
      // Start tailing the new project's events (and refresh the announced list).
      this.ensureProjectSubscription(project.id);
      void this.refreshProjects();
      this.sendGateway({ type: "project.created", createId: frame.createId, project });
      this.log.info(
        `project.create ${frame.createId} → project ${project.id} ("${project.name}")`,
      );
    } catch (err) {
      this.log.warn(`project.create ${frame.createId} failed: ${errMsg(err)}`);
      this.sendGateway({
        type: "project.created",
        createId: frame.createId,
        error: errMsg(err),
      });
    }
  }

  /**
   * Start / stop / report a project's dev server via the local runner REST
   * (`GET /projects/:id/app` or `POST /projects/:id/app/:action`), then reply
   * `app.result` with the runner's {@link import("./app-server.js").AppServerStatus}
   * (passed through verbatim), or an `error` so the relay can fail the client.
   */
  private async onAppControl(
    frame: z.infer<typeof AppControlFrameToRunnerSchema>,
  ): Promise<void> {
    const base = `${this.config.runnerApi}/projects/${encodeURIComponent(frame.projectId)}/app`;
    try {
      const status =
        frame.action === "status"
          ? await fetchJson(base, { method: "GET" }, HTTP_TIMEOUT_MS)
          : await fetchJson(
              `${base}/${frame.action}`,
              {
                method: "POST",
                body: JSON.stringify(
                  frame.command !== undefined ? { command: frame.command } : {},
                ),
              },
              // start can take a few seconds (it sniffs the port) — allow longer.
              Math.max(HTTP_TIMEOUT_MS, 20_000),
            );
      this.sendGateway({ type: "app.result", requestId: frame.requestId, status });
      this.log.info(`app.${frame.action} ${frame.projectId} → ok`);
    } catch (err) {
      this.log.warn(`app.${frame.action} ${frame.projectId} failed: ${errMsg(err)}`);
      this.sendGateway({
        type: "app.result",
        requestId: frame.requestId,
        error: errMsg(err),
      });
    }
  }

  private async onPermissionDecision(
    frame: z.infer<typeof PermissionDecisionFrameToRunnerSchema>,
  ): Promise<void> {
    const body: Record<string, unknown> = {
      requestId: frame.requestId,
      behavior: frame.behavior,
    };
    if (frame.updatedInput !== undefined) body.updatedInput = frame.updatedInput;
    if (frame.message !== undefined) body.message = frame.message;

    try {
      await this.postPermission(frame.runId, frame.requestId, body);
      this.log.info(
        `permission ${frame.requestId} on run ${frame.runId} → ${frame.behavior}`,
      );
    } catch (err) {
      this.log.warn(
        `permission decision ${frame.requestId} failed: ${errMsg(err)}`,
      );
    }
  }

  private async onInterrupt(
    frame: z.infer<typeof InterruptFrameToRunnerSchema>,
  ): Promise<void> {
    try {
      await this.postInterrupt(frame.runId);
      this.log.info(`interrupted run ${frame.runId}`);
    } catch (err) {
      this.log.warn(`interrupt for run ${frame.runId} failed: ${errMsg(err)}`);
    }
  }

  /* ---- runner REST calls ------------------------------------------------ */

  private async checkRunnerHealth(): Promise<void> {
    try {
      const json = await fetchJson(
        `${this.config.runnerApi}/health`,
        { method: "GET" },
        5_000,
      );
      const obj = (json ?? {}) as Record<string, unknown>;
      const name = typeof obj.name === "string" ? obj.name : "?";
      const version = typeof obj.version === "string" ? obj.version : "?";
      this.log.info(`runner API reachable: ${name} v${version}`);
    } catch (err) {
      this.log.warn(
        `runner API not reachable yet at ${this.config.runnerApi} (${errMsg(err)}); will keep trying`,
      );
    }
  }

  private async getProjects(): Promise<ProjectSummary[]> {
    const json = await fetchJson(
      `${this.config.runnerApi}/projects`,
      { method: "GET" },
      HTTP_TIMEOUT_MS,
    );
    const parsed = ProjectListResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw new RunnerApiError("runner returned an invalid /projects response");
    }
    return parsed.data.projects;
  }

  private async postMessage(
    projectId: string,
    input: CommandInput,
    secrets?: Record<string, string>,
  ): Promise<CommandAccepted> {
    // Attach server-injected secrets to the POST body (never logged). The runner's
    // CommandInput carries an optional `secrets` field for exactly this purpose.
    const body: CommandInput =
      secrets !== undefined && Object.keys(secrets).length > 0
        ? { ...input, secrets }
        : input;
    const json = await fetchJson(
      `${this.config.runnerApi}/projects/${encodeURIComponent(projectId)}/messages`,
      { method: "POST", body: JSON.stringify(body) },
      HTTP_TIMEOUT_MS,
    );
    const parsed = CommandAcceptedSchema.safeParse(json);
    if (!parsed.success) {
      throw new RunnerApiError("runner returned an invalid command response");
    }
    return parsed.data;
  }

  /**
   * `POST /projects` on the runner — scaffold (Setup Engine) or register — and
   * return the created {@link ProjectSummary}. The runner re-validates the body
   * and, for a scaffold, `git init`s the workspace before replying.
   */
  private async postCreateProject(
    input: CreateOrRegisterProjectInput,
  ): Promise<ProjectSummary> {
    const json = await fetchJson(
      `${this.config.runnerApi}/projects`,
      { method: "POST", body: JSON.stringify(input) },
      // Scaffolding does real filesystem work + `git init`; allow generous headroom
      // for a slow (e.g. AV-scanned) scaffold, but stay comfortably UNDER the relay's
      // 60s create window so the client sees a deterministic create_rejected instead
      // of a relay-side create_timeout.
      CREATE_HTTP_TIMEOUT_MS,
    );
    const parsed = ProjectSummarySchema.safeParse(json);
    if (!parsed.success) {
      throw new RunnerApiError("runner returned an invalid create-project response");
    }
    return parsed.data;
  }

  private async postPermission(
    runId: string,
    requestId: string,
    body: Record<string, unknown>,
  ): Promise<void> {
    await fetchJson(
      `${this.config.runnerApi}/runs/${encodeURIComponent(runId)}/permissions/${encodeURIComponent(requestId)}`,
      { method: "POST", body: JSON.stringify(body) },
      HTTP_TIMEOUT_MS,
    );
  }

  private async postInterrupt(runId: string): Promise<void> {
    await fetchJson(
      `${this.config.runnerApi}/runs/${encodeURIComponent(runId)}/interrupt`,
      { method: "POST", body: "{}" },
      HTTP_TIMEOUT_MS,
    );
  }

  /* ---- gateway send + watchdog ------------------------------------------ */

  /** Send a frame up the gateway. Returns `true` iff it was actually written
   *  (the socket was OPEN and `send` didn't throw) — the caller uses this to know
   *  whether an event was delivered or must be backfilled later. */
  private sendGateway(frame: RunnerToRelayFrame): boolean {
    const ws = this.gateway;
    if (ws === undefined || ws.readyState !== WebSocket.OPEN) {
      this.log.debug(`dropping '${frame.type}' frame (gateway not open)`);
      return false;
    }
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch (err) {
      this.log.warn(`failed to send '${frame.type}' frame: ${errMsg(err)}`);
      return false;
    }
  }

  private resetWatchdog(): void {
    this.stopWatchdog();
    this.watchdogTimer = setTimeout(() => {
      this.log.warn(
        `no traffic from the relay for ${WATCHDOG_MS}ms — terminating the socket`,
      );
      this.gateway?.terminate();
    }, WATCHDOG_MS);
    this.watchdogTimer.unref?.();
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer !== undefined) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = undefined;
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  CLI entrypoint                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Build config, start a {@link RelayBridge}, and wire graceful shutdown on
 * SIGINT / SIGTERM. Returns the running bridge. Exposed so the launcher (and
 * tests) can drive it without relying on module side effects.
 */
export async function main(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<RelayBridge> {
  const config = loadBridgeConfig(env, argv);
  const bridge = new RelayBridge(config);
  await bridge.start();

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n${signal} received — shutting down…`);
    bridge
      .stop()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  return bridge;
}

/** True when this module is the process entrypoint (run directly, not imported). */
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    if (resolve(entry) === resolve(self)) return true;
    return realpathSync(resolve(entry)) === realpathSync(self);
  } catch {
    return resolve(entry) === resolve(self);
  }
}

// Self-run only when executed directly (e.g. `tsx src/relay-bridge.ts`). When the
// launcher imports the compiled module instead, it calls `main()` explicitly, so
// this guard prevents a double start.
if (isMainModule()) {
  main().catch((err) => {
    console.error(
      `${new Date().toISOString()} [relay-bridge] FATAL ${errMsg(err)}`,
    );
    process.exit(1);
  });
}
