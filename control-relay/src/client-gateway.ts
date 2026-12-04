/**
 * client-gateway.ts — the CLIENT surface of the relay (REST + WebSocket).
 *
 * Clients (mobile app / web dashboard) talk to the relay here. Two transports,
 * one auth model, one shared {@link Hub} underneath:
 *
 *   REST (JSON over node:http):
 *     GET  /health                                   — liveness (NO auth)
 *     POST /admin/enrollment-tokens                  — mint a runner enroll token (ADMIN, default team)
 *     POST /admin/client-tokens                      — mint a client bearer token (ADMIN, default-team owner)
 *     POST /admin/teams                              — bootstrap a team + owner token (ADMIN)
 *     POST /admin/pairing-code                        — read/rotate the current 2FA device code (ADMIN; shown on the machine)
 *     POST /teams/:teamId/tokens                     — mint a role-scoped token (owner/admin of team, or ADMIN)
 *     POST /teams/:teamId/enrollment-tokens          — mint a team enroll token (admin+ of team, or ADMIN)
 *     GET  /projects                                 — list the caller-team's projects (+ online flag)
 *     GET  /projects/:id                             — one project (caller team)
 *     POST /projects                                 — create/register a project on a team runner (admin+) → 201 ProjectSummary
 *     POST /projects/:id/messages                    — start a run → 202 CommandAccepted (member+)
 *     POST /projects/:id/secrets                     — write an encrypted secret (admin+) → {name}
 *     GET  /projects/:id/secrets                     — list secret names/metadata (member+, NEVER values)
 *     DELETE /projects/:id/secrets/:name             — delete a secret (admin+)
 *     POST /runs/:runId/permissions/:requestId       — answer a permission prompt (member+)
 *     POST /runs/:runId/interrupt                    — abort the run (member+)
 *     GET  /runs/:runId/events?since=seq             — replay stored events (caller team)
 *
 *   WebSocket (`GET /ws`):
 *     server → client : {@link RunnerEvent} frames for the subscribed project
 *     client → server : {@link WsClientFrame} — subscribe | command |
 *                       permission.decision | interrupt (all scoped to the caller's team)
 *
 * AUTH. Every route requires an authenticated caller EXCEPT `/health` (open). The
 * `/admin/*` endpoints require the ADMIN token; every other authenticated route
 * accepts a CLIENT bearer token (→ its team + role) OR the ADMIN token (→ the
 * DEFAULT team as an owner). Actions are further gated by ROLE and by the caller's
 * TEAM matching the target project/team. The WS upgrade is authenticated from
 * `?token=` or an `Authorization: Bearer …` header before the socket is accepted;
 * secrets are NEVER client-supplied and NEVER returned — the relay injects them
 * server-side into the runner command frame.
 *
 * VALIDATION. Every REST body and WS frame is zod-validated. Bad REST bodies get
 * a 400 `ErrorResponse`; bad WS frames are ignored (the WS channel has no 400).
 * Responses are JSON with permissive, localhost-friendly CORS.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import type {
  IncomingMessage,
  ServerResponse,
} from "node:http";
import type { Duplex } from "node:stream";

import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { ZodError } from "zod";

import type { Config } from "./config.js";
import { clientIp, type RateLimiter } from "./rate-limit.js";
import { verifyGoogleIdToken, GoogleAuthError, type GoogleIdentity } from "./google-auth.js";
import { AuthError, roleAtLeast, type AuthService, type Role } from "./auth.js";
import { DEFAULT_TEAM_ID, type StorageAdapter } from "./db.js";
import type { SecretsCrypto } from "./crypto-secrets.js";
import type { ProjectRegistry } from "./registry.js";
import type { EventStore } from "./eventstore.js";
import type { PermissionTracker } from "./permissions.js";
import { Hub, HubError } from "./hub.js";
import { PairingStore } from "./pairing.js";
import {
  BootstrapTeamInputSchema,
  CommandInputSchema,
  CreateOrRegisterProjectInputSchema,
  DeviceRegisterInputSchema,
  type DeviceRegisteredResponse,
  MintClientTokenInputSchema,
  MintEnrollmentTokenInputSchema,
  MintTeamTokenInputSchema,
  PermissionDecisionSchema,
  PROTOCOL_VERSION,
  SecretInputSchema,
  WsClientFrameSchema,
  type CommandAccepted,
  type EnrollmentTokenResponse,
  type EventsPage,
  type HealthResponse,
  type OkResponse,
  type ProjectListResponse,
  type ProjectSummary,
  type RunnerEvent,
  type SecretCreatedResponse,
  type SecretListResponse,
  type SubscribeFrame,
  type TeamCreated,
  type TokenResponse,
  type WsClientFrame,
} from "./protocol.js";
import { randomBytes } from "node:crypto";

/* -------------------------------------------------------------------------- */
/*  Construction options                                                       */
/* -------------------------------------------------------------------------- */

export interface ClientGatewayOptions {
  config: Config;
  auth: AuthService;
  registry: ProjectRegistry;
  eventstore: EventStore;
  permissions: PermissionTracker;
  hub: Hub;
  /** Durable storage — used for team lookups + the project-secrets CRUD. */
  storage: StorageAdapter;
  /** At-rest secret encryption, keyed by {@link Config.secretsKey}. */
  secrets: SecretsCrypto;
  /**
   * Optional per-instance rate limiter guarding `/admin/*` and the `/ws` upgrade
   * (SEC-4). When omitted (disabled), those surfaces are not throttled.
   */
  rateLimiter?: RateLimiter;
}

/**
 * The resolved identity of an authenticated caller. A CLIENT token resolves to
 * its `{teamId, role, userId}`; the ADMIN token resolves to the DEFAULT team as
 * an `owner` with `isAdmin: true` — which additionally bypasses the team check on
 * the team-management endpoints (mint token / mint enrollment), matching the
 * "…or the ADMIN token" rule.
 */
interface Caller {
  teamId: string;
  role: Role;
  userId?: string;
  /** `true` only for the config ADMIN token (super-admin over every team). */
  isAdmin: boolean;
}

/* -------------------------------------------------------------------------- */
/*  Errors                                                                     */
/* -------------------------------------------------------------------------- */

/** Thrown while reading/parsing a REST request body; maps to HTTP 400. */
class BodyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BodyError";
  }
}

/* -------------------------------------------------------------------------- */
/*  ClientGateway                                                              */
/* -------------------------------------------------------------------------- */

/**
 * The client-facing REST + WS gateway. The server wires {@link handleHttp} as the
 * HTTP request listener and dispatches `/ws` upgrades to {@link handleUpgrade}.
 */
export class ClientGateway {
  /**
   * `noServer` — the shared HTTP server performs upgrade routing. `maxPayload`
   * caps a single client frame at 1 MB (client frames are small commands /
   * decisions; the `ws` default is ~100 MB) to bound memory on an exposed relay.
   */
  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_FRAME_BYTES,
  });

  private readonly config: Config;
  private readonly auth: AuthService;
  private readonly registry: ProjectRegistry;
  private readonly eventstore: EventStore;
  private readonly permissions: PermissionTracker;
  private readonly hub: Hub;
  private readonly storage: StorageAdapter;
  private readonly secrets: SecretsCrypto;
  private readonly rateLimiter?: RateLimiter;

  /** The 2FA device-pairing code state (2nd factor for Google sign-in). */
  private readonly pairing: PairingStore;

  private readonly startedAt = Date.now();
  private readonly meta = readPackageMeta();

  /**
   * Best-effort runId → projectId cache. Populated when a command starts a run
   * (we already know the project) and lazily backfilled from the event store on
   * a miss (e.g. after a relay restart). Lets interrupt-by-runId resolve its
   * owning project without a run registry.
   */
  private readonly runProject = new Map<string, string>();

  constructor(options: ClientGatewayOptions) {
    this.config = options.config;
    this.auth = options.auth;
    this.registry = options.registry;
    this.eventstore = options.eventstore;
    this.permissions = options.permissions;
    this.hub = options.hub;
    this.storage = options.storage;
    this.secrets = options.secrets;
    this.rateLimiter = options.rateLimiter;
    this.pairing = new PairingStore(this.config.pairingTtlMs);
  }

  /**
   * Apply the rate limiter for a `scope` keyed by the caller's IP. Returns `true`
   * when the request may proceed; on a breach it WRITES a 429 (with `Retry-After`)
   * and returns `false`. A no-op (always `true`) when no limiter is configured.
   */
  private allowRate(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
    scope: string,
  ): boolean {
    if (this.rateLimiter === undefined) return true;
    const ip = clientIp(req, this.config.trustProxy, this.config.trustedProxyHops);
    const verdict = this.rateLimiter.check(`${scope}:${ip}`);
    if (verdict.allowed) return true;
    const retryAfter = Math.ceil(verdict.retryAfterMs / 1000);
    sendError(
      res,
      { ...cors, "retry-after": String(retryAfter) },
      429,
      "rate limit exceeded — slow down",
      "rate_limited",
    );
    return false;
  }

  /** Terminate every live client socket and stop the WS server (shutdown). */
  close(): void {
    for (const ws of this.wss.clients) ws.terminate();
    this.wss.close();
  }

  /* ---- HTTP entrypoint -------------------------------------------------- */

  /** The `http.createServer` request listener. Never throws to the caller. */
  handleHttp(req: IncomingMessage, res: ServerResponse): void {
    void this.dispatch(req, res);
  }

  private async dispatch(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const cors = corsHeaders(req, this.config.corsOrigins);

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
        console.error("[control-relay] request failed:", err);
      }
      if (!res.headersSent) {
        sendError(res, cors, mapped.httpStatus, mapped.error, mapped.code);
      } else {
        res.end();
      }
    }
  }

  /** Match method + path to a handler; enforce auth + role/team per route class. */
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

    // ---- open route: GET /health (no auth) ----
    if (method === "GET" && seg.length === 1 && seg[0] === "health") {
      return this.handleHealth(res, cors);
    }

    // ---- admin routes (ADMIN token) ----
    if (method === "POST" && seg.length === 2 && seg[0] === "admin") {
      // Throttle BEFORE the token check so admin-token guessing is rate-limited.
      if (!this.allowRate(req, res, cors, "admin")) return;
      if (!this.auth.requireAdmin(req.headers.authorization)) {
        return sendError(res, cors, 401, "admin token required", "unauthorized");
      }
      if (seg[1] === "enrollment-tokens") {
        return this.handleMintEnrollment(req, res, cors);
      }
      if (seg[1] === "client-tokens") {
        return this.handleMintClient(req, res, cors);
      }
      if (seg[1] === "teams") {
        return this.handleBootstrapTeam(req, res, cors);
      }
      if (seg[1] === "pairing-code") {
        return this.handlePairingCode(req, res, cors);
      }
      return sendError(res, cors, 404, "not found", "not_found");
    }

    // ---- google sign-in (PUBLIC: the Google ID token IS the credential) ----
    if (method === "POST" && seg[0] === "auth" && seg[1] === "google") {
      if (!this.allowRate(req, res, cors, "auth")) return;
      if (seg.length === 2) return this.handleGoogleSignIn(req, res, cors);
      if (seg.length === 3 && seg[2] === "enroll") {
        return this.handleGoogleEnroll(req, res, cors);
      }
      return sendError(res, cors, 404, "not found", "not_found");
    }

    // ---- everything below requires an authenticated caller ----
    // Either a valid CLIENT token (→ its team + role) or the ADMIN token
    // (→ default team, owner, isAdmin). A missing/invalid credential is 401.
    const caller = await this.resolveCaller(req, url);
    if (caller === undefined) {
      return sendError(res, cors, 401, "client token required", "unauthorized");
    }

    // POST /teams/:teamId/tokens        (owner/admin of that team, or ADMIN)
    if (
      method === "POST" &&
      seg.length === 3 &&
      seg[0] === "teams" &&
      seg[2] === "tokens"
    ) {
      return this.handleMintTeamToken(
        req,
        res,
        cors,
        caller,
        decodeURIComponent(seg[1]),
      );
    }
    // POST /teams/:teamId/enrollment-tokens   (admin+ of that team, or ADMIN)
    if (
      method === "POST" &&
      seg.length === 3 &&
      seg[0] === "teams" &&
      seg[2] === "enrollment-tokens"
    ) {
      return this.handleMintTeamEnrollment(
        req,
        res,
        cors,
        caller,
        decodeURIComponent(seg[1]),
      );
    }

    // GET /projects  (only the caller-team's projects)
    if (method === "GET" && seg.length === 1 && seg[0] === "projects") {
      return this.handleListProjects(res, cors, caller);
    }
    // GET /projects/:id
    if (method === "GET" && seg.length === 2 && seg[0] === "projects") {
      return this.handleGetProject(res, cors, caller, decodeURIComponent(seg[1]));
    }
    // POST /projects   (create/register a project on the caller-team's runner; admin+)
    if (method === "POST" && seg.length === 1 && seg[0] === "projects") {
      return this.handleCreateProject(req, res, cors, caller);
    }
    // POST /projects/:id/messages
    if (
      method === "POST" &&
      seg.length === 3 &&
      seg[0] === "projects" &&
      seg[2] === "messages"
    ) {
      return this.handleMessages(
        req,
        res,
        cors,
        caller,
        decodeURIComponent(seg[1]),
      );
    }
    // POST /projects/:id/secrets   (admin+ in the project's team)
    if (
      method === "POST" &&
      seg.length === 3 &&
      seg[0] === "projects" &&
      seg[2] === "secrets"
    ) {
      return this.handleCreateSecret(
        req,
        res,
        cors,
        caller,
        decodeURIComponent(seg[1]),
      );
    }
    // GET /projects/:id/secrets    (member+ in the project's team)
    if (
      method === "GET" &&
      seg.length === 3 &&
      seg[0] === "projects" &&
      seg[2] === "secrets"
    ) {
      return this.handleListSecrets(res, cors, caller, decodeURIComponent(seg[1]));
    }
    // DELETE /projects/:id/secrets/:name   (admin+ in the project's team)
    if (
      method === "DELETE" &&
      seg.length === 4 &&
      seg[0] === "projects" &&
      seg[2] === "secrets"
    ) {
      return this.handleDeleteSecret(
        res,
        cors,
        caller,
        decodeURIComponent(seg[1]),
        decodeURIComponent(seg[3]),
      );
    }
    // POST /devices                (register a push token; member+)
    if (method === "POST" && seg.length === 1 && seg[0] === "devices") {
      return this.handleRegisterDevice(req, res, cors, caller);
    }
    // DELETE /devices/:token        (unregister; member+, own team)
    if (method === "DELETE" && seg.length === 2 && seg[0] === "devices") {
      return this.handleUnregisterDevice(
        res,
        cors,
        caller,
        decodeURIComponent(seg[1]),
      );
    }
    // POST /projects/:id/rename             (rename a project; member+)
    if (
      method === "POST" &&
      seg.length === 3 &&
      seg[0] === "projects" &&
      seg[2] === "rename"
    ) {
      return this.handleRenameProject(req, res, cors, caller, decodeURIComponent(seg[1]));
    }
    // GET /projects/:id/app                 (dev-server status; member+)
    if (
      method === "GET" &&
      seg.length === 3 &&
      seg[0] === "projects" &&
      seg[2] === "app"
    ) {
      return this.handleAppControl(
        req, res, cors, caller, decodeURIComponent(seg[1]), "status",
      );
    }
    // POST /projects/:id/app/:action        (start|stop the dev server; member+)
    if (
      method === "POST" &&
      seg.length === 4 &&
      seg[0] === "projects" &&
      seg[2] === "app"
    ) {
      return this.handleAppControl(
        req, res, cors, caller, decodeURIComponent(seg[1]), decodeURIComponent(seg[3]),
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
        caller,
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
      return this.handleInterrupt(res, cors, caller, decodeURIComponent(seg[1]));
    }
    // GET /runs/:runId/events?since=seq
    if (
      method === "GET" &&
      seg.length === 3 &&
      seg[0] === "runs" &&
      seg[2] === "events"
    ) {
      return this.handleEvents(res, cors, caller, decodeURIComponent(seg[1]), url);
    }

    sendError(res, cors, 404, "not found", "not_found");
  }

  /* ---- auth / authorization helpers ------------------------------------ */

  /**
   * Resolve the authenticated caller from a request, or `undefined` if neither
   * credential is present/valid. Precedence: the config ADMIN token (in the
   * `Authorization` header) → the DEFAULT team as an `owner` with `isAdmin: true`;
   * otherwise a CLIENT bearer token → its `{teamId, role, userId}`. A legacy
   * (pre-team) client token resolves to the default team as an owner (in
   * `verifyClientToken`), preserving single-ADMIN_TOKEN deployments.
   */
  private async resolveCaller(
    req: IncomingMessage,
    url: URL,
  ): Promise<Caller | undefined> {
    if (this.auth.requireAdmin(req.headers.authorization)) {
      return { teamId: DEFAULT_TEAM_ID, role: "owner", isAdmin: true };
    }
    const token = extractToken(req, url);
    if (token === undefined) return undefined;
    const id = await this.auth.verifyClientToken(token);
    if (id === null) return undefined;
    return {
      teamId: id.teamId,
      role: id.role,
      userId: id.userId,
      isAdmin: false,
    };
  }

  /**
   * Authorize a caller to act on a project at (at least) `minRole`. On success
   * returns the project's resolved team id; on failure it WRITES the error
   * response (404 unknown project · 403 wrong team · 403 insufficient role) and
   * returns `undefined`. The ADMIN token is scoped to the DEFAULT team here (it is
   * NOT a cross-team bypass for project actions — only for team management).
   */
  private async authorizeProject(
    res: ServerResponse,
    cors: OutgoingHeaders,
    caller: Caller,
    projectId: string,
    minRole: Role,
  ): Promise<string | undefined> {
    const team = await this.registry.projectTeamId(projectId);
    if (team === undefined) {
      sendError(res, cors, 404, "project not found", "not_found");
      return undefined;
    }
    if (team !== caller.teamId) {
      sendError(res, cors, 403, "project belongs to another team", "forbidden");
      return undefined;
    }
    if (!roleAtLeast(caller.role, minRole)) {
      sendError(res, cors, 403, `requires ${minRole} role`, "forbidden");
      return undefined;
    }
    return team;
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
      runnersOnline: this.hub.runnersOnline(),
    };
    sendJson(res, cors, 200, payload);
  }

  /** `POST /admin/enrollment-tokens` — mint a one-time runner enrollment token. */
  private async handleMintEnrollment(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
  ): Promise<void> {
    const body = await readJsonBody(req);
    const parsed = MintEnrollmentTokenInputSchema.safeParse(body);
    if (!parsed.success) return sendZodError(res, cors, parsed.error);
    // Backward-compatible admin path: scope the enrollment token to the DEFAULT
    // team (the ADMIN token owns it), so runners enrolled this way — and the
    // projects they announce — land in the default team.
    const payload = await this.auth.mintEnrollmentToken(
      DEFAULT_TEAM_ID,
      parsed.data.name,
    );
    sendJson(res, cors, 201, payload);
  }

  /** `POST /admin/client-tokens` — mint a durable client bearer token. */
  private async handleMintClient(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
  ): Promise<void> {
    const body = await readJsonBody(req);
    const parsed = MintClientTokenInputSchema.safeParse(body);
    if (!parsed.success) return sendZodError(res, cors, parsed.error);
    const payload = await this.auth.mintClientToken(parsed.data.label);
    sendJson(res, cors, 201, payload);
  }

  /**
   * Shared helper for the `/auth/google*` routes: check Google sign-in is
   * configured, read + verify the `{ idToken }` body, and return the verified
   * {@link GoogleIdentity} — or send the appropriate error and return `undefined`.
   */
  private async verifyGoogleFromBody(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
  ): Promise<{ identity: GoogleIdentity; body: Record<string, unknown> } | undefined> {
    if (this.config.googleClientIds.length === 0) {
      sendError(res, cors, 501, "google sign-in is not configured on this relay", "google_not_configured");
      return undefined;
    }
    const raw: unknown = await readJsonBody(req);
    const body: Record<string, unknown> =
      typeof raw === "object" && raw !== null && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
    const idToken = body.idToken;
    if (typeof idToken !== "string" || idToken.length === 0) {
      sendError(res, cors, 400, "body must include a string 'idToken'", "invalid_body");
      return undefined;
    }
    try {
      const identity = await verifyGoogleIdToken(idToken, this.config.googleClientIds);
      return { identity, body };
    } catch (err) {
      const code = err instanceof GoogleAuthError ? err.code : "google_auth_invalid";
      // Google being unreachable is a gateway (502) problem; a bad token is a 401.
      const status = code === "google_unreachable" ? 502 : 401;
      sendError(res, cors, status, (err as Error).message, code);
      return undefined;
    }
  }

  /**
   * `POST /auth/google` — sign in with a Google ID token (PUBLIC; the token is the
   * credential). Verifies it, then enforces the 2FA DEVICE PAIRING CODE (when enabled):
   * the body must also carry a `pairingCode` matching the one shown on the machine right
   * now. On success maps the identity to its own account (created on first sign-in) and
   * returns a durable CLIENT token scoped to that account. Used by the app.
   *
   * Two-step contract so the app can prompt only when needed:
   *   - no/empty `pairingCode` + pairing required → 401 `code:"pairing_required"`
   *     (the app then shows the "enter the code from your computer" screen and retries);
   *   - wrong/expired `pairingCode` → 401 `code:"pairing_invalid"`.
   */
  private async handleGoogleSignIn(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
  ): Promise<void> {
    const verified = await this.verifyGoogleFromBody(req, res, cors);
    if (verified === undefined) return;
    const { identity, body } = verified;

    if (this.config.requirePairingCode) {
      const pairingCode = typeof body.pairingCode === "string" ? body.pairingCode.trim() : "";
      if (pairingCode.length === 0) {
        sendError(
          res,
          cors,
          401,
          "a device pairing code is required — enter the code shown on your computer",
          "pairing_required",
        );
        return;
      }
      if (!this.pairing.verifyAndConsume(pairingCode)) {
        sendError(
          res,
          cors,
          401,
          "that pairing code is wrong or expired — check the code on your computer and try again",
          "pairing_invalid",
        );
        return;
      }
    }

    const result = await this.auth.googleSignIn(identity);
    sendJson(res, cors, 200, {
      token: result.token,
      kind: "client",
      teamId: result.teamId,
      expiresAt: result.expiresAt,
    });
  }

  /**
   * `POST /auth/google/enroll` — enroll a runner under a Google account. Returns a
   * one-time enrollment token scoped to the signed-in account's team. Used ONLY by the
   * MACHINE (the launcher/extension), which holds the admin token.
   *
   * REQUIRES THE ADMIN TOKEN (M1). The relay can't tell tunnel traffic from real loopback
   * (both arrive as 127.0.0.1), and the Cloudflare tunnel forwards every path — so without
   * this check, someone holding the owner's Gmail (but NOT at the PC) could POST a valid ID
   * token to `/auth/google/enroll` over the tunnel and mint an owner-team runner-enrollment
   * token with no pairing code. Gating on the admin token (which never leaves the machine)
   * closes that: the phone never enrolls, only the machine does. The ID token still selects
   * WHICH account's team the runner joins.
   */
  private async handleGoogleEnroll(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
  ): Promise<void> {
    if (!this.auth.requireAdmin(req.headers.authorization)) {
      sendError(res, cors, 401, "admin token required to enroll a runner", "unauthorized");
      return;
    }
    const verified = await this.verifyGoogleFromBody(req, res, cors);
    if (verified === undefined) return;
    const { identity } = verified;
    const result = await this.auth.googleEnroll(identity, identity.email);
    sendJson(res, cors, 201, {
      enrollmentToken: result.enrollmentToken,
      teamId: result.teamId,
      expiresAt: result.expiresAt,
    });
  }

  /**
   * `POST /admin/pairing-code` — the MACHINE's window into the current 2FA code so the
   * VS Code extension can DISPLAY it (polled over loopback; ADMIN-token guarded). Returns
   * `{ enabled:false }` when pairing is off (nothing to show). With `{ rotate:true }` it
   * forces a brand-new code (the "New code" button); otherwise it returns the current
   * valid code (minting one only if none/expired) so the on-screen code stays stable.
   */
  private async handlePairingCode(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
  ): Promise<void> {
    if (!this.config.requirePairingCode) {
      sendJson(res, cors, 200, { enabled: false });
      return;
    }
    const raw: unknown = await readJsonBody(req).catch(() => ({}));
    const rotate =
      typeof raw === "object" && raw !== null && (raw as Record<string, unknown>).rotate === true;
    const pc = rotate ? this.pairing.rotate() : this.pairing.getOrCreate();
    sendJson(res, cors, 200, {
      enabled: true,
      code: pc.code,
      expiresAt: pc.expiresAt,
      ttlMs: this.config.pairingTtlMs,
    });
  }

  /**
   * `POST /admin/teams` — bootstrap a brand-new team with an initial OWNER token.
   * ADMIN-token only (guarded in {@link route}). Returns 201 {@link TeamCreated}
   * (the owner token plaintext is surfaced exactly once).
   */
  private async handleBootstrapTeam(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
  ): Promise<void> {
    const body = await readJsonBody(req);
    const parsed = BootstrapTeamInputSchema.safeParse(body);
    if (!parsed.success) return sendZodError(res, cors, parsed.error);
    const result = await this.auth.bootstrapTeam({ name: parsed.data.name });
    const payload: TeamCreated = {
      teamId: result.teamId,
      ownerToken: result.ownerToken,
    };
    sendJson(res, cors, 201, payload);
  }

  /**
   * `POST /teams/:teamId/tokens` — mint a role-scoped client token in a team.
   * Caller must be owner/admin OF THAT TEAM (or the ADMIN token). Returns 201
   * {@link TokenResponse}.
   */
  private async handleMintTeamToken(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
    caller: Caller,
    teamId: string,
  ): Promise<void> {
    if (!(await this.canManageTeam(res, cors, caller, teamId, "admin"))) return;
    const body = await readJsonBody(req);
    const parsed = MintTeamTokenInputSchema.safeParse(body);
    if (!parsed.success) return sendZodError(res, cors, parsed.error);
    const payload: TokenResponse = await this.auth.mintTeamToken({
      teamId,
      role: parsed.data.role,
      label: parsed.data.label,
    });
    sendJson(res, cors, 201, payload);
  }

  /**
   * `POST /teams/:teamId/enrollment-tokens` — mint a team-scoped one-time runner
   * enrollment token. Caller must be admin+ OF THAT TEAM (or the ADMIN token).
   * Returns 201 {@link EnrollmentTokenResponse}.
   */
  private async handleMintTeamEnrollment(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
    caller: Caller,
    teamId: string,
  ): Promise<void> {
    if (!(await this.canManageTeam(res, cors, caller, teamId, "admin"))) return;
    const body = await readJsonBody(req);
    const parsed = MintEnrollmentTokenInputSchema.safeParse(body);
    if (!parsed.success) return sendZodError(res, cors, parsed.error);
    const payload: EnrollmentTokenResponse = await this.auth.mintEnrollmentToken(
      teamId,
      parsed.data.name,
    );
    sendJson(res, cors, 201, payload);
  }

  /**
   * Authorize a team-management action on `teamId`: the ADMIN token may manage
   * ANY team; otherwise the caller must belong to `teamId` at (at least)
   * `minRole`. The team must exist. On failure WRITES the error (404 unknown
   * team · 403 wrong team/role) and returns `false`.
   */
  private async canManageTeam(
    res: ServerResponse,
    cors: OutgoingHeaders,
    caller: Caller,
    teamId: string,
    minRole: Role,
  ): Promise<boolean> {
    if ((await this.auth.getTeam(teamId)) === undefined) {
      sendError(res, cors, 404, "team not found", "not_found");
      return false;
    }
    if (caller.isAdmin) return true;
    if (caller.teamId !== teamId || !roleAtLeast(caller.role, minRole)) {
      sendError(res, cors, 403, `requires ${minRole} role in the team`, "forbidden");
      return false;
    }
    return true;
  }

  /**
   * `GET /projects` — projects in the CALLER's team, each annotated with an
   * `online` flag. A default-team caller (incl. an ADMIN-minted token) also sees
   * legacy NULL-team projects, preserving the pre-team behaviour.
   */
  private async handleListProjects(
    res: ServerResponse,
    cors: OutgoingHeaders,
    caller: Caller,
  ): Promise<void> {
    const payload: ProjectListResponse = {
      projects: await this.registry.listProjectsByTeam(caller.teamId),
    };
    sendJson(res, cors, 200, payload);
  }

  /**
   * `GET /projects/:id` — one project (with presence), scoped to the caller's
   * team. An unknown project OR one in another team is 404 (existence is not
   * revealed across teams).
   */
  private async handleGetProject(
    res: ServerResponse,
    cors: OutgoingHeaders,
    caller: Caller,
    id: string,
  ): Promise<void> {
    const project = await this.registry.getProject(id);
    if (project === undefined || project.teamId !== caller.teamId) {
      return sendError(res, cors, 404, "project not found", "not_found");
    }
    sendJson(res, cors, 200, project);
  }

  /**
   * `POST /projects` — create (scaffold via the Setup Engine) or register (adopt
   * an existing dir) a project on one of the caller-team's online runners, then
   * respond 201 with the new {@link ProjectSummary}. Requires admin+ in the
   * caller's team (a structural change, like writing a secret). The chosen runner
   * inherits the project into the caller's team, so it appears in `GET /projects`.
   *
   * Errors from {@link Hub.createProject} surface via the shared HubError mapping:
   * `no_runner` → 503 (no runner online for the team on this instance),
   * `create_timeout` → 504, `create_rejected` → 502.
   */
  private async handleCreateProject(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
    caller: Caller,
  ): Promise<void> {
    // Structural action → admin+. The team is the caller's own, so no cross-team
    // check is needed (the project lands in caller.teamId by construction).
    if (!roleAtLeast(caller.role, "admin")) {
      return sendError(res, cors, 403, "requires admin role", "forbidden");
    }

    const body = await readJsonBody(req);
    const parsed = CreateOrRegisterProjectInputSchema.safeParse(body);
    if (!parsed.success) return sendZodError(res, cors, parsed.error);

    // The hub returns the relay-authoritative, presence-annotated summary (resolved
    // teamId + `online`) — the SAME shape GET /projects/:id returns.
    const project = await this.hub.createProject(caller.teamId, parsed.data);
    sendJson(res, cors, 201, project);
  }

  /**
   * `POST /projects/:id/messages` — send a command to the project's runner and
   * await its `command.accepted`. Responds 202 with the started run's id.
   */
  private async handleMessages(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
    caller: Caller,
    id: string,
  ): Promise<void> {
    // member+ AND the project must be in the caller's team (404/403 otherwise).
    if ((await this.authorizeProject(res, cors, caller, id, "member")) === undefined) {
      return;
    }

    const body = await readJsonBody(req);
    const parsed = CommandInputSchema.safeParse(body);
    if (!parsed.success) return sendZodError(res, cors, parsed.error);

    // Awaits the runner's ack (or a HubError: offline / timeout / rejected).
    const accepted: CommandAccepted = await this.hub.sendCommand(
      id,
      parsed.data,
    );
    // Remember the run→project binding for later interrupt-by-runId.
    this.runProject.set(accepted.runId, id);
    sendJson(res, cors, 202, accepted);
  }

  /* ---- project secrets -------------------------------------------------- */

  /**
   * `POST /projects/:id/secrets` — write (upsert) an encrypted project secret.
   * Requires admin+ in the project's team. The VALUE is encrypted at-rest
   * (`SecretsCrypto`) and NEVER returned or logged; the 201 response echoes only
   * the name.
   */
  private async handleCreateSecret(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
    caller: Caller,
    projectId: string,
  ): Promise<void> {
    if (
      (await this.authorizeProject(res, cors, caller, projectId, "admin")) ===
      undefined
    ) {
      return;
    }
    const body = await readJsonBody(req);
    const parsed = SecretInputSchema.safeParse(body);
    if (!parsed.success) return sendZodError(res, cors, parsed.error);

    // Encrypt server-side; only the ciphertext blob is ever persisted.
    const ciphertext = this.secrets.encrypt(parsed.data.value);
    await this.storage.createSecret({
      id: `secret_${randomBytes(12).toString("hex")}`,
      projectId,
      name: parsed.data.name,
      ciphertext,
      createdBy: caller.userId,
    });
    const payload: SecretCreatedResponse = { name: parsed.data.name };
    sendJson(res, cors, 201, payload);
  }

  /**
   * `GET /projects/:id/secrets` — list a project's secret NAMES + metadata (no
   * values, ever). Requires member+ in the project's team.
   */
  private async handleListSecrets(
    res: ServerResponse,
    cors: OutgoingHeaders,
    caller: Caller,
    projectId: string,
  ): Promise<void> {
    if (
      (await this.authorizeProject(res, cors, caller, projectId, "member")) ===
      undefined
    ) {
      return;
    }
    const payload: SecretListResponse = {
      secrets: await this.storage.listSecretsMeta(projectId),
    };
    sendJson(res, cors, 200, payload);
  }

  /**
   * `DELETE /projects/:id/secrets/:name` — remove a project secret. Requires
   * admin+ in the project's team. 404 when the named secret does not exist.
   */
  private async handleDeleteSecret(
    res: ServerResponse,
    cors: OutgoingHeaders,
    caller: Caller,
    projectId: string,
    name: string,
  ): Promise<void> {
    if (
      (await this.authorizeProject(res, cors, caller, projectId, "admin")) ===
      undefined
    ) {
      return;
    }
    const removed = await this.storage.deleteSecret(projectId, name);
    if (!removed) {
      return sendError(res, cors, 404, "secret not found", "not_found");
    }
    const ok: OkResponse = { ok: true };
    sendJson(res, cors, 200, ok);
  }

  /**
   * `POST /devices` — register (upsert) the caller's device push token under the
   * caller's team. Any authenticated caller (member+). The token is an opaque
   * routing handle used only to dispatch push notifications about the team's runs.
   */
  private async handleRegisterDevice(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
    caller: Caller,
  ): Promise<void> {
    const body = await readJsonBody(req);
    const parsed = DeviceRegisterInputSchema.safeParse(body);
    if (!parsed.success) return sendZodError(res, cors, parsed.error);

    // A token is a single physical device: reject a cross-team CLAIM of a token
    // already owned by another team (else team B could hijack team A's device —
    // silencing A's pushes AND leaking B's notifications onto A's lock screen).
    const existing = await this.storage.getDevice(parsed.data.token);
    if (
      existing !== undefined &&
      existing.teamId !== caller.teamId &&
      !caller.isAdmin
    ) {
      return sendError(
        res,
        cors,
        409,
        "device token already registered to another team",
        "conflict",
      );
    }

    await this.storage.registerDevice({
      token: parsed.data.token,
      teamId: caller.teamId,
      ...(caller.userId !== undefined ? { userId: caller.userId } : {}),
      ...(parsed.data.platform !== undefined
        ? { platform: parsed.data.platform }
        : {}),
      createdAt: new Date().toISOString(),
    });
    const ok: DeviceRegisteredResponse = { ok: true };
    sendJson(res, cors, 201, ok);
  }

  /**
   * `DELETE /devices/:token` — unregister a device token. Deletes ONLY a token in
   * the caller's own team. An unknown token AND a cross-team token return the
   * SAME idempotent `200 {ok:true}` no-op — so the response can't be used as an
   * existence oracle to probe whether a token is enrolled under another tenant.
   */
  private async handleUnregisterDevice(
    res: ServerResponse,
    cors: OutgoingHeaders,
    caller: Caller,
    token: string,
  ): Promise<void> {
    const device = await this.storage.getDevice(token);
    // Delete only when the token is the caller's own (or ADMIN); otherwise no-op.
    if (
      device !== undefined &&
      (device.teamId === caller.teamId || caller.isAdmin)
    ) {
      await this.storage.deleteDevice(token);
    }
    const ok: DeviceRegisteredResponse = { ok: true };
    sendJson(res, cors, 200, ok);
  }

  /**
   * `POST /runs/:runId/permissions/:requestId` — answer a pending permission
   * prompt. The PATH `requestId` is authoritative; a body `requestId`, if
   * present, must match it.
   */
  private async handlePermission(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
    caller: Caller,
    runId: string,
    requestId: string,
  ): Promise<void> {
    const body = await readJsonBody(req);
    const parsed = PermissionDecisionSchema.safeParse(body);
    if (!parsed.success) return sendZodError(res, cors, parsed.error);

    if (parsed.data.requestId !== requestId) {
      return sendError(
        res,
        cors,
        400,
        "requestId in body does not match the URL",
        "request_id_mismatch",
      );
    }

    // Resolve the owning project (+ verify the run) from the tracked request.
    const record = await this.permissions.getRequest(requestId);
    if (record === undefined || record.runId !== runId) {
      return sendError(
        res,
        cors,
        404,
        "permission request not found for this run",
        "not_found",
      );
    }

    // member+ AND the request's project must be in the caller's team.
    if (
      (await this.authorizeProject(res, cors, caller, record.projectId, "member")) ===
      undefined
    ) {
      return;
    }

    // Path requestId is authoritative — pass it through verbatim.
    await this.hub.decide(record.projectId, runId, {
      ...parsed.data,
      requestId,
    });

    const ok: OkResponse = { ok: true };
    sendJson(res, cors, 200, ok);
  }

  /** `POST /runs/:runId/interrupt` — abort the in-flight run. */
  /**
   * `POST /projects/:id/rename` — rename a project (a display‑name override that
   * survives the runner's announce). member+ AND the project in the caller's team.
   * Body `{ name }`; a blank name reverts to the runner‑announced name. Returns the
   * updated project summary.
   */
  private async handleRenameProject(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
    caller: Caller,
    projectId: string,
  ): Promise<void> {
    if (
      (await this.authorizeProject(res, cors, caller, projectId, "member")) ===
      undefined
    ) {
      return;
    }
    const body: unknown = await readJsonBody(req);
    const name =
      typeof body === "object" && body !== null && !Array.isArray(body)
        ? (body as Record<string, unknown>).name
        : undefined;
    if (typeof name !== "string") {
      return sendError(res, cors, 400, "body must include a string 'name'", "invalid_body");
    }
    // Bound the TRIMMED name by CODE POINTS (so a padded or emoji name isn't
    // wrongly rejected); a blank name is allowed and reverts to the runner name.
    if ([...name.trim()].length > 200) {
      return sendError(res, cors, 400, "name must be 200 characters or fewer", "invalid_body");
    }
    await this.registry.renameProject(projectId, name);
    const summary = await this.registry.getProject(projectId);
    if (summary === undefined) {
      return sendError(res, cors, 404, "project not found", "not_found");
    }
    sendJson(res, cors, 200, summary);
  }

  /**
   * `GET /projects/:id/app` (status) and `POST /projects/:id/app/start|stop` —
   * control the project's managed dev server via its runner. member+ AND the
   * project must be in the caller's team. Returns the runner's AppServerStatus.
   */
  private async handleAppControl(
    req: IncomingMessage,
    res: ServerResponse,
    cors: OutgoingHeaders,
    caller: Caller,
    projectId: string,
    action: string,
  ): Promise<void> {
    if (action !== "start" && action !== "stop" && action !== "status") {
      return sendError(res, cors, 404, `unknown app action '${action}'`, "not_found");
    }
    if (
      (await this.authorizeProject(res, cors, caller, projectId, "member")) ===
      undefined
    ) {
      return;
    }
    // SECURITY: the relay deliberately does NOT forward a client-supplied command.
    // `start` runs the project's REMEMBERED (or default `npm run dev`) command only,
    // so a client can't turn app-control into arbitrary shell execution that would
    // bypass the auto-mode risk gate. (The runner's loopback REST still accepts a
    // command for local use; see SEC-14.)
    const status = await this.hub.controlApp(projectId, action);
    sendJson(res, cors, 200, status);
  }

  private async handleInterrupt(
    res: ServerResponse,
    cors: OutgoingHeaders,
    caller: Caller,
    runId: string,
  ): Promise<void> {
    const projectId = await this.projectForRun(runId);
    if (projectId === undefined) {
      return sendError(res, cors, 404, "run not found", "not_found");
    }
    // member+ AND the run's project must be in the caller's team.
    if (
      (await this.authorizeProject(res, cors, caller, projectId, "member")) ===
      undefined
    ) {
      return;
    }
    await this.hub.interrupt(projectId, runId);
    const ok: OkResponse = { ok: true };
    sendJson(res, cors, 200, ok);
  }

  /** `GET /runs/:runId/events?since=seq` — replay stored events after `since`. */
  private async handleEvents(
    res: ServerResponse,
    cors: OutgoingHeaders,
    caller: Caller,
    runId: string,
    url: URL,
  ): Promise<void> {
    // Scope to the caller's team: if the run resolves to a project in ANOTHER
    // team, refuse (403). A truly-unknown run has no project to leak → empty page.
    const projectId = await this.projectForRun(runId);
    if (projectId !== undefined) {
      const team = await this.registry.projectTeamId(projectId);
      if (team !== undefined && team !== caller.teamId) {
        return sendError(res, cors, 403, "run belongs to another team", "forbidden");
      }
    }

    // `since` is exclusive ("seq > since"). Absent/negative => full log
    // (the store floors it to -1 so seq 0 is included).
    const raw = url.searchParams.get("since");
    let since = -1;
    if (raw !== null) {
      const n = Number(raw);
      if (Number.isFinite(n)) since = Math.floor(n);
    }
    const page: EventsPage = await this.eventstore.readRun(runId, since);
    sendJson(res, cors, 200, page);
  }

  /* ---- WebSocket -------------------------------------------------------- */

  /**
   * Authenticate + accept a `/ws` upgrade. The token comes from `?token=` or an
   * `Authorization: Bearer …` header. An unauthenticated upgrade is rejected with
   * a bare HTTP 401 before any socket is created.
   */
  async handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    const url = new URL(
      req.url ?? "/",
      `http://${req.headers.host ?? "localhost"}`,
    );
    // Throttle upgrade attempts per IP (token-in-query guessing) BEFORE auth.
    if (this.rateLimiter !== undefined) {
      const ip = clientIp(req, this.config.trustProxy, this.config.trustedProxyHops);
      if (!this.rateLimiter.check(`ws:${ip}`).allowed) {
        socket.write(
          "HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n",
        );
        socket.destroy();
        return;
      }
    }
    const caller = await this.resolveCaller(req, url);
    if (caller === undefined) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) =>
      this.onConnection(ws, caller),
    );
  }

  /**
   * Wire up one authenticated client socket. Every action is scoped to the
   * caller's team: the socket may only subscribe to / command / decide / interrupt
   * projects in `caller.teamId`. The WS channel has no error frame, so a cross-team
   * or otherwise-unauthorized frame is SILENTLY DROPPED.
   */
  private onConnection(ws: WebSocket, caller: Caller): void {
    // A stable per-socket id keys this client in the hub's subscriber index.
    const clientId = randomUUID();
    // The socket follows at most one project; this is its live unsubscribe.
    let unsubscribe: (() => void) | undefined;
    // The project this socket last subscribed to (routing target for its
    // command / interrupt frames, which don't carry a projectId themselves).
    let subscribedProjectId: string | undefined;

    /** `true` iff `projectId` exists and belongs to the caller's team. */
    const inCallerTeam = async (projectId: string): Promise<boolean> => {
      const team = await this.registry.projectTeamId(projectId);
      return team !== undefined && team === caller.teamId;
    };

    /** Handle one validated client frame. Async — hub/store calls are awaited. */
    const handleFrame = async (frame: WsClientFrame): Promise<void> => {
      switch (frame.type) {
        case "subscribe": {
          // Only subscribe to a project in the caller's team; otherwise drop.
          if (!(await inCallerTeam(frame.projectId))) return;
          subscribedProjectId = frame.projectId;
          unsubscribe = await this.subscribeSocket(ws, clientId, frame);
          return;
        }
        case "command": {
          if (subscribedProjectId === undefined) return; // must subscribe first
          const projectId = subscribedProjectId;
          // subscribedProjectId is already team-verified at subscribe time, but
          // re-check defensively (cheap) in case of any future reordering.
          if (!(await inCallerTeam(projectId))) return;
          const { type: _type, ...input } = frame; // CommandInput
          void this.hub
            .sendCommand(projectId, input)
            .then((accepted) => {
              this.runProject.set(accepted.runId, projectId);
            })
            .catch(() => {
              /* WS has no error frame; effects/errors surface as events */
            });
          return;
        }
        case "permission.decision": {
          const { type: _type, ...decision } = frame; // PermissionDecision
          const record = await this.permissions.getRequest(decision.requestId);
          if (record === undefined) return; // unknown request — ignore
          // Cross-team decisions are dropped.
          if (!(await inCallerTeam(record.projectId))) return;
          try {
            await this.hub.decide(record.projectId, record.runId, decision);
          } catch {
            /* project unknown / runner offline — nothing to report over WS */
          }
          return;
        }
        case "interrupt": {
          const projectId = subscribedProjectId;
          if (projectId === undefined) return;
          if (!(await inCallerTeam(projectId))) return;
          const runId = await this.eventstore.latestRunId(projectId);
          if (runId === undefined) return;
          try {
            await this.hub.interrupt(projectId, runId);
          } catch {
            /* project unknown / runner offline — ignore */
          }
          return;
        }
      }
    };

    ws.on("message", (data: RawData) => {
      let json: unknown;
      try {
        json = JSON.parse(data.toString());
      } catch {
        return; // ignore non-JSON frames
      }
      const parsed = WsClientFrameSchema.safeParse(json);
      if (!parsed.success) return; // ignore schema-invalid frames

      // Frame handling is async (awaits hub/store); it is best-effort, so a
      // rejection is swallowed rather than crashing the socket.
      void handleFrame(parsed.data).catch(() => {
        /* best-effort; per-frame errors are non-fatal to the connection */
      });
    });

    ws.on("close", () => {
      unsubscribe?.();
    });
    ws.on("error", () => {
      /* ignore; close handler cleans up */
    });
  }

  /**
   * Bind a socket to a project's live stream and push an immediate catch-up:
   * with a `since` cursor we replay that project's latest-run events after it;
   * without one we send just the most recent `status` so the client's status dot
   * is correct without flooding it with history.
   */
  private async subscribeSocket(
    ws: WebSocket,
    clientId: string,
    frame: SubscribeFrame,
  ): Promise<() => void> {
    const rawSend = (event: RunnerEvent): void => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
    };
    // BUFFER live events until the initial replay is flushed. The history read below
    // is async (real I/O on Postgres / multi-instance), so a live event could
    // otherwise be fanned out BEFORE the replay — the client would fold the high-seq
    // live event first and then skip the run's replayed low-seq events (its
    // idempotency guard), losing the run's start incl. a pending permission prompt.
    let buffered: RunnerEvent[] | null = [];
    const sendToClient = (event: RunnerEvent): void => {
      if (buffered !== null) buffered.push(event);
      else rawSend(event);
    };

    // Wire LIVE fan-out (re-subscribing transparently moves this client).
    const unsubscribe = this.hub.subscribeClient(
      frame.projectId,
      clientId,
      sendToClient,
    );

    // Immediate catch-up. With a `since` cursor, replay only what's newer. WITHOUT
    // one (a FRESH open — e.g. after an app restart), replay the whole latest run so
    // the client reconstructs the current conversation AND any PENDING permission
    // prompt — otherwise a paused run is invisible and unresolvable. The client
    // dedupes by (runId, seq), so this never double-counts. Bounded to one run.
    const page = await this.eventstore.latestRunPage(frame.projectId);
    if (page !== undefined) {
      if (frame.since !== undefined) {
        const since = frame.since;
        for (const event of page.events) {
          if (event.seq > since) rawSend(event);
        }
      } else {
        for (const event of page.events) rawSend(event);
      }
    }
    // Flush any live events that arrived during the read, IN ORDER, after the replay
    // (the client dedupes the overlap). Future live events send straight through.
    const pendingLive = buffered;
    buffered = null;
    for (const event of pendingLive) rawSend(event);

    return unsubscribe;
  }

  /* ---- internal helpers ------------------------------------------------- */

  /**
   * Resolve a run's owning project. Checks the in-memory cache first, then falls
   * back to the first stored event for that run (and caches the result).
   */
  private async projectForRun(runId: string): Promise<string | undefined> {
    const cached = this.runProject.get(runId);
    if (cached !== undefined) return cached;
    const projectId = (await this.eventstore.readRun(runId)).events[0]
      ?.projectId;
    if (projectId !== undefined) this.runProject.set(runId, projectId);
    return projectId;
  }
}

/** Factory mirror of `new ClientGateway(options)`. */
export function createClientGateway(options: ClientGatewayOptions): ClientGateway {
  return new ClientGateway(options);
}

/* -------------------------------------------------------------------------- */
/*  Free functions — HTTP plumbing                                            */
/* -------------------------------------------------------------------------- */

/** Outgoing header bag (the shape `res.writeHead` accepts). */
type OutgoingHeaders = Record<string, string>;

/** Max REST body we will buffer (1 MB) before rejecting with 400. */
const MAX_BODY_BYTES = 1_000_000;

/** Max bytes in a single client WS frame (matches the REST body cap). */
const MAX_WS_FRAME_BYTES = 1_000_000;

/**
 * Read + JSON-parse a request body. An empty body resolves to `{}` (so bodiless
 * POSTs validate cleanly). Oversized/malformed bodies throw a {@link BodyError}
 * (mapped to HTTP 400).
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

/**
 * Extract a bearer token from a request: prefer the `Authorization` header
 * (`Bearer <token>` or bare), fall back to a `?token=` query parameter. Returns
 * `undefined` when neither is present/non-empty.
 */
function extractToken(req: IncomingMessage, url: URL): string | undefined {
  const header = req.headers.authorization;
  if (typeof header === "string") {
    const stripped = stripBearer(header).trim();
    if (stripped.length > 0) return stripped;
  }
  const q = url.searchParams.get("token");
  if (q !== null && q.trim().length > 0) return q.trim();
  return undefined;
}

/** Strip a leading, case-insensitive `Bearer ` scheme from a header value. */
function stripBearer(value: string): string {
  const m = /^bearer\s+/i.exec(value);
  return m === null ? value : value.slice(m[0].length);
}

/**
 * CORS headers for a response. Two modes:
 *   - `allowOrigins` undefined → reflect the request Origin (or `*`) — the
 *     localhost-friendly dev default.
 *   - `allowOrigins` set → an ALLOWLIST: emit `Access-Control-Allow-Origin` only
 *     when the request Origin is on the list; otherwise omit it (a browser then
 *     blocks the cross-origin read). Non-browser clients (mobile, curl) don't
 *     enforce CORS and are unaffected either way.
 */
function corsHeaders(
  req: IncomingMessage,
  allowOrigins?: string[],
): OutgoingHeaders {
  const origin = req.headers.origin;
  const headers: OutgoingHeaders = {
    "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
    "access-control-allow-headers": "content-type,authorization",
    "access-control-max-age": "600",
    vary: "Origin",
  };
  if (allowOrigins === undefined) {
    headers["access-control-allow-origin"] =
      typeof origin === "string" ? origin : "*";
  } else if (typeof origin === "string" && allowOrigins.includes(origin)) {
    headers["access-control-allow-origin"] = origin;
  }
  return headers;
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

/** Map a {@link HubError} code to the HTTP status it should surface as. */
function hubStatus(code: string): number {
  switch (code) {
    case "project_unknown":
      return 404;
    case "runner_offline":
      return 503; // the owning runner is not currently connected
    case "command_timeout":
      return 504; // runner never acknowledged in time
    case "command_rejected":
      return 502; // runner replied but could not start the run
    case "send_failed":
      return 502;
    case "no_runner":
      return 503; // no online runner is available for the caller's team
    case "create_timeout":
      return 504; // runner never replied to the create in time
    case "create_rejected":
      return 502; // runner replied but could not create/register the project
    case "app_timeout":
      return 504; // runner never replied to the app-control request in time
    case "app_failed":
      return 502; // runner replied but the start/stop failed
    default:
      return 500;
  }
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
  if (err instanceof HubError) {
    return { httpStatus: hubStatus(err.code), error: err.message, code: err.code };
  }
  if (err instanceof AuthError) {
    return { httpStatus: 401, error: err.message, code: err.code };
  }
  return { httpStatus: 500, error: "internal server error", code: "internal" };
}

/** The most recent `status` event in a page's event list, if any. */

/**
 * Read `name` + `version` from the package's own package.json (for /health).
 * Walks up from this module's directory so it works from both the `src/` (tsx)
 * layout and the compiled `dist/src/` layout.
 */
function readPackageMeta(): { name: string; version: string } {
  const fallback = { name: "@rac/control-relay", version: "0.0.0" };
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
    if (parent === dir) break;
    dir = parent;
  }
  return fallback;
}
