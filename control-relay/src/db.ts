/**
 * db.ts — persistence for the Control Relay.
 *
 * Two layers:
 *   1. {@link StorageAdapter} — a storage-engine-agnostic, ASYNC interface
 *      covering every durable thing the relay needs: runners, tokens (enrollment
 *      + client), the project registry, the replayable event store, and pending
 *      permission requests. A Postgres backend ({@link PostgresStorage} in
 *      `db-postgres.ts`) implements this same interface and slots in with no
 *      change to the rest of the relay.
 *   2. {@link SqliteStorage} — the default implementation over Node's BUILT-IN
 *      `node:sqlite` (`DatabaseSync`). No native dependency; works on this Node
 *      behind only an experimental warning. Its calls are synchronous under the
 *      hood; the async surface just wraps the synchronous results.
 *
 * Every {@link StorageAdapter} method returns a `Promise` EXCEPT
 * {@link StorageAdapter.hashToken} which stays synchronous (a pure sha-256).
 *
 * Security invariant: TOKEN VALUES ARE NEVER STORED. Only their sha-256 hashes
 * live in the database ({@link hashToken}). A leaked DB therefore cannot be used
 * to impersonate a client or runner — the plaintext is unrecoverable.
 *
 * All SQL is parameterized (`?` placeholders) — no string interpolation of
 * caller data ever reaches a query.
 */

import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import {
  RunnerEventSchema,
  type PermissionBehavior,
  type RunnerEvent,
  type RunState,
} from "./protocol.js";

/* -------------------------------------------------------------------------- */
/*  Token helpers (values never persisted — only these hashes are)            */
/* -------------------------------------------------------------------------- */

/** sha-256 (hex) of a token's plaintext. The only form ever stored. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Mint a fresh opaque bearer token: `bytes` of CSPRNG entropy, base64url.
 * The relay returns this plaintext to the caller ONCE and stores only its
 * {@link hashToken}. Default 32 bytes = 256 bits.
 */
export function generateToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/* -------------------------------------------------------------------------- */
/*  Multi-tenancy constants                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Stable id of the auto-provisioned DEFAULT team. Every legacy artifact with no
 * explicit team — a pre-team client token, a project announced with no team —
 * resolves here, so the single-ADMIN_TOKEN world keeps working unchanged while
 * multi-team support is layered on top. Auto-created (idempotently) on init.
 */
export const DEFAULT_TEAM_ID = "team_default";

/** Display name given to the auto-provisioned {@link DEFAULT_TEAM_ID} team. */
export const DEFAULT_TEAM_NAME = "Default Team";

/* -------------------------------------------------------------------------- */
/*  Domain record types (relay-internal — distinct from the wire DTOs)        */
/* -------------------------------------------------------------------------- */

/** A runner that has enrolled and can hold a gateway connection. */
export interface RunnerRecord {
  id: string;
  name: string;
  /** sha-256 of the durable runner token issued at enroll time. */
  tokenHash: string;
  /** ISO-8601 first-enrolled timestamp. */
  enrolledAt: string;
  /** ISO-8601 of the last gateway activity, or `undefined` if never seen. */
  lastSeen?: string;
  /**
   * The relay INSTANCE that currently holds this runner's live gateway
   * connection (multi-instance ownership), or `null` when no instance owns it.
   * Recorded via {@link StorageAdapter.setRunnerOwner}; used later for
   * cross-instance command routing. `undefined` on records read before the
   * column existed / never owned.
   */
  ownerInstance?: string | null;
  /**
   * Owning team id, threaded from the (team-scoped) enrollment token at enroll
   * time. Nullable in the DB; `undefined` on a legacy runner enrolled before
   * team scoping — callers resolve `undefined` to {@link DEFAULT_TEAM_ID}. Drives
   * the team stamped onto the projects this runner announces.
   */
  teamId?: string;
}

/** A one-time runner-enrollment token (create → consume). */
export interface EnrollmentTokenRecord {
  tokenHash: string;
  name?: string;
  createdAt: string;
  /** ISO-8601 expiry; `undefined` = never expires. */
  expiresAt?: string;
  /** ISO-8601 when consumed; `undefined` = still unused. */
  consumedAt?: string;
  /**
   * Owning team id. Nullable in the DB; `undefined` on a legacy enrollment token
   * — callers resolve `undefined` to {@link DEFAULT_TEAM_ID}. Carried onto the
   * runner (and its projects) at consume time.
   */
  teamId?: string;
}

/** A durable client bearer token (create → verify → revoke). */
export interface ClientTokenRecord {
  tokenHash: string;
  label?: string;
  createdAt: string;
  /** ISO-8601 expiry; `undefined` = never expires. */
  expiresAt?: string;
  /** ISO-8601 when revoked; `undefined` = still valid. */
  revokedAt?: string;
  /**
   * Owning team id. Nullable in the DB; `undefined` on a legacy (pre-team) token
   * — callers resolve `undefined` to {@link DEFAULT_TEAM_ID}.
   */
  teamId?: string;
  /**
   * Role this token acts as within its team ("owner" | "admin" | "member" — see
   * `auth.ts`). `undefined` on a legacy token — callers resolve it to `owner`.
   */
  role?: string;
  /** Owning user id, when the token was minted for a specific user; else absent. */
  userId?: string;
}

/** A team — the top-level tenancy boundary that owns users, tokens + projects. */
export interface TeamRecord {
  id: string;
  name: string;
  createdAt: string;
}

/** A user within a team, carrying a {@link ClientTokenRecord.role}-style role. */
export interface UserRecord {
  id: string;
  teamId: string;
  name: string;
  /** "owner" | "admin" | "member" (see `auth.ts`); stored as free TEXT here. */
  role: string;
  createdAt: string;
  /** Google account subject id (`sub`), when this user signed in with Google. Stable per Google account. */
  googleSub?: string;
  /** The user's email from Google sign-in (informational; identity keys on `googleSub`). */
  email?: string;
}

/**
 * An at-rest ENCRYPTED project secret. `ciphertext` is a self-contained blob
 * from `SecretsCrypto.encrypt` (never plaintext). Unique per `(projectId, name)`.
 */
export interface SecretRecord {
  id: string;
  projectId: string;
  name: string;
  /** `SecretsCrypto` blob — decrypt server-side only, never log. */
  ciphertext: string;
  createdAt: string;
  /** User/token id that last wrote the secret, when known. */
  createdBy?: string;
}

/** Non-sensitive secret metadata (safe to return to clients — NO ciphertext). */
export interface SecretMeta {
  name: string;
  createdAt: string;
  createdBy?: string;
}

/** A secret's name + its encrypted blob — server-side injection use ONLY. */
export interface SecretCiphertext {
  name: string;
  ciphertext: string;
}

/** A project registry row, bound to the runner that announced it. */
export interface ProjectRecord {
  id: string;
  runnerId: string;
  name: string;
  path: string;
  status: RunState;
  createdAt: string;
  lastRunId?: string;
  /**
   * A user‑chosen DISPLAY name that overrides `name` on the wire. Set by a rename;
   * the runner's project announce updates `name` but never `displayName`, so a
   * rename sticks. `undefined` = show `name`.
   */
  displayName?: string;
  /**
   * Owning team id. Nullable in the DB; `undefined` on a project announced with
   * no team — callers resolve `undefined` to {@link DEFAULT_TEAM_ID}.
   */
  teamId?: string;
}

/** The lifecycle state of a permission request. */
export type PermissionRequestStatus = "pending" | "resolved";

/** A permission prompt awaiting (or holding) a client decision. */
export interface PermissionRequestRecord {
  requestId: string;
  runId: string;
  projectId: string;
  toolName: string;
  /** The tool input the agent proposed (opaque object). */
  input: Record<string, unknown>;
  status: PermissionRequestStatus;
  createdAt: string;
  resolvedAt?: string;
  behavior?: PermissionBehavior;
}

/* ---- Method input shapes ------------------------------------------------- */

export interface UpsertRunnerInput {
  id: string;
  name: string;
  tokenHash: string;
  enrolledAt: string;
  lastSeen?: string;
  /** Owning team; omit to leave NULL (resolves to {@link DEFAULT_TEAM_ID}). */
  teamId?: string;
}

export interface CreateEnrollmentTokenInput {
  tokenHash: string;
  name?: string;
  createdAt: string;
  expiresAt?: string;
  /** Owning team; omit to leave NULL (resolves to {@link DEFAULT_TEAM_ID}). */
  teamId?: string;
}

export interface CreateClientTokenInput {
  tokenHash: string;
  label?: string;
  createdAt: string;
  expiresAt?: string;
  /** Owning team; omit to leave NULL (resolves to {@link DEFAULT_TEAM_ID}). */
  teamId?: string;
  /** Role the token acts as ("owner" | "admin" | "member"). */
  role?: string;
  /** Owning user id, when minted for a specific user. */
  userId?: string;
}

export interface CreateTeamInput {
  id: string;
  name: string;
}

export interface CreateUserInput {
  id: string;
  teamId: string;
  name: string;
  /** "owner" | "admin" | "member". */
  role: string;
  /** Google `sub` to bind this user to a Google account (for sign-in lookups). */
  googleSub?: string;
  /** Email from Google sign-in (informational). */
  email?: string;
}

export interface CreateSecretInput {
  id: string;
  projectId: string;
  name: string;
  /** `SecretsCrypto` blob — already encrypted by the caller. */
  ciphertext: string;
  createdBy?: string;
}

export interface UpsertProjectInput {
  id: string;
  runnerId: string;
  name: string;
  path: string;
  status: RunState;
  createdAt: string;
  lastRunId?: string;
  /** Owning team; omit to leave NULL (resolves to {@link DEFAULT_TEAM_ID}). */
  teamId?: string;
}

export interface CreatePermissionRequestInput {
  requestId: string;
  runId: string;
  projectId: string;
  toolName: string;
  input: Record<string, unknown>;
  createdAt: string;
}

/** A registered push-notification target (a device's opaque push token). */
export interface RegisterDeviceInput {
  /** The device push token (e.g. an ExpoPushToken). Opaque; the primary key. */
  token: string;
  /** Team the device belongs to (whose projects it will be notified about). */
  teamId: string;
  /** Optional owning user. */
  userId?: string;
  /** Free-form platform tag (`ios` | `android` | …), informational. */
  platform?: string;
  createdAt: string;
}

/** A stored push-device row. */
export interface DeviceRecord {
  token: string;
  teamId: string;
  userId?: string;
  platform?: string;
  createdAt: string;
}

/* -------------------------------------------------------------------------- */
/*  StorageAdapter — the engine-agnostic (async) interface                    */
/* -------------------------------------------------------------------------- */

/**
 * Everything the relay persists, behind one interface so the backing store is
 * swappable (SQLite today; Postgres via {@link PostgresStorage}). Time-sensitive
 * checks take an explicit `nowMs` (epoch milliseconds) so behavior is
 * deterministic + testable.
 *
 * Every method is async (returns a `Promise`) EXCEPT {@link hashToken}, which is
 * a pure synchronous sha-256.
 */
export interface StorageAdapter {
  /** Create tables + indexes if absent. Idempotent; safe to call repeatedly. */
  init(): Promise<void>;
  /** Close the underlying connection. */
  close(): Promise<void>;

  /** sha-256 of a token's plaintext (the only stored form). SYNCHRONOUS. */
  hashToken(token: string): string;

  /* ---- teams ----------------------------------------------------------- */
  /** Create (or rename, on id conflict) a team. Returns the stored record. */
  createTeam(input: CreateTeamInput): Promise<TeamRecord>;
  getTeam(id: string): Promise<TeamRecord | undefined>;
  /** Delete a team by id (cascades to its users/tokens/projects). Used to clean up an orphan team from a lost first-sign-in race. */
  deleteTeam(id: string): Promise<void>;
  /**
   * Idempotently ensure the {@link DEFAULT_TEAM_ID} team exists. Safe to call on
   * every boot; returns the (existing or freshly created) default team record.
   */
  ensureDefaultTeam(): Promise<TeamRecord>;

  /* ---- users ----------------------------------------------------------- */
  /** Create (or overwrite, on id conflict) a user in a team. */
  createUser(input: CreateUserInput): Promise<UserRecord>;
  getUser(id: string): Promise<UserRecord | undefined>;
  /** Find a user by their Google `sub` (for Google sign-in), or `undefined`. */
  getUserByGoogleSub(googleSub: string): Promise<UserRecord | undefined>;
  listUsers(teamId: string): Promise<UserRecord[]>;

  /* ---- runners --------------------------------------------------------- */
  upsertRunner(input: UpsertRunnerInput): Promise<RunnerRecord>;
  getRunner(id: string): Promise<RunnerRecord | undefined>;
  /** Look a runner up by its durable token hash (the `hello` reconnect path). */
  getRunnerByTokenHash(tokenHash: string): Promise<RunnerRecord | undefined>;
  setRunnerLastSeen(id: string, lastSeen: string): Promise<void>;
  /**
   * Record WHICH relay instance currently holds this runner's live gateway
   * connection (or `null` to clear ownership on disconnect). Used later for
   * cross-instance command routing.
   */
  setRunnerOwner(runnerId: string, instanceId: string | null): Promise<void>;

  /* ---- enrollment tokens (one-time) ------------------------------------ */
  createEnrollmentToken(input: CreateEnrollmentTokenInput): Promise<void>;
  /**
   * Verify an enrollment token by hash and, if valid (exists, not consumed, not
   * expired at `nowMs`), atomically MARK it consumed and return its record.
   * Returns `undefined` for unknown / already-consumed / expired tokens.
   */
  consumeEnrollmentToken(
    tokenHash: string,
    nowMs: number,
  ): Promise<EnrollmentTokenRecord | undefined>;

  /* ---- client tokens --------------------------------------------------- */
  createClientToken(input: CreateClientTokenInput): Promise<void>;
  /**
   * Return the client-token record IFF it exists, is not revoked, and is not
   * expired at `nowMs`; otherwise `undefined`.
   */
  verifyClientToken(
    tokenHash: string,
    nowMs: number,
  ): Promise<ClientTokenRecord | undefined>;
  /** Revoke a client token. Returns `true` if a live token was revoked. */
  revokeClientToken(tokenHash: string, nowMs: number): Promise<boolean>;

  /* ---- projects -------------------------------------------------------- */
  upsertProject(input: UpsertProjectInput): Promise<ProjectRecord>;
  listProjects(): Promise<ProjectRecord[]>;
  listProjectsByRunner(runnerId: string): Promise<ProjectRecord[]>;
  /**
   * Projects owned by `teamId`. When `teamId` is {@link DEFAULT_TEAM_ID} this
   * ALSO includes legacy projects with a NULL team (they resolve to the default
   * team), so nothing is orphaned by the migration.
   */
  listProjectsByTeam(teamId: string): Promise<ProjectRecord[]>;
  getProject(id: string): Promise<ProjectRecord | undefined>;
  /** Update a project's status dot (and optionally its `lastRunId`). */
  setProjectStatus(
    id: string,
    status: RunState,
    lastRunId?: string,
  ): Promise<void>;
  /**
   * Set (or clear, with `undefined`/empty) a project's user‑chosen DISPLAY name.
   * A no‑op if `id` is unknown. Never touches the runner‑announced `name`.
   */
  setProjectDisplayName(id: string, displayName?: string): Promise<void>;

  /* ---- events (replayable store) --------------------------------------- */
  /**
   * Append one event. Idempotent on `(runId, seq)` — a re-sent event (e.g.
   * after a runner reconnect) is ignored rather than duplicated. Returns `true`
   * when a NEW row was inserted, `false` when it was a duplicate — so callers can
   * take a once-per-event side effect (e.g. a push notification) exactly once.
   */
  appendEvent(event: RunnerEvent): Promise<boolean>;
  /** Events for a run with `seq > sinceSeq`, ascending. `sinceSeq = -1` = all. */
  readEvents(runId: string, sinceSeq?: number): Promise<RunnerEvent[]>;
  /** All events for a project, ordered by `(runId, seq)`; optional cap. */
  readEventsByProject(
    projectId: string,
    limit?: number,
  ): Promise<RunnerEvent[]>;

  /* ---- permission requests --------------------------------------------- */
  createPermissionRequest(input: CreatePermissionRequestInput): Promise<void>;
  /**
   * Resolve a permission request. Only a `pending → resolved` transition
   * mutates the row (recording `behavior` + `resolvedAt`); a second call is a
   * no-op that simply returns the already-resolved record. Returns the current
   * record, or `undefined` if the `requestId` is unknown.
   */
  resolvePermissionRequest(
    requestId: string,
    behavior: PermissionBehavior,
    nowMs: number,
  ): Promise<PermissionRequestRecord | undefined>;
  getPermissionRequest(
    requestId: string,
  ): Promise<PermissionRequestRecord | undefined>;
  /**
   * All still-`pending` permission requests for a run, oldest first. Reads from
   * durable storage (NOT an in-memory index), so it stays correct after a relay
   * restart — the basis for terminating a dead runner's dangling prompts.
   */
  listPendingPermissionRequests(
    runId: string,
  ): Promise<PermissionRequestRecord[]>;

  /* ---- secrets (encrypted at rest) ------------------------------------- */
  /**
   * Upsert a project secret on `(projectId, name)`. `ciphertext` is stored
   * verbatim (already encrypted by the caller). Returns the stored record.
   */
  createSecret(input: CreateSecretInput): Promise<SecretRecord>;
  /** Non-sensitive metadata for a project's secrets (NO ciphertext), by name. */
  listSecretsMeta(projectId: string): Promise<SecretMeta[]>;
  /**
   * A project's secret names + ciphertext blobs. SERVER-SIDE ONLY (the relay
   * decrypts + injects these into a run's environment); never expose to clients.
   */
  getSecretsCiphertext(projectId: string): Promise<SecretCiphertext[]>;
  /** Delete a project secret by name. Returns `true` if a row was removed. */
  deleteSecret(projectId: string, name: string): Promise<boolean>;

  /* ---- push devices ---------------------------------------------------- */
  /** Register (upsert on token) a device push target for a team. */
  registerDevice(input: RegisterDeviceInput): Promise<void>;
  /** All devices registered for a team (dispatch fan-out target). */
  listDevicesByTeam(teamId: string): Promise<DeviceRecord[]>;
  /** Look up one device by its token (for team-scoped delete). */
  getDevice(token: string): Promise<DeviceRecord | undefined>;
  /** Delete a device by token. Returns `true` if a row was removed. */
  deleteDevice(token: string): Promise<boolean>;
}

/* -------------------------------------------------------------------------- */
/*  Row-value coercion + shared mappers (reused by the Postgres adapter)      */
/* -------------------------------------------------------------------------- */

/**
 * A generic DB row: column name → value. Both `node:sqlite`
 * (`string | number | bigint | null | Uint8Array`) and `pg`
 * (`string | number | null`) row values are a subset of `unknown`, so the
 * mappers below work over rows from either engine.
 */
export type DbRow = Record<string, unknown>;

/** A required TEXT column → string (empty string for an unexpected NULL). */
export function reqStr(v: unknown): string {
  if (typeof v === "string") return v;
  return v === null || v === undefined ? "" : String(v);
}

/** A nullable TEXT column → string | undefined. */
export function optStr(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  return typeof v === "string" ? v : String(v);
}

/** Bind an optional string as SQL NULL when absent (sqlite binding). */
function bindOpt(v: string | undefined): SQLInputValue {
  return v === undefined ? null : v;
}

export function mapRunner(row: DbRow): RunnerRecord {
  return {
    id: reqStr(row.id),
    name: reqStr(row.name),
    tokenHash: reqStr(row.token_hash),
    enrolledAt: reqStr(row.enrolled_at),
    lastSeen: optStr(row.last_seen),
    // NULL / absent owner → null (no instance currently owns the connection).
    ownerInstance: optStr(row.owner_instance) ?? null,
    // New column: absent/NULL on legacy rows → undefined (resolves to default).
    teamId: optStr(row.team_id),
  };
}

export function mapEnrollment(row: DbRow): EnrollmentTokenRecord {
  return {
    tokenHash: reqStr(row.token_hash),
    name: optStr(row.name),
    createdAt: reqStr(row.created_at),
    expiresAt: optStr(row.expires_at),
    consumedAt: optStr(row.consumed_at),
    // New column: absent/NULL on legacy rows → undefined (resolves to default).
    teamId: optStr(row.team_id),
  };
}

export function mapClientToken(row: DbRow): ClientTokenRecord {
  return {
    tokenHash: reqStr(row.token_hash),
    label: optStr(row.label),
    createdAt: reqStr(row.created_at),
    expiresAt: optStr(row.expires_at),
    revokedAt: optStr(row.revoked_at),
    // New columns: absent/NULL on legacy rows → undefined (resolved by callers).
    teamId: optStr(row.team_id),
    role: optStr(row.role),
    userId: optStr(row.user_id),
  };
}

export function mapTeam(row: DbRow): TeamRecord {
  return {
    id: reqStr(row.id),
    name: reqStr(row.name),
    createdAt: reqStr(row.created_at),
  };
}

export function mapUser(row: DbRow): UserRecord {
  return {
    id: reqStr(row.id),
    teamId: reqStr(row.team_id),
    name: reqStr(row.name),
    role: reqStr(row.role),
    createdAt: reqStr(row.created_at),
    googleSub: optStr(row.google_sub),
    email: optStr(row.email),
  };
}

export function mapSecret(row: DbRow): SecretRecord {
  return {
    id: reqStr(row.id),
    projectId: reqStr(row.project_id),
    name: reqStr(row.name),
    ciphertext: reqStr(row.ciphertext),
    createdAt: reqStr(row.created_at),
    createdBy: optStr(row.created_by),
  };
}

export function mapSecretMeta(row: DbRow): SecretMeta {
  return {
    name: reqStr(row.name),
    createdAt: reqStr(row.created_at),
    createdBy: optStr(row.created_by),
  };
}

export function mapDevice(row: DbRow): DeviceRecord {
  return {
    token: reqStr(row.token),
    teamId: reqStr(row.team_id),
    userId: optStr(row.user_id),
    platform: optStr(row.platform),
    createdAt: reqStr(row.created_at),
  };
}

export function mapProject(row: DbRow): ProjectRecord {
  return {
    id: reqStr(row.id),
    runnerId: reqStr(row.runner_id),
    name: reqStr(row.name),
    displayName: optStr(row.display_name),
    path: reqStr(row.path),
    // `status` is a free TEXT column; trust the writer (always a RunState).
    status: reqStr(row.status) as RunState,
    createdAt: reqStr(row.created_at),
    lastRunId: optStr(row.last_run_id),
    // New column: absent/NULL on legacy rows → undefined (resolves to default).
    teamId: optStr(row.team_id),
  };
}

export function mapPermissionRequest(row: DbRow): PermissionRequestRecord {
  const behavior = optStr(row.behavior);
  return {
    requestId: reqStr(row.request_id),
    runId: reqStr(row.run_id),
    projectId: reqStr(row.project_id),
    toolName: reqStr(row.tool_name),
    input: parseObject(reqStr(row.input_json)),
    status: reqStr(row.status) as PermissionRequestStatus,
    createdAt: reqStr(row.created_at),
    resolvedAt: optStr(row.resolved_at),
    behavior:
      behavior === "allow" || behavior === "deny" ? behavior : undefined,
  };
}

/**
 * Decode a set of `{ json }` rows back into validated {@link RunnerEvent}s.
 * A row that fails to parse (corrupt / older shape) is skipped rather than
 * throwing — replay stays best-effort so one bad row can't break catch-up.
 */
export function decodeEvents(rows: DbRow[]): RunnerEvent[] {
  const out: RunnerEvent[] = [];
  for (const row of rows) {
    const raw = optStr(row.json);
    if (raw === undefined) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const result = RunnerEventSchema.safeParse(parsed);
    if (result.success) out.push(result.data as RunnerEvent);
  }
  return out;
}

/** True when `expiresAt` (ISO) is set and at/after it by `nowMs`. */
function isExpired(expiresAt: string | undefined, nowMs: number): boolean {
  if (expiresAt === undefined) return false;
  const t = Date.parse(expiresAt);
  return Number.isFinite(t) && t <= nowMs;
}

/** Parse a stored JSON object column, defaulting to `{}` on any failure. */
function parseObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* fall through */
  }
  return {};
}

/* -------------------------------------------------------------------------- */
/*  SqliteStorage — the node:sqlite implementation                            */
/* -------------------------------------------------------------------------- */

/**
 * SQLite-backed {@link StorageAdapter} over `node:sqlite`.
 *
 * ```ts
 * const store = new SqliteStorage(config.dbPath);   // opens + creates schema
 * await store.createClientToken({ tokenHash: store.hashToken(t), createdAt });
 * // …
 * await store.close();
 * ```
 *
 * The constructor opens the DB and creates the schema SYNCHRONOUSLY (so a
 * directly-constructed `new SqliteStorage(":memory:")` is usable immediately in
 * tests). {@link init} re-runs the same idempotent schema creation, so the
 * `createStorage()` → `await storage.init()` boot path is also safe.
 *
 * Pass `":memory:"` as the path for an ephemeral in-process DB (tests).
 */
export class SqliteStorage implements StorageAdapter {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    // Ensure the parent directory exists for a file-backed DB.
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    // WAL improves concurrent read/write; foreign_keys enforces the runner
    // binding on projects. Both are no-ops / harmless for :memory:.
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.createSchema();
  }

  /* ---- schema ---------------------------------------------------------- */

  /**
   * Create tables + indexes if absent (synchronous). Each statement is
   * idempotent (IF NOT EXISTS). Indexes back the hot reads: events by run (PK)
   * + by project, projects by runner, perms by run/status.
   */
  private createSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runners (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        token_hash  TEXT NOT NULL,
        enrolled_at TEXT NOT NULL,
        last_seen   TEXT,
        owner_instance TEXT,
        team_id     TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_runners_token_hash ON runners (token_hash);

      CREATE TABLE IF NOT EXISTS enrollment_tokens (
        token_hash  TEXT PRIMARY KEY,
        name        TEXT,
        created_at  TEXT NOT NULL,
        expires_at  TEXT,
        consumed_at TEXT,
        team_id     TEXT
      );

      CREATE TABLE IF NOT EXISTS teams (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        id         TEXT PRIMARY KEY,
        team_id    TEXT NOT NULL,
        name       TEXT NOT NULL,
        role       TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (team_id) REFERENCES teams (id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_users_team ON users (team_id);

      CREATE TABLE IF NOT EXISTS client_tokens (
        token_hash TEXT PRIMARY KEY,
        label      TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT,
        revoked_at TEXT,
        team_id    TEXT,
        role       TEXT,
        user_id    TEXT
      );

      CREATE TABLE IF NOT EXISTS projects (
        id          TEXT PRIMARY KEY,
        runner_id   TEXT NOT NULL,
        name        TEXT NOT NULL,
        path        TEXT NOT NULL,
        status      TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        last_run_id TEXT,
        team_id     TEXT,
        FOREIGN KEY (runner_id) REFERENCES runners (id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_projects_runner ON projects (runner_id);

      CREATE TABLE IF NOT EXISTS secrets (
        id         TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name       TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        created_at TEXT NOT NULL,
        created_by TEXT,
        UNIQUE (project_id, name),
        FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_secrets_project ON secrets (project_id);

      CREATE TABLE IF NOT EXISTS push_devices (
        token      TEXT PRIMARY KEY,
        team_id    TEXT NOT NULL,
        user_id    TEXT,
        platform   TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_push_devices_team ON push_devices (team_id);

      CREATE TABLE IF NOT EXISTS events (
        project_id TEXT NOT NULL,
        run_id     TEXT NOT NULL,
        seq        INTEGER NOT NULL,
        ts         TEXT NOT NULL,
        type       TEXT NOT NULL,
        json       TEXT NOT NULL,
        PRIMARY KEY (run_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_events_project ON events (project_id, run_id, seq);

      CREATE TABLE IF NOT EXISTS permission_requests (
        request_id  TEXT PRIMARY KEY,
        run_id      TEXT NOT NULL,
        project_id  TEXT NOT NULL,
        tool_name   TEXT NOT NULL,
        input_json  TEXT NOT NULL,
        status      TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        resolved_at TEXT,
        behavior    TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_perms_run ON permission_requests (run_id);
      CREATE INDEX IF NOT EXISTS idx_perms_status ON permission_requests (status);
    `);
    // Migrate a pre-existing DB whose `runners` table predates owner_instance.
    this.ensureColumn("runners", "owner_instance", "owner_instance TEXT");
    // Migrate pre-team DBs: add the nullable team/role/user columns (no-op when
    // the CREATE TABLE above already produced them on a fresh DB).
    this.ensureColumn("client_tokens", "team_id", "team_id TEXT");
    this.ensureColumn("client_tokens", "role", "role TEXT");
    this.ensureColumn("client_tokens", "user_id", "user_id TEXT");
    this.ensureColumn("projects", "team_id", "team_id TEXT");
    // Google sign-in (P-B): bind a user to a Google account by `sub`.
    this.ensureColumn("users", "google_sub", "google_sub TEXT");
    this.ensureColumn("users", "email", "email TEXT");
    this.db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users (google_sub) WHERE google_sub IS NOT NULL;`,
    );
    // User-chosen display name (rename); overrides the announced name on the wire.
    this.ensureColumn("projects", "display_name", "display_name TEXT");
    // Team scoping for the runner enrollment path: the enrollment token carries a
    // team, threaded onto the runner (and its announced projects) at enroll time.
    this.ensureColumn("runners", "team_id", "team_id TEXT");
    this.ensureColumn("enrollment_tokens", "team_id", "team_id TEXT");
    // Team indexes are created HERE (not in the CREATE TABLE block above) because
    // they reference `team_id`, which the ensureColumn() calls just added to any
    // pre-team DB. Creating them earlier would fail on an upgraded DB whose
    // client_tokens/projects tables predate the column ("no such column: team_id").
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_client_tokens_team ON client_tokens (team_id);
      CREATE INDEX IF NOT EXISTS idx_projects_team ON projects (team_id);
    `);
    // Auto-provision the default team so legacy tokens/projects (NULL team)
    // always have a home. Synchronous + idempotent (INSERT OR IGNORE).
    this.db
      .prepare(
        `INSERT INTO teams (id, name, created_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(DEFAULT_TEAM_ID, DEFAULT_TEAM_NAME, new Date().toISOString());
  }

  /**
   * Idempotently add `column` to `table` if it is not already present. SQLite
   * has no `ADD COLUMN IF NOT EXISTS`, so we probe `PRAGMA table_info` first.
   * `table` / `column` / `ddl` are hardcoded constants (never caller data).
   */
  private ensureColumn(table: string, column: string, ddl: string): void {
    const cols = this.db
      .prepare(`PRAGMA table_info(${table})`)
      .all() as DbRow[];
    const present = cols.some((c) => reqStr(c.name) === column);
    if (!present) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    }
  }

  async init(): Promise<void> {
    this.createSchema();
  }

  async close(): Promise<void> {
    this.db.close();
  }

  hashToken(token: string): string {
    return hashToken(token);
  }

  /* ---- teams ----------------------------------------------------------- */

  async createTeam(input: CreateTeamInput): Promise<TeamRecord> {
    this.db
      .prepare(
        `INSERT INTO teams (id, name, created_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name`,
      )
      .run(input.id, input.name, new Date().toISOString());
    const team = await this.getTeam(input.id);
    if (team === undefined) {
      throw new Error(`createTeam: team ${input.id} vanished after write`);
    }
    return team;
  }

  async getTeam(id: string): Promise<TeamRecord | undefined> {
    const row = this.db
      .prepare(`SELECT * FROM teams WHERE id = ?`)
      .get(id) as DbRow | undefined;
    return row === undefined ? undefined : mapTeam(row);
  }

  async deleteTeam(id: string): Promise<void> {
    this.db.prepare(`DELETE FROM teams WHERE id = ?`).run(id);
  }

  async ensureDefaultTeam(): Promise<TeamRecord> {
    this.db
      .prepare(
        `INSERT INTO teams (id, name, created_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(DEFAULT_TEAM_ID, DEFAULT_TEAM_NAME, new Date().toISOString());
    const team = await this.getTeam(DEFAULT_TEAM_ID);
    if (team === undefined) {
      throw new Error("ensureDefaultTeam: default team vanished after write");
    }
    return team;
  }

  /* ---- users ----------------------------------------------------------- */

  async createUser(input: CreateUserInput): Promise<UserRecord> {
    this.db
      .prepare(
        `INSERT INTO users (id, team_id, name, role, created_at, google_sub, email)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           team_id    = excluded.team_id,
           name       = excluded.name,
           role       = excluded.role,
           google_sub = COALESCE(excluded.google_sub, users.google_sub),
           email      = COALESCE(excluded.email, users.email)`,
      )
      .run(
        input.id,
        input.teamId,
        input.name,
        input.role,
        new Date().toISOString(),
        bindOpt(input.googleSub),
        bindOpt(input.email),
      );
    const user = await this.getUser(input.id);
    if (user === undefined) {
      throw new Error(`createUser: user ${input.id} vanished after write`);
    }
    return user;
  }

  async getUser(id: string): Promise<UserRecord | undefined> {
    const row = this.db
      .prepare(`SELECT * FROM users WHERE id = ?`)
      .get(id) as DbRow | undefined;
    return row === undefined ? undefined : mapUser(row);
  }

  async getUserByGoogleSub(googleSub: string): Promise<UserRecord | undefined> {
    const row = this.db
      .prepare(`SELECT * FROM users WHERE google_sub = ?`)
      .get(googleSub) as DbRow | undefined;
    return row === undefined ? undefined : mapUser(row);
  }

  async listUsers(teamId: string): Promise<UserRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM users WHERE team_id = ? ORDER BY created_at ASC`,
      )
      .all(teamId) as DbRow[];
    return rows.map(mapUser);
  }

  /* ---- runners --------------------------------------------------------- */

  async upsertRunner(input: UpsertRunnerInput): Promise<RunnerRecord> {
    this.db
      .prepare(
        `INSERT INTO runners (id, name, token_hash, enrolled_at, last_seen, team_id)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name       = excluded.name,
           token_hash = excluded.token_hash,
           last_seen  = COALESCE(excluded.last_seen, runners.last_seen),
           team_id    = COALESCE(excluded.team_id, runners.team_id)`,
      )
      .run(
        input.id,
        input.name,
        input.tokenHash,
        input.enrolledAt,
        bindOpt(input.lastSeen),
        bindOpt(input.teamId),
      );
    // Re-select so the returned record reflects the merged row.
    const row = await this.getRunner(input.id);
    if (row === undefined) {
      // Should be unreachable — we just inserted it.
      throw new Error(`upsertRunner: runner ${input.id} vanished after write`);
    }
    return row;
  }

  async getRunner(id: string): Promise<RunnerRecord | undefined> {
    const row = this.db
      .prepare(`SELECT * FROM runners WHERE id = ?`)
      .get(id) as DbRow | undefined;
    return row === undefined ? undefined : mapRunner(row);
  }

  async getRunnerByTokenHash(
    tokenHash: string,
  ): Promise<RunnerRecord | undefined> {
    const row = this.db
      .prepare(`SELECT * FROM runners WHERE token_hash = ?`)
      .get(tokenHash) as DbRow | undefined;
    return row === undefined ? undefined : mapRunner(row);
  }

  async setRunnerLastSeen(id: string, lastSeen: string): Promise<void> {
    this.db
      .prepare(`UPDATE runners SET last_seen = ? WHERE id = ?`)
      .run(lastSeen, id);
  }

  async setRunnerOwner(
    runnerId: string,
    instanceId: string | null,
  ): Promise<void> {
    this.db
      .prepare(`UPDATE runners SET owner_instance = ? WHERE id = ?`)
      .run(instanceId, runnerId);
  }

  /* ---- enrollment tokens ---------------------------------------------- */

  async createEnrollmentToken(
    input: CreateEnrollmentTokenInput,
  ): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO enrollment_tokens (token_hash, name, created_at, expires_at, consumed_at, team_id)
         VALUES (?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        input.tokenHash,
        bindOpt(input.name),
        input.createdAt,
        bindOpt(input.expiresAt),
        bindOpt(input.teamId),
      );
  }

  async consumeEnrollmentToken(
    tokenHash: string,
    nowMs: number,
  ): Promise<EnrollmentTokenRecord | undefined> {
    const row = this.db
      .prepare(`SELECT * FROM enrollment_tokens WHERE token_hash = ?`)
      .get(tokenHash) as DbRow | undefined;
    if (row === undefined) return undefined;

    const rec = mapEnrollment(row);
    if (rec.consumedAt !== undefined) return undefined; // already used
    if (isExpired(rec.expiresAt, nowMs)) return undefined; // past its window

    const consumedAt = new Date(nowMs).toISOString();
    // Conditional UPDATE guards against a double-consume race.
    const res = this.db
      .prepare(
        `UPDATE enrollment_tokens SET consumed_at = ?
         WHERE token_hash = ? AND consumed_at IS NULL`,
      )
      .run(consumedAt, tokenHash);
    if (Number(res.changes) === 0) return undefined; // lost the race

    return { ...rec, consumedAt };
  }

  /* ---- client tokens --------------------------------------------------- */

  async createClientToken(input: CreateClientTokenInput): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO client_tokens
           (token_hash, label, created_at, expires_at, revoked_at, team_id, role, user_id)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        input.tokenHash,
        bindOpt(input.label),
        input.createdAt,
        bindOpt(input.expiresAt),
        bindOpt(input.teamId),
        bindOpt(input.role),
        bindOpt(input.userId),
      );
  }

  async verifyClientToken(
    tokenHash: string,
    nowMs: number,
  ): Promise<ClientTokenRecord | undefined> {
    const row = this.db
      .prepare(`SELECT * FROM client_tokens WHERE token_hash = ?`)
      .get(tokenHash) as DbRow | undefined;
    if (row === undefined) return undefined;

    const rec = mapClientToken(row);
    if (rec.revokedAt !== undefined) return undefined; // revoked
    if (isExpired(rec.expiresAt, nowMs)) return undefined; // expired
    return rec;
  }

  async revokeClientToken(tokenHash: string, nowMs: number): Promise<boolean> {
    const revokedAt = new Date(nowMs).toISOString();
    const res = this.db
      .prepare(
        `UPDATE client_tokens SET revoked_at = ?
         WHERE token_hash = ? AND revoked_at IS NULL`,
      )
      .run(revokedAt, tokenHash);
    return Number(res.changes) > 0;
  }

  /* ---- projects -------------------------------------------------------- */

  async upsertProject(input: UpsertProjectInput): Promise<ProjectRecord> {
    this.db
      .prepare(
        `INSERT INTO projects (id, runner_id, name, path, status, created_at, last_run_id, team_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           runner_id   = excluded.runner_id,
           name        = excluded.name,
           path        = excluded.path,
           status      = excluded.status,
           last_run_id = COALESCE(excluded.last_run_id, projects.last_run_id),
           team_id     = COALESCE(excluded.team_id, projects.team_id)`,
      )
      .run(
        input.id,
        input.runnerId,
        input.name,
        input.path,
        input.status,
        input.createdAt,
        bindOpt(input.lastRunId),
        bindOpt(input.teamId),
      );
    const row = await this.getProject(input.id);
    if (row === undefined) {
      throw new Error(`upsertProject: project ${input.id} vanished after write`);
    }
    return row;
  }

  async listProjects(): Promise<ProjectRecord[]> {
    const rows = this.db
      .prepare(`SELECT * FROM projects ORDER BY created_at ASC`)
      .all() as DbRow[];
    return rows.map(mapProject);
  }

  async listProjectsByRunner(runnerId: string): Promise<ProjectRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM projects WHERE runner_id = ? ORDER BY created_at ASC`,
      )
      .all(runnerId) as DbRow[];
    return rows.map(mapProject);
  }

  async listProjectsByTeam(teamId: string): Promise<ProjectRecord[]> {
    // The default team also owns legacy projects with a NULL team_id.
    const rows =
      teamId === DEFAULT_TEAM_ID
        ? (this.db
            .prepare(
              `SELECT * FROM projects WHERE team_id = ? OR team_id IS NULL
               ORDER BY created_at ASC`,
            )
            .all(teamId) as DbRow[])
        : (this.db
            .prepare(
              `SELECT * FROM projects WHERE team_id = ? ORDER BY created_at ASC`,
            )
            .all(teamId) as DbRow[]);
    return rows.map(mapProject);
  }

  async getProject(id: string): Promise<ProjectRecord | undefined> {
    const row = this.db
      .prepare(`SELECT * FROM projects WHERE id = ?`)
      .get(id) as DbRow | undefined;
    return row === undefined ? undefined : mapProject(row);
  }

  async setProjectStatus(
    id: string,
    status: RunState,
    lastRunId?: string,
  ): Promise<void> {
    this.db
      .prepare(
        `UPDATE projects SET status = ?, last_run_id = COALESCE(?, last_run_id)
         WHERE id = ?`,
      )
      .run(status, bindOpt(lastRunId), id);
  }

  async setProjectDisplayName(id: string, displayName?: string): Promise<void> {
    this.db
      .prepare(`UPDATE projects SET display_name = ? WHERE id = ?`)
      .run(bindOpt(displayName), id);
  }

  /* ---- events ---------------------------------------------------------- */

  async appendEvent(event: RunnerEvent): Promise<boolean> {
    const res = this.db
      .prepare(
        `INSERT INTO events (project_id, run_id, seq, ts, type, json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id, seq) DO NOTHING`,
      )
      .run(
        event.projectId,
        event.runId,
        event.seq,
        event.ts,
        event.type,
        JSON.stringify(event),
      );
    // `true` when a NEW row was inserted; `false` when the (runId,seq) already
    // existed (a re-sent event). Lets the hub notify exactly once per event.
    return Number(res.changes) > 0;
  }

  async readEvents(runId: string, sinceSeq = -1): Promise<RunnerEvent[]> {
    const rows = this.db
      .prepare(
        `SELECT json FROM events WHERE run_id = ? AND seq > ? ORDER BY seq ASC`,
      )
      .all(runId, sinceSeq) as DbRow[];
    return decodeEvents(rows);
  }

  async readEventsByProject(
    projectId: string,
    limit?: number,
  ): Promise<RunnerEvent[]> {
    const rows =
      limit === undefined
        ? (this.db
            .prepare(
              `SELECT json FROM events WHERE project_id = ?
               ORDER BY run_id ASC, seq ASC`,
            )
            .all(projectId) as DbRow[])
        : (this.db
            .prepare(
              `SELECT json FROM events WHERE project_id = ?
               ORDER BY run_id ASC, seq ASC LIMIT ?`,
            )
            .all(projectId, limit) as DbRow[]);
    return decodeEvents(rows);
  }

  /* ---- permission requests -------------------------------------------- */

  async createPermissionRequest(
    input: CreatePermissionRequestInput,
  ): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO permission_requests
           (request_id, run_id, project_id, tool_name, input_json, status, created_at, resolved_at, behavior)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, NULL)
         ON CONFLICT(request_id) DO NOTHING`,
      )
      .run(
        input.requestId,
        input.runId,
        input.projectId,
        input.toolName,
        JSON.stringify(input.input),
        input.createdAt,
      );
  }

  async resolvePermissionRequest(
    requestId: string,
    behavior: PermissionBehavior,
    nowMs: number,
  ): Promise<PermissionRequestRecord | undefined> {
    const resolvedAt = new Date(nowMs).toISOString();
    // Only a pending → resolved transition writes; a re-resolve is a no-op here
    // and simply returns the already-resolved record below.
    this.db
      .prepare(
        `UPDATE permission_requests
           SET status = 'resolved', behavior = ?, resolved_at = ?
         WHERE request_id = ? AND status = 'pending'`,
      )
      .run(behavior, resolvedAt, requestId);
    return this.getPermissionRequest(requestId);
  }

  async getPermissionRequest(
    requestId: string,
  ): Promise<PermissionRequestRecord | undefined> {
    const row = this.db
      .prepare(`SELECT * FROM permission_requests WHERE request_id = ?`)
      .get(requestId) as DbRow | undefined;
    return row === undefined ? undefined : mapPermissionRequest(row);
  }

  async listPendingPermissionRequests(
    runId: string,
  ): Promise<PermissionRequestRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM permission_requests
         WHERE run_id = ? AND status = 'pending' ORDER BY created_at ASC`,
      )
      .all(runId) as DbRow[];
    return rows.map(mapPermissionRequest);
  }

  /* ---- secrets --------------------------------------------------------- */

  async createSecret(input: CreateSecretInput): Promise<SecretRecord> {
    // Upsert on (project_id, name): re-writing a secret keeps the row's id but
    // refreshes ciphertext / created_by / created_at.
    this.db
      .prepare(
        `INSERT INTO secrets (id, project_id, name, ciphertext, created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, name) DO UPDATE SET
           ciphertext = excluded.ciphertext,
           created_at = excluded.created_at,
           created_by = excluded.created_by`,
      )
      .run(
        input.id,
        input.projectId,
        input.name,
        input.ciphertext,
        new Date().toISOString(),
        bindOpt(input.createdBy),
      );
    const rec = this.db
      .prepare(`SELECT * FROM secrets WHERE project_id = ? AND name = ?`)
      .get(input.projectId, input.name) as DbRow | undefined;
    if (rec === undefined) {
      throw new Error(
        `createSecret: secret ${input.projectId}/${input.name} vanished after write`,
      );
    }
    return mapSecret(rec);
  }

  async listSecretsMeta(projectId: string): Promise<SecretMeta[]> {
    const rows = this.db
      .prepare(
        `SELECT name, created_at, created_by FROM secrets
         WHERE project_id = ? ORDER BY name ASC`,
      )
      .all(projectId) as DbRow[];
    return rows.map(mapSecretMeta);
  }

  async getSecretsCiphertext(projectId: string): Promise<SecretCiphertext[]> {
    const rows = this.db
      .prepare(
        `SELECT name, ciphertext FROM secrets
         WHERE project_id = ? ORDER BY name ASC`,
      )
      .all(projectId) as DbRow[];
    return rows.map((row) => ({
      name: reqStr(row.name),
      ciphertext: reqStr(row.ciphertext),
    }));
  }

  async deleteSecret(projectId: string, name: string): Promise<boolean> {
    const res = this.db
      .prepare(`DELETE FROM secrets WHERE project_id = ? AND name = ?`)
      .run(projectId, name);
    return Number(res.changes) > 0;
  }

  /* ---- push devices ---------------------------------------------------- */

  async registerDevice(input: RegisterDeviceInput): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO push_devices (token, team_id, user_id, platform, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(token) DO UPDATE SET
           team_id  = excluded.team_id,
           user_id  = excluded.user_id,
           platform = excluded.platform`,
      )
      .run(
        input.token,
        input.teamId,
        input.userId ?? null,
        input.platform ?? null,
        input.createdAt,
      );
  }

  async listDevicesByTeam(teamId: string): Promise<DeviceRecord[]> {
    const rows = this.db
      .prepare(`SELECT * FROM push_devices WHERE team_id = ?`)
      .all(teamId) as DbRow[];
    return rows.map(mapDevice);
  }

  async getDevice(token: string): Promise<DeviceRecord | undefined> {
    const row = this.db
      .prepare(`SELECT * FROM push_devices WHERE token = ?`)
      .get(token) as DbRow | undefined;
    return row ? mapDevice(row) : undefined;
  }

  async deleteDevice(token: string): Promise<boolean> {
    const res = this.db
      .prepare(`DELETE FROM push_devices WHERE token = ?`)
      .run(token);
    return Number(res.changes) > 0;
  }
}
