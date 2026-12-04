/**
 * client.ts — the ONLY thing the app talks to: the Control Relay.
 *
 * Two pieces:
 *   • {@link RelayClient} — thin typed wrapper over the relay REST surface
 *     (built from `{ baseUrl, token }`, sends `Authorization: Bearer` on all
 *     calls except `/health`), throwing {@link RelayError} on any non-2xx.
 *   • {@link ProjectStream} — follows one project's live event stream over the
 *     `/ws?token=` WebSocket: subscribes, parses inbound {@link RunnerEvent}
 *     frames, auto-reconnects with backoff, and on every (re)connect replays any
 *     events missed per active run via `getEvents` (deduped by runId+seq).
 *
 * Uses the GLOBAL `fetch` + `WebSocket` (both exist in React Native and web).
 */

import {
  type AppServerStatus,
  isRunnerEvent,
  type CommandAccepted,
  type CommandInput,
  type CreateOrRegisterProjectInput,
  type ErrorResponse,
  type EventsPage,
  type HealthResponse,
  type PermissionDecision,
  type ProjectListResponse,
  type ProjectSummary,
  type RunnerEvent,
  type TokenResponse,
} from "./protocol";

/** Non-sensitive metadata for a stored project secret (never the value). */
export interface SecretMeta {
  name: string;
  createdAt: string;
  createdBy?: string;
}

/* -------------------------------------------------------------------------- */
/*  Errors                                                                    */
/* -------------------------------------------------------------------------- */

/** Thrown by {@link RelayClient} on any non-2xx response (or transport failure). */
export class RelayError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly body?: unknown;

  constructor(
    message: string,
    opts: { status?: number; code?: string; body?: unknown } = {},
  ) {
    super(message);
    this.name = "RelayError";
    this.status = opts.status ?? 0;
    this.code = opts.code;
    this.body = opts.body;
  }
}

/* -------------------------------------------------------------------------- */
/*  URL helpers                                                               */
/* -------------------------------------------------------------------------- */

/** Convert an http(s) base URL to its ws(s) equivalent. */
export function httpToWs(baseUrl: string): string {
  if (baseUrl.startsWith("https://")) return "wss://" + baseUrl.slice("https://".length);
  if (baseUrl.startsWith("http://")) return "ws://" + baseUrl.slice("http://".length);
  return baseUrl;
}

/** Trim a trailing slash so `${base}${path}` never doubles up. */
function normalizeBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

/* -------------------------------------------------------------------------- */
/*  RelayClient                                                               */
/* -------------------------------------------------------------------------- */

export interface RelayClientOptions {
  baseUrl: string;
  token: string;
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  /** Bearer token to use; `null` = no Authorization header (e.g. /health). */
  auth?: string | null;
  query?: Record<string, string | number | undefined>;
}

export class RelayClient {
  readonly baseUrl: string;
  readonly token: string;

  constructor(opts: RelayClientOptions) {
    this.baseUrl = normalizeBase(opts.baseUrl);
    this.token = opts.token;
  }

  /* --- core request helper --------------------------------------------- */

  private async request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    const method = opts.method ?? "GET";
    const headers: Record<string, string> = {};
    const bearer = opts.auth === undefined ? this.token : opts.auth;
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";

    let url = this.baseUrl + path;
    if (opts.query) {
      const qs = Object.entries(opts.query)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
        .join("&");
      if (qs) url += (path.includes("?") ? "&" : "?") + qs;
    }

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
    } catch (err) {
      throw new RelayError(
        `network error contacting relay: ${(err as Error)?.message ?? String(err)}`,
        { status: 0, code: "network" },
      );
    }

    const text = await res.text();
    let parsed: unknown = undefined;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!res.ok) {
      const errBody = parsed as Partial<ErrorResponse> | undefined;
      const message =
        errBody && typeof errBody.error === "string"
          ? errBody.error
          : `relay request failed (${res.status})`;
      throw new RelayError(message, {
        status: res.status,
        code: errBody?.code,
        body: parsed,
      });
    }

    return parsed as T;
  }

  /* --- REST helpers ---------------------------------------------------- */

  /** `GET /health` — liveness + version handshake (no auth). */
  health(): Promise<HealthResponse> {
    return this.request<HealthResponse>("/health", { auth: null });
  }

  /**
   * `POST /admin/client-tokens` — mint a durable client bearer token from an
   * ADMIN token. Used by the Connect screen; the returned plaintext is stored.
   */
  mintClientToken(adminToken: string, label?: string): Promise<TokenResponse> {
    return this.request<TokenResponse>("/admin/client-tokens", {
      method: "POST",
      auth: adminToken,
      body: { label },
    });
  }

  /** `GET /projects`. */
  async listProjects(): Promise<ProjectSummary[]> {
    const res = await this.request<ProjectListResponse>("/projects");
    return res.projects;
  }

  /** `GET /projects/:id`. */
  getProject(id: string): Promise<ProjectSummary> {
    return this.request<ProjectSummary>(`/projects/${encodeURIComponent(id)}`);
  }

  /**
   * `POST /auth/google` — exchange a Google ID token for a durable CLIENT token
   * scoped to the signed-in account (P-B). PUBLIC (the ID token is the credential).
   *
   * When the relay requires a 2FA device-pairing code, a call WITHOUT `pairingCode`
   * throws `RelayError` with `code:"pairing_required"`; supply the code shown on the
   * machine to complete (a wrong/expired code throws `code:"pairing_invalid"`).
   */
  googleSignIn(idToken: string, pairingCode?: string): Promise<TokenResponse> {
    return this.request<TokenResponse>("/auth/google", {
      method: "POST",
      auth: null,
      body: pairingCode ? { idToken, pairingCode } : { idToken },
    });
  }

  /** `POST /projects` — register an existing dir or create a new project. */
  createOrRegisterProject(
    input: CreateOrRegisterProjectInput,
  ): Promise<ProjectSummary> {
    return this.request<ProjectSummary>("/projects", {
      method: "POST",
      body: input,
    });
  }

  /** `POST /projects/:id/rename` — set a display name (blank reverts). Returns the updated summary. */
  renameProject(id: string, name: string): Promise<ProjectSummary> {
    return this.request<ProjectSummary>(
      `/projects/${encodeURIComponent(id)}/rename`,
      { method: "POST", body: { name } },
    );
  }

  /** `POST /projects/:id/messages` — send a prompt (202 CommandAccepted). */
  sendCommand(projectId: string, input: CommandInput): Promise<CommandAccepted> {
    return this.request<CommandAccepted>(
      `/projects/${encodeURIComponent(projectId)}/messages`,
      { method: "POST", body: input },
    );
  }

  /** `POST /runs/:runId/permissions/:requestId` — answer a permission prompt. */
  decide(
    runId: string,
    requestId: string,
    decision: PermissionDecision,
  ): Promise<OkResult> {
    return this.request<OkResult>(
      `/runs/${encodeURIComponent(runId)}/permissions/${encodeURIComponent(requestId)}`,
      { method: "POST", body: { ...decision, requestId } },
    );
  }

  /** `POST /runs/:runId/interrupt` — abort the in-flight run. */
  interrupt(runId: string): Promise<OkResult> {
    return this.request<OkResult>(
      `/runs/${encodeURIComponent(runId)}/interrupt`,
      { method: "POST", body: {} },
    );
  }

  /** `GET /projects/:id/app` — the project's dev-server status. */
  appStatus(projectId: string): Promise<AppServerStatus> {
    return this.request<AppServerStatus>(
      `/projects/${encodeURIComponent(projectId)}/app`,
    );
  }

  /** `POST /projects/:id/app/start` — start the dev server (optional command). */
  appStart(projectId: string, command?: string): Promise<AppServerStatus> {
    return this.request<AppServerStatus>(
      `/projects/${encodeURIComponent(projectId)}/app/start`,
      { method: "POST", body: command !== undefined ? { command } : {} },
    );
  }

  /** `POST /projects/:id/app/stop` — stop the dev server. */
  appStop(projectId: string): Promise<AppServerStatus> {
    return this.request<AppServerStatus>(
      `/projects/${encodeURIComponent(projectId)}/app/stop`,
      { method: "POST", body: {} },
    );
  }

  /** `GET /runs/:runId/events?since=seq` — replay page (omit `since` for full log). */
  getEvents(runId: string, sinceSeq?: number): Promise<EventsPage> {
    return this.request<EventsPage>(
      `/runs/${encodeURIComponent(runId)}/events`,
      { query: { since: sinceSeq } },
    );
  }

  /** `GET /projects/:id/secrets` — names + metadata only (never values). */
  async listSecrets(projectId: string): Promise<SecretMeta[]> {
    const res = await this.request<{ secrets: SecretMeta[] }>(
      `/projects/${encodeURIComponent(projectId)}/secrets`,
    );
    return res.secrets;
  }

  /** `POST /projects/:id/secrets` — store an encrypted secret; response echoes the name. */
  createSecret(
    projectId: string,
    name: string,
    value: string,
  ): Promise<{ name: string }> {
    return this.request<{ name: string }>(
      `/projects/${encodeURIComponent(projectId)}/secrets`,
      { method: "POST", body: { name, value } },
    );
  }

  /** `DELETE /projects/:id/secrets/:name` — remove a secret. */
  deleteSecret(projectId: string, name: string): Promise<OkResult> {
    return this.request<OkResult>(
      `/projects/${encodeURIComponent(projectId)}/secrets/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    );
  }

  /** `POST /devices` — register this device's push token (team-scoped by the token). */
  registerDevice(token: string, platform?: string): Promise<OkResult> {
    return this.request<OkResult>("/devices", {
      method: "POST",
      body: { token, ...(platform !== undefined ? { platform } : {}) },
    });
  }

  /** `DELETE /devices/:token` — unregister a push token (idempotent). */
  unregisterDevice(token: string): Promise<OkResult> {
    return this.request<OkResult>(
      `/devices/${encodeURIComponent(token)}`,
      { method: "DELETE" },
    );
  }

  /** The ws(s) URL for the client event socket, carrying the bearer token. */
  webSocketUrl(): string {
    return `${httpToWs(this.baseUrl)}/ws?token=${encodeURIComponent(this.token)}`;
  }

  /** Create a {@link ProjectStream} bound to this client. */
  stream(): ProjectStream {
    return new ProjectStream(this);
  }
}

interface OkResult {
  ok: true;
}

/* -------------------------------------------------------------------------- */
/*  ProjectStream                                                             */
/* -------------------------------------------------------------------------- */

/** Connection lifecycle of a {@link ProjectStream}. */
export type StreamStatus = "connecting" | "open" | "reconnecting" | "closed";

export interface ProjectStreamHandlers {
  /** Called once per unique (runId, seq) event, in arrival order. */
  onEvent: (event: RunnerEvent) => void;
  /** Optional lifecycle callback for the underlying socket. */
  onStatus?: (status: StreamStatus) => void;
}

const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 15_000;

/**
 * Follows ONE project's live event stream. Auto-reconnects with exponential
 * backoff; on each (re)connect it subscribes and then replays anything missed
 * per active run via `getEvents`, deduping by runId+seq so the caller's
 * `onEvent` fires exactly once per event even across reconnects.
 */
export class ProjectStream {
  private readonly client: RelayClient;
  private projectId: string | null = null;
  private handlers: ProjectStreamHandlers | null = null;

  private ws: WebSocket | null = null;
  private closed = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  /** Per-run set of seqs already delivered to `onEvent` (dedupe). */
  private readonly seen = new Map<string, Set<number>>();
  /** Per-run max seq delivered (replay cursor for catch-up). */
  private readonly lastSeq = new Map<string, number>();

  constructor(client: RelayClient) {
    this.client = client;
  }

  /** Begin following `projectId`, delivering events to `handlers`. */
  open(projectId: string, handlers: ProjectStreamHandlers): void {
    this.projectId = projectId;
    this.handlers = handlers;
    this.closed = false;
    this.reconnectAttempt = 0;
    this.connect();
  }

  /**
   * Register a run to catch up on even before any of its events have arrived
   * live (e.g. right after POSTing a command). Ensures a reconnect replays it.
   */
  trackRun(runId: string): void {
    if (!this.lastSeq.has(runId)) this.lastSeq.set(runId, -1);
    if (!this.seen.has(runId)) this.seen.set(runId, new Set());
  }

  /** Stop following; closes the socket and cancels any pending reconnect. */
  close(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      // Detach handlers so the close doesn't trigger a reconnect.
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onerror = null;
      this.ws.onclose = null;
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
    this.emitStatus("closed");
  }

  /* --- internals ------------------------------------------------------- */

  private emitStatus(status: StreamStatus): void {
    this.handlers?.onStatus?.(status);
  }

  private connect(): void {
    if (this.closed || this.projectId === null) return;
    this.emitStatus(this.reconnectAttempt === 0 ? "connecting" : "reconnecting");

    let socket: WebSocket;
    try {
      socket = new WebSocket(this.client.webSocketUrl());
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;

    socket.onopen = () => {
      if (this.closed) return;
      this.reconnectAttempt = 0;
      this.emitStatus("open");
      this.sendSubscribe();
      // Backfill anything missed on prior connections for known runs.
      void this.catchUp();
    };

    socket.onmessage = (ev: MessageEvent) => {
      this.handleMessage(ev.data);
    };

    socket.onerror = () => {
      // A close event follows; reconnection is handled there.
    };

    socket.onclose = () => {
      if (this.closed) return;
      this.ws = null;
      this.scheduleReconnect();
    };
  }

  private sendSubscribe(): void {
    if (!this.ws || this.projectId === null) return;
    try {
      this.ws.send(JSON.stringify({ type: "subscribe", projectId: this.projectId }));
    } catch {
      /* the close handler will reconnect */
    }
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    this.emitStatus("reconnecting");
    const attempt = this.reconnectAttempt++;
    const backoff = Math.min(RECONNECT_BASE_MS * 2 ** attempt, RECONNECT_MAX_MS);
    const jitter = Math.random() * backoff * 0.25;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, backoff + jitter);
  }

  private handleMessage(data: unknown): void {
    let parsed: unknown;
    if (typeof data === "string") {
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
    } else {
      // Binary frames are not part of the contract — ignore.
      return;
    }
    if (!isRunnerEvent(parsed)) return;
    this.deliver(parsed);
  }

  /** Deliver an event exactly once (dedupe by runId+seq), tracking cursors. */
  private deliver(event: RunnerEvent): void {
    const { runId, seq } = event;
    let seenSet = this.seen.get(runId);
    if (!seenSet) {
      seenSet = new Set();
      this.seen.set(runId, seenSet);
    }
    if (seenSet.has(seq)) return;
    seenSet.add(seq);
    const prevMax = this.lastSeq.get(runId) ?? -1;
    if (seq > prevMax) this.lastSeq.set(runId, seq);
    this.handlers?.onEvent(event);
  }

  /** Replay missed events for every known run since our last seen seq. */
  private async catchUp(): Promise<void> {
    const runIds = Array.from(this.lastSeq.keys());
    for (const runId of runIds) {
      if (this.closed) return;
      const since = this.lastSeq.get(runId) ?? -1;
      try {
        const page = await this.client.getEvents(runId, since);
        for (const event of page.events) this.deliver(event);
      } catch {
        // Best-effort; the live tail plus a future reconnect will fill gaps.
      }
    }
  }
}
