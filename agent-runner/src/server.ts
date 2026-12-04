/**
 * server.ts — the REST + WebSocket CONTROL SERVER for the Agent Runner.
 *
 * This is the transport layer that exposes the frozen wire protocol
 * (`PROTOCOL.md` / `protocol.ts`) over the network. It is deliberately built on
 * only Node built-ins (`node:http`) + `ws` + `zod` — no Express/Fastify.
 *
 * It owns and wires together:
 *
 *   • a {@link ProjectRegistry}                 — the durable project list + Setup
 *                                                 Engine scaffolder.
 *   • a `Map<runId, RunEntry>`                  — every in-flight / finished run,
 *                                                 each holding its live
 *                                                 {@link RunSession} and an
 *                                                 in-memory event buffer for replay.
 *   • a `Map<projectId, Set<WebSocket>>`        — the sockets subscribed to each
 *                                                 project's live event stream.
 *
 * REST surface (all JSON, permissive localhost CORS):
 *   GET  /health
 *   GET  /projects
 *   POST /projects                              (register if body has `path`, else create)
 *   GET  /projects/:id
 *   POST /projects/:id/messages                 -> 202 CommandAccepted, starts a run
 *   POST /runs/:runId/permissions/:requestId    -> answers a permission prompt
 *   POST /runs/:runId/interrupt                 -> aborts the in-flight run
 *   GET  /runs/:runId/events?since=seq          -> replay buffered events
 *
 * WebSocket surface (`GET /ws`):
 *   server -> client : RunnerEvent frames (JSON) for the subscribed project
 *   client -> server : WsClientFrame union — subscribe | command |
 *                      permission.decision | interrupt
 *
 * Every inbound REST body and WS frame is validated with the zod schemas from
 * `protocol.ts`; invalid REST bodies get a 400 `ErrorResponse`, invalid WS frames
 * are ignored (no-op), matching PROTOCOL.md.
 */

import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Duplex } from "node:stream";
import { randomUUID } from "node:crypto";

import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { ZodError } from "zod";

import type { Config } from "./config.js";
import { ProjectRegistry, RegistryError } from "./projects.js";
import { AppServerManager } from "./app-server.js";
import { RunSession } from "./session.js";
import { RunEventStore } from "./run-store.js";
import {
  CommandInputSchema,
  CreateProjectInputSchema,
  InterruptInputSchema,
  makeEvent,
  PermissionDecisionSchema,
  PROTOCOL_VERSION,
  RegisterProjectInputSchema,
  WsClientFrameSchema,
  type CommandAccepted,
  type CommandInput,
  type EventsPage,
  type HealthResponse,
  type OkResponse,
  type PermissionDecision,
  type ProjectListResponse,
  type ProjectSummary,
  type RunnerEvent,
} from "./protocol.js";

/* -------------------------------------------------------------------------- */
/*  Internal run bookkeeping                                                   */
/* -------------------------------------------------------------------------- */

/** One tracked run: its live session + an ordered, replayable event buffer. */
interface RunEntry {
  readonly runId: string;
  readonly projectId: string;
  /** The driving session. Assigned immediately after construction (see startRun). */
  session: RunSession;
  /**
   * Every {@link RunnerEvent} emitted by the run, in ascending `seq` order.
   * Because `seq` is 0-based, contiguous, and monotonic, `events[seq] === event`
   * and `events.length` is the next `seq` to be assigned. This in-memory buffer
   * is a bounded cache; the full history is also persisted to disk (RunEventStore).
   */
  readonly events: RunnerEvent[];
  /** `true` once the run has emitted a terminal event (`run.result`/`run.error`). */
  done: boolean;
}

/** Cap on runs retained IN MEMORY. Older finished runs are evicted (served from
 *  disk on demand) so a long-lived runner's memory stays bounded. */
const MAX_RUNS_IN_MEMORY = 100;

/** Per-socket state: which project (if any) this socket is bound to. */
interface SocketState {
  projectId?: string;
}

/* -------------------------------------------------------------------------- */
/*  Body-reading error                                                         */
/* -------------------------------------------------------------------------- */

/** Thrown while reading/parsing a REST request body; maps to HTTP 400. */
class BodyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BodyError";
  }
}

/* -------------------------------------------------------------------------- */
/*  Construction options                                                       */
/* -------------------------------------------------------------------------- */

/** Everything a {@link RunnerServer} needs. */
export interface RunnerServerOptions {
  config: Config;
  /** Injectable registry (defaults to one backed by `config`). Handy for tests. */
  registry?: ProjectRegistry;
}

/** Resolved listen address. */
export interface ListenAddress {
  host: string;
  port: number;
  /** `http://host:port`. */
  url: string;
}

/* -------------------------------------------------------------------------- */
/*  RunnerServer                                                               */
/* -------------------------------------------------------------------------- */

/**
 * The Agent Runner's HTTP + WebSocket server. Construct it, then {@link listen}.
 *
 * ```ts
 * const server = new RunnerServer({ config: loadConfig() });
 * const { url } = await server.listen();
 * // ... later:
 * await server.close();
 * ```
 */
export class RunnerServer {
  /** The underlying HTTP server (also carries the WS upgrade). */
  readonly http: HttpServer;

  private readonly config: Config;
  private readonly registry: ProjectRegistry;
  private readonly wss: WebSocketServer;

  private readonly runs = new Map<string, RunEntry>();
  private readonly subscribers = new Map<string, Set<WebSocket>>();
  /** The most recent run started for each project (routing target for WS frames). */
  private readonly latestRunByProject = new Map<string, string>();
  /** Durable per-run event log (survives a restart; backs the GET-events fallback). */
  private readonly eventStore: RunEventStore;
  /** Per-project dev-server (start/stop/status) so the phone can run the built app. */
  private readonly appServers: AppServerManager;

  private readonly startedAt = Date.now();
  private readonly meta: { name: string; version: string };

  constructor(options: RunnerServerOptions) {
    this.config = options.config;
    this.registry =
      options.registry ??
      new ProjectRegistry({
        dataDir: this.config.dataDir,
        setupEngineDir: this.config.setupEngineDir,
      });
    this.eventStore = new RunEventStore(this.config.dataDir);
    // Manages the dev server (npm run dev …) each project leaves running, so the
    // phone can start/stop it directly (see app-server.ts).
    this.appServers = new AppServerManager(this.config.dataDir);
    // A run that was in-flight at the last shutdown has a persisted log with NO
    // terminal event (its SDK subprocess died). Close those out so a replaying
    // client folds to a terminal state instead of being pinned "running" forever.
    this.reconcileOrphanedRuns();
    this.meta = readPackageMeta();

    // HTTP: one request handler; never let a handler crash the process.
    this.http = createServer((req, res) => {
      void this.handleHttp(req, res);
    });

    // WebSocket: share the same http.Server via a manual upgrade handshake.
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on("connection", (ws: WebSocket) => this.handleConnection(ws));
    this.http.on("upgrade", (req, socket, head) =>
      this.handleUpgrade(req, socket, head),
    );
  }

  /* ---- lifecycle -------------------------------------------------------- */

  /** Bind + start listening. Resolves once the socket is accepting connections. */
  listen(): Promise<ListenAddress> {
    return new Promise((resolvePromise, rejectPromise) => {
      const onError = (err: Error): void => rejectPromise(err);
      this.http.once("error", onError);
      this.http.listen(this.config.port, this.config.host, () => {
        this.http.off("error", onError);
        const { host, port } = this.config;
        resolvePromise({ host, port, url: `http://${host}:${port}` });
      });
    });
  }

  /** Tear everything down: close live sessions, the WS server, then the HTTP server. */
  async close(): Promise<void> {
    for (const entry of this.runs.values()) entry.session.close();
    await new Promise<void>((r) => this.wss.close(() => r()));
    await new Promise<void>((r, rej) =>
      this.http.close((err) => (err ? rej(err) : r())),
    );
  }

  /* ---- HTTP dispatch ---------------------------------------------------- */

  private async handleHttp(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const cors = corsHeaders(req);

    // CORS preflight — answer permissively and stop.
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    try {
      await this.route(req, res, cors);
    } catch (err) {
      const mapped = mapError(err);
      if (mapped.httpStatus >= 500) {
        // Unexpected — log the raw error for the operator, hide details from the wire.
        console.error("[agent-runner] request failed:", err);
      }
      if (!res.headersSent) {
        sendError(res, cors, mapped.httpStatus, mapped.error, mapped.code);
      } else {
        res.end();
      }
    }
  }

  /** Match method + path to a handler. Unmatched routes -> 404. */
  private async route(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
  ): Promise<void> {
    const method = req.method ?? "GET";
    const url = new URL(
      req.url ?? "/",
      `http://${req.headers.host ?? "localhost"}`,
    );
    const seg = url.pathname.split("/").filter((s) => s.length > 0);

    // GET /health
    if (method === "GET" && seg.length === 1 && seg[0] === "health") {
      return this.handleHealth(res, cors);
    }
    // GET /projects
    if (method === "GET" && seg.length === 1 && seg[0] === "projects") {
      return this.handleListProjects(res, cors);
    }
    // POST /projects
    if (method === "POST" && seg.length === 1 && seg[0] === "projects") {
      return this.handleCreateOrRegister(req, res, cors);
    }
    // GET /projects/:id
    if (method === "GET" && seg.length === 2 && seg[0] === "projects") {
      return this.handleGetProject(res, cors, decodeURIComponent(seg[1]));
    }
    // POST /projects/:id/messages
    if (
      method === "POST" &&
      seg.length === 3 &&
      seg[0] === "projects" &&
      seg[2] === "messages"
    ) {
      return this.handleMessages(req, res, cors, decodeURIComponent(seg[1]));
    }
    // GET /projects/:id/app  — dev-server status
    if (
      method === "GET" &&
      seg.length === 3 &&
      seg[0] === "projects" &&
      seg[2] === "app"
    ) {
      return this.handleAppStatus(res, cors, decodeURIComponent(seg[1]));
    }
    // POST /projects/:id/app/:action  — start | stop the dev server
    if (
      method === "POST" &&
      seg.length === 4 &&
      seg[0] === "projects" &&
      seg[2] === "app"
    ) {
      return this.handleAppControl(
        req,
        res,
        cors,
        decodeURIComponent(seg[1]),
        decodeURIComponent(seg[3]),
      );
    }
    // POST /runs/:runId/permissions/:requestId
    if (
      method === "POST" &&
      seg.length === 4 &&
      seg[0] === "runs" &&
      seg[2] === "permissions"
    ) {
      return this.handlePermission(
        req,
        res,
        cors,
        decodeURIComponent(seg[1]),
        decodeURIComponent(seg[3]),
      );
    }
    // POST /runs/:runId/interrupt
    if (
      method === "POST" &&
      seg.length === 3 &&
      seg[0] === "runs" &&
      seg[2] === "interrupt"
    ) {
      return this.handleInterrupt(req, res, cors, decodeURIComponent(seg[1]));
    }
    // GET /runs/:runId/events?since=seq
    if (
      method === "GET" &&
      seg.length === 3 &&
      seg[0] === "runs" &&
      seg[2] === "events"
    ) {
      return this.handleEvents(res, cors, decodeURIComponent(seg[1]), url);
    }

    sendError(res, cors, 404, "not found", "not_found");
  }

  /* ---- REST handlers ---------------------------------------------------- */

  /** `GET /health` — liveness + version handshake. */
  private handleHealth(res: ServerResponse, cors: OutgoingHeaders): void {
    const payload: HealthResponse = {
      ok: true,
      name: this.meta.name,
      version: this.meta.version,
      protocolVersion: PROTOCOL_VERSION,
      uptimeMs: Date.now() - this.startedAt,
    };
    sendJson(res, cors, 200, payload);
  }

  /** `GET /projects` — the registry list. */
  private handleListProjects(
    res: ServerResponse,
    cors: OutgoingHeaders,
  ): void {
    const payload: ProjectListResponse = { projects: this.registry.list() };
    sendJson(res, cors, 200, payload);
  }

  /**
   * `POST /projects` — register OR create, disambiguated by the presence of
   * `path` in the body (register has `path`; create does not).
   */
  private async handleCreateOrRegister(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
  ): Promise<void> {
    const body = await readJsonBody(req);

    let project: ProjectSummary;
    if (isRecord(body) && typeof body.path === "string") {
      const parsed = RegisterProjectInputSchema.safeParse(body);
      if (!parsed.success) return sendZodError(res, cors, parsed.error);
      project = await this.registry.register(parsed.data);
    } else {
      const parsed = CreateProjectInputSchema.safeParse(body);
      if (!parsed.success) return sendZodError(res, cors, parsed.error);
      project = await this.registry.create(parsed.data);
    }

    sendJson(res, cors, 201, project);
  }

  /** `GET /projects/:id` — one project or 404. */
  private handleGetProject(
    res: ServerResponse,
    cors: OutgoingHeaders,
    id: string,
  ): void {
    const project = this.registry.get(id);
    if (project === undefined) {
      return sendError(res, cors, 404, "project not found", "not_found");
    }
    sendJson(res, cors, 200, project);
  }

  /** `GET /projects/:id/app` — the project's dev-server status. */
  private async handleAppStatus(
    res: ServerResponse,
    cors: OutgoingHeaders,
    id: string,
  ): Promise<void> {
    const project = this.registry.get(id);
    if (project === undefined) {
      return sendError(res, cors, 404, "project not found", "not_found");
    }
    sendJson(res, cors, 200, await this.appServers.status(id, project.path));
  }

  /** `POST /projects/:id/app/start|stop` — start/stop the project's dev server. */
  private async handleAppControl(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
    id: string,
    action: string,
  ): Promise<void> {
    const project = this.registry.get(id);
    if (project === undefined) {
      return sendError(res, cors, 404, "project not found", "not_found");
    }
    if (action === "stop") {
      return sendJson(res, cors, 200, await this.appServers.stop(id, project.path));
    }
    if (action === "start") {
      const body = await readJsonBody(req);
      const command =
        isRecord(body) && typeof body.command === "string"
          ? body.command
          : undefined;
      try {
        const status = await this.appServers.start(id, project.path, command);
        return sendJson(res, cors, 200, status);
      } catch (err) {
        // A start failure (e.g. no dev script + no index.html) is a 400 with a
        // human message — not an opaque 500.
        return sendError(
          res,
          cors,
          400,
          err instanceof Error ? err.message : String(err),
          "app_start_failed",
        );
      }
    }
    sendError(res, cors, 404, `unknown app action '${action}'`, "not_found");
  }

  /** `POST /projects/:id/messages` — start a run; 202 CommandAccepted. */
  private async handleMessages(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
    id: string,
  ): Promise<void> {
    const project = this.registry.get(id);
    if (project === undefined) {
      return sendError(res, cors, 404, "project not found", "not_found");
    }

    const body = await readJsonBody(req);
    const parsed = CommandInputSchema.safeParse(body);
    if (!parsed.success) return sendZodError(res, cors, parsed.error);

    const accepted = this.startRun(project, parsed.data);
    sendJson(res, cors, 202, accepted);
  }

  /** `POST /runs/:runId/permissions/:requestId` — answer a permission prompt. */
  private async handlePermission(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
    runId: string,
    requestId: string,
  ): Promise<void> {
    const entry = this.runs.get(runId);
    if (entry === undefined) {
      return sendError(res, cors, 404, "run not found", "not_found");
    }

    const body = await readJsonBody(req);
    const parsed = PermissionDecisionSchema.safeParse(body);
    if (!parsed.success) return sendZodError(res, cors, parsed.error);

    // The path `requestId` is authoritative; a body `requestId`, if present, must match.
    if (parsed.data.requestId !== requestId) {
      return sendError(
        res,
        cors,
        400,
        "requestId in body does not match the URL",
        "request_id_mismatch",
      );
    }

    const decided = entry.session.decidePermission(requestId, parsed.data);
    if (!decided) {
      return sendError(
        res,
        cors,
        404,
        "permission request not found or already resolved",
        "not_found",
      );
    }

    const ok: OkResponse = { ok: true };
    sendJson(res, cors, 200, ok);
  }

  /** `POST /runs/:runId/interrupt` — abort the in-flight run. */
  private async handleInterrupt(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
    runId: string,
  ): Promise<void> {
    const entry = this.runs.get(runId);
    if (entry === undefined) {
      return sendError(res, cors, 404, "run not found", "not_found");
    }

    const body = await readJsonBody(req);
    const parsed = InterruptInputSchema.safeParse(body);
    if (!parsed.success) return sendZodError(res, cors, parsed.error);

    await entry.session.interrupt();

    const ok: OkResponse = { ok: true };
    sendJson(res, cors, 200, ok);
  }

  /** `GET /runs/:runId/events?since=seq` — replay events after `since`.
   *  Served from the in-memory buffer for a live/recent run, else from the durable
   *  on-disk log (so replay survives eviction AND a runner restart). */
  private handleEvents(
    res: ServerResponse,
    cors: OutgoingHeaders,
    runId: string,
    url: URL,
  ): void {
    // Fast path: the run is still in memory (has the complete buffer). Fallback:
    // read the persisted log from disk. Only 404 when neither knows the run.
    const entry = this.runs.get(runId);
    const all = entry !== undefined ? entry.events : this.eventStore.read(runId);
    if (all === undefined) {
      return sendError(res, cors, 404, "run not found", "not_found");
    }

    // `since` is exclusive ("seq > since"). Absent or negative => full log
    // (internally floored to -1 so seq 0 is included).
    const raw = url.searchParams.get("since");
    let since = -1;
    if (raw !== null) {
      const n = Number(raw);
      if (Number.isFinite(n)) since = Math.floor(n);
    }

    const events = all.filter((e) => e.seq > since);
    const page: EventsPage = {
      runId,
      // EventsPage.since must be nonnegative; the sentinel -1 (full log) is
      // echoed as 0. The authoritative cursor for the next poll is `nextSeq`.
      since: since < 0 ? 0 : since,
      nextSeq: all.length,
      events,
    };
    sendJson(res, cors, 200, page);
  }

  /* ---- run orchestration ------------------------------------------------ */

  /**
   * Start a new {@link RunSession} for a project. Registers the run, wires its
   * event sink (buffer + fan-out + status-dot updates), and returns the accepted
   * ack. Non-blocking: the session id arrives later on the `run.started` event.
   */
  private startRun(
    project: ProjectSummary,
    input: CommandInput,
  ): CommandAccepted {
    const runId = randomUUID();

    // Create the entry FIRST so the (possibly synchronous) first status event can
    // land in the buffer before `session` is assigned.
    const entry: RunEntry = {
      runId,
      projectId: project.id,
      session: undefined as unknown as RunSession,
      events: [],
      done: false,
    };
    this.runs.set(runId, entry);
    this.latestRunByProject.set(project.id, runId);
    this.registry.markRun(project.id, runId);
    // Keep the in-memory run set bounded (evicted runs still serve from disk).
    this.evictOldRuns();

    entry.session = new RunSession({
      projectId: project.id,
      runId,
      cwd: project.path,
      input,
      defaultPermissionMode: this.config.defaultPermissionMode,
      assistantPersona: this.config.assistantPersona,
      // 0 disables the timeout (wait forever); >0 auto-denies an abandoned prompt.
      ...(this.config.permissionTimeoutMs > 0
        ? { permissionTimeoutMs: this.config.permissionTimeoutMs }
        : {}),
      onEvent: (evt) => this.handleRunEvent(entry, evt),
    });

    return { runId };
  }

  /**
   * Bound the in-memory run set to {@link MAX_RUNS_IN_MEMORY}. The durable on-disk
   * log remains for every run, so `GET /runs/:id/events` still serves an evicted
   * run. Two passes, oldest-first (Map preserves insertion order), never touching
   * a project's LATEST run:
   *   1. evict FINISHED runs (cheap — no live session to disrupt);
   *   2. last resort — if still over cap, force-close the oldest UNFINISHED run
   *      (e.g. one parked on a permission prompt under PERMISSION_TIMEOUT_MS=0,
   *      which never becomes `done`). `session.close()` auto-denies its parked
   *      prompts. This keeps memory bounded even under a flood of parked prompts.
   */
  private evictOldRuns(): void {
    if (this.runs.size <= MAX_RUNS_IN_MEMORY) return;
    const order = [...this.runs.values()].map((e) => ({ runId: e.runId, done: e.done }));
    const latest = new Set(this.latestRunByProject.values());
    for (const runId of selectEvictions(order, latest, MAX_RUNS_IN_MEMORY)) {
      const entry = this.runs.get(runId);
      if (entry === undefined) continue;
      entry.session.close(); // auto-denies any parked permission prompts
      this.runs.delete(runId);
    }
  }

  /**
   * At startup, close out any persisted run whose log ends WITHOUT a terminal
   * event — its SDK subprocess died on the previous shutdown, so no `run.result`/
   * `run.error` will ever come. We append a synthetic terminal `run.error`
   * (continuing the persisted seq) so a client replaying `GET /runs/:id/events`
   * reaches a terminal state instead of a run pinned "running" forever.
   */
  private reconcileOrphanedRuns(): void {
    for (const runId of this.eventStore.listRunIds()) {
      if (this.runs.has(runId)) continue; // a live run — leave it be
      const events = this.eventStore.read(runId);
      if (events === undefined || events.length === 0) continue;
      // A finished run CONTAINS a terminal event, but its LAST event is usually a
      // trailing `status: idle` — so scan the whole run, don't just check the tail.
      if (events.some((e) => e.type === "run.result" || e.type === "run.error")) continue;
      const last = events[events.length - 1];
      const terminal = makeEvent(
        {
          seq: last.seq + 1,
          projectId: last.projectId,
          runId,
          ...(last.sessionId !== undefined ? { sessionId: last.sessionId } : {}),
        },
        {
          type: "run.error",
          message: "runner restarted before this run finished — aborted.",
        },
      );
      this.eventStore.append(runId, terminal);
    }
  }

  /** Sink for every event a run emits: buffer, persist, update status, fan out. */
  private handleRunEvent(entry: RunEntry, evt: RunnerEvent): void {
    entry.events.push(evt);
    // Write-through to disk so the history survives a runner restart.
    this.eventStore.append(entry.runId, evt);
    if (evt.type === "status") {
      this.registry.setStatus(entry.projectId, evt.state);
    }
    // A terminal event marks the run finished → eligible for memory eviction.
    if (evt.type === "run.result" || evt.type === "run.error") {
      entry.done = true;
    }
    this.broadcast(entry.projectId, evt);
  }

  /** Send one event to every socket subscribed to its project. */
  private broadcast(projectId: string, evt: RunnerEvent): void {
    const sockets = this.subscribers.get(projectId);
    if (sockets === undefined || sockets.size === 0) return;
    const frame = JSON.stringify(evt);
    for (const ws of sockets) {
      if (ws.readyState === WebSocket.OPEN) ws.send(frame);
    }
  }

  /* ---- WebSocket -------------------------------------------------------- */

  /** Accept a `/ws` upgrade; reject anything else. */
  private handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void {
    const url = new URL(
      req.url ?? "/",
      `http://${req.headers.host ?? "localhost"}`,
    );
    if (url.pathname !== "/ws") {
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit("connection", ws, req);
    });
  }

  /** Wire up one accepted WebSocket. */
  private handleConnection(ws: WebSocket): void {
    const state: SocketState = {};
    ws.on("message", (data) => this.handleWsFrame(ws, state, data));
    ws.on("close", () => {
      if (state.projectId !== undefined) {
        this.subscribers.get(state.projectId)?.delete(ws);
      }
    });
    // Swallow socket-level errors; the `close` handler does the cleanup.
    ws.on("error", () => {
      /* ignore */
    });
  }

  /**
   * Validate + route one client frame. Malformed JSON / schema-invalid frames are
   * ignored (a no-op), per PROTOCOL.md — the WS channel has no 400 to return.
   */
  private handleWsFrame(
    ws: WebSocket,
    state: SocketState,
    data: RawData,
  ): void {
    let json: unknown;
    try {
      json = JSON.parse(data.toString());
    } catch {
      return; // ignore non-JSON frames
    }

    const parsed = WsClientFrameSchema.safeParse(json);
    if (!parsed.success) return; // ignore schema-invalid frames

    const frame = parsed.data;
    switch (frame.type) {
      case "subscribe": {
        this.subscribeSocket(ws, state, frame.projectId);
        return;
      }
      case "command": {
        if (state.projectId === undefined) return;
        const project = this.registry.get(state.projectId);
        if (project === undefined) return;
        const { type: _type, ...input } = frame; // CommandInput
        this.startRun(project, input);
        return;
      }
      case "permission.decision": {
        if (state.projectId === undefined) return;
        const { type: _type, ...decision } = frame; // PermissionDecision
        this.routeDecision(state.projectId, decision);
        return;
      }
      case "interrupt": {
        if (state.projectId === undefined) return;
        void this.routeInterrupt(state.projectId);
        return;
      }
    }
  }

  /** Bind a socket to a project's stream (re-subscribing switches projects). */
  private subscribeSocket(
    ws: WebSocket,
    state: SocketState,
    projectId: string,
  ): void {
    // Detach from any previous project first (one socket follows one project).
    if (state.projectId !== undefined && state.projectId !== projectId) {
      this.subscribers.get(state.projectId)?.delete(ws);
    }
    state.projectId = projectId;

    let set = this.subscribers.get(projectId);
    if (set === undefined) {
      set = new Set<WebSocket>();
      this.subscribers.set(projectId, set);
    }
    set.add(ws);

    // Deliver a current-state snapshot: replay the latest `status` event of the
    // project's most recent run so the client's status dot is immediately correct.
    const latestRunId = this.latestRunByProject.get(projectId);
    if (latestRunId !== undefined) {
      const entry = this.runs.get(latestRunId);
      const snapshot = entry ? lastStatusEvent(entry.events) : undefined;
      if (snapshot !== undefined && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(snapshot));
      }
    }
  }

  /**
   * Route a permission decision to whichever of the project's runs is awaiting
   * it. `requestId`s are globally unique, so at most one run matches.
   */
  private routeDecision(
    projectId: string,
    decision: PermissionDecision,
  ): boolean {
    for (const entry of this.runs.values()) {
      if (entry.projectId !== projectId) continue;
      if (entry.session.decidePermission(decision.requestId, decision)) {
        return true;
      }
    }
    return false;
  }

  /** Interrupt the project's most recent run, if any. */
  private async routeInterrupt(projectId: string): Promise<void> {
    const runId = this.latestRunByProject.get(projectId);
    if (runId === undefined) return;
    const entry = this.runs.get(runId);
    if (entry !== undefined) await entry.session.interrupt();
  }
}

/* -------------------------------------------------------------------------- */
/*  Free functions — HTTP plumbing                                            */
/* -------------------------------------------------------------------------- */

/** Outgoing header bag (the shape `res.writeHead` accepts). */
type OutgoingHeaders = Record<string, string>;

/** Max REST body we will buffer (1 MB) before rejecting with 400. */
const MAX_BODY_BYTES = 1_000_000;

/**
 * Read + JSON-parse a request body. An empty body resolves to `{}` (so bodiless
 * POSTs like `interrupt` validate cleanly). Oversized / malformed bodies throw a
 * {@link BodyError} (mapped to HTTP 400).
 */
async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new BodyError("request body too large");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new BodyError("request body is not valid JSON");
  }
}

/** Permissive, localhost-friendly CORS headers derived from the request Origin. */
function corsHeaders(req: IncomingMessage): OutgoingHeaders {
  const origin = req.headers.origin;
  return {
    "access-control-allow-origin": typeof origin === "string" ? origin : "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "600",
    vary: "Origin",
  };
}

/** Write a JSON response with the given status + CORS headers. */
function sendJson(
  res: ServerResponse,
  cors: OutgoingHeaders,
  status: number,
  payload: unknown,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...cors,
    "content-type": "application/json; charset=utf-8",
  });
  res.end(body);
}

/** Write an {@link import("./protocol.js").ErrorResponse}. */
function sendError(
  res: ServerResponse,
  cors: OutgoingHeaders,
  status: number,
  error: string,
  code?: string,
): void {
  sendJson(res, cors, status, {
    error,
    ...(code !== undefined ? { code } : {}),
  });
}

/** Turn a zod validation failure into a concise 400 `ErrorResponse`. */
function sendZodError(
  res: ServerResponse,
  cors: OutgoingHeaders,
  error: ZodError,
): void {
  sendError(res, cors, 400, formatZodError(error), "invalid_body");
}

/** A short, human-readable summary of the first few zod issues. */
function formatZodError(error: ZodError): string {
  const parts = error.issues.slice(0, 3).map((issue) => {
    const at = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${at}: ${issue.message}`;
  });
  return `invalid request body — ${parts.join("; ")}`;
}

/** Map any thrown value to an HTTP status + error body. */
function mapError(err: unknown): {
  httpStatus: number;
  error: string;
  code: string;
} {
  if (err instanceof BodyError) {
    return { httpStatus: 400, error: err.message, code: "invalid_body" };
  }
  if (err instanceof RegistryError) {
    return { httpStatus: err.httpStatus, error: err.message, code: err.code };
  }
  return { httpStatus: 500, error: "internal server error", code: "internal" };
}

/** The most recent `status` event in a run's buffer, if any (backward scan). */
function lastStatusEvent(events: RunnerEvent[]): RunnerEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const evt = events[i];
    if (evt.type === "status") return evt;
  }
  return undefined;
}

/**
 * Read `name` + `version` from the package's own package.json (for /health).
 * Walks up from this module's directory so it works both from the `src/` (tsx)
 * layout and the compiled `dist/src/` layout.
 */
function readPackageMeta(): { name: string; version: string } {
  const fallback = { name: "@rac/agent-runner", version: "0.0.0" };
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    try {
      const pkg = JSON.parse(
        readFileSync(resolve(dir, "package.json"), "utf8"),
      ) as { name?: unknown; version?: unknown };
      if (typeof pkg.name === "string" && typeof pkg.version === "string") {
        return { name: pkg.name, version: pkg.version };
      }
    } catch {
      /* keep walking up */
    }
    const parent = dirname(dir);
    if (parent === dir) break; // reached the filesystem root
    dir = parent;
  }
  return fallback;
}

/** Narrow to a plain object (not null, not an array). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Choose which runs to evict from the in-memory set to get back to `cap`, given
 * the runs in INSERTION order (oldest first). Two passes: FINISHED runs first
 * (cheap), then — only if still over cap — the oldest UNFINISHED runs (last
 * resort, so parked-prompt runs can't defeat the bound). A project's LATEST run
 * is never evicted. Pure + exported for testing.
 */
export function selectEvictions(
  runs: ReadonlyArray<{ runId: string; done: boolean }>,
  latest: ReadonlySet<string>,
  cap: number,
): string[] {
  if (runs.length <= cap) return [];
  const evicted = new Set<string>();
  const overCap = (): boolean => runs.length - evicted.size > cap;
  const canEvict = (r: { runId: string }): boolean =>
    !latest.has(r.runId) && !evicted.has(r.runId);
  for (const r of runs) {
    if (!overCap()) break;
    if (r.done && canEvict(r)) evicted.add(r.runId); // pass 1: finished
  }
  for (const r of runs) {
    if (!overCap()) break;
    if (canEvict(r)) evicted.add(r.runId); // pass 2: last resort (unfinished)
  }
  return [...evicted];
}

/**
 * Factory mirror of `new RunnerServer(options)`, for call sites that prefer a
 * function over a constructor.
 */
export function createRunnerServer(options: RunnerServerOptions): RunnerServer {
  return new RunnerServer(options);
}
