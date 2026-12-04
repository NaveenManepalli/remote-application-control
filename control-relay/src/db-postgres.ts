/**
 * db-postgres.ts — the Postgres {@link StorageAdapter} implementation.
 *
 * A drop-in alternative to {@link SqliteStorage} for multi-instance
 * deployments, backed by a `pg` connection {@link Pool}. The schema MIRRORS the
 * SQLite one column-for-column (TEXT for hashes / ISO timestamps / JSON blobs so
 * the mapped record shapes are byte-identical; BIGINT for the event `seq`), and
 * the row → record mappers are SHARED with `db.ts` so both engines produce the
 * exact same {@link RunnerRecord} / {@link ProjectRecord} / … objects.
 *
 * Security invariant is unchanged: only sha-256 token hashes are stored, never
 * plaintext. All SQL is parameterized (`$1 … $n`).
 */

import { Pool } from "pg";

import {
  decodeEvents,
  hashToken,
  mapClientToken,
  mapDevice,
  mapEnrollment,
  mapPermissionRequest,
  mapProject,
  mapRunner,
  mapSecret,
  mapSecretMeta,
  mapTeam,
  mapUser,
  reqStr,
  DEFAULT_TEAM_ID,
  DEFAULT_TEAM_NAME,
  type ClientTokenRecord,
  type CreateClientTokenInput,
  type CreateEnrollmentTokenInput,
  type CreatePermissionRequestInput,
  type CreateSecretInput,
  type CreateTeamInput,
  type CreateUserInput,
  type DbRow,
  type DeviceRecord,
  type RegisterDeviceInput,
  type EnrollmentTokenRecord,
  type PermissionRequestRecord,
  type ProjectRecord,
  type RunnerRecord,
  type SecretCiphertext,
  type SecretMeta,
  type SecretRecord,
  type StorageAdapter,
  type TeamRecord,
  type UpsertProjectInput,
  type UpsertRunnerInput,
  type UserRecord,
} from "./db.js";
import type { PermissionBehavior, RunnerEvent, RunState } from "./protocol.js";

/** A bindable SQL parameter value for a `$n` placeholder. */
type Param = string | number | null;

/* -------------------------------------------------------------------------- */
/*  Schema — mirrors the SQLite schema in db.ts                               */
/* -------------------------------------------------------------------------- */

/**
 * DDL run by {@link PostgresStorage.init}. Idempotent (`IF NOT EXISTS`).
 * Column types mirror SQLite: TEXT for hashes / ISO timestamps / ISO strings /
 * JSON columns (so record shapes match exactly), BIGINT for the numeric event
 * `seq`. Indexes: `runners.token_hash`, `projects.runner_id`,
 * `events.project_id`; events PK is `(run_id, seq)`.
 *
 * The SQLite `projects → runners` FOREIGN KEY is intentionally omitted here: the
 * relay always writes the runner before its projects, and the durable RECORD
 * SHAPE — not the FK — is what the adapter contract guarantees.
 */
const SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS runners (
    id             TEXT PRIMARY KEY,
    name           TEXT NOT NULL,
    token_hash     TEXT NOT NULL,
    enrolled_at    TEXT NOT NULL,
    last_seen      TEXT,
    owner_instance TEXT,
    team_id        TEXT
  );
  -- Migrate a pre-team runners table (team scoping added after owner_instance).
  ALTER TABLE runners ADD COLUMN IF NOT EXISTS team_id TEXT;
  CREATE INDEX IF NOT EXISTS idx_runners_token_hash ON runners (token_hash);

  CREATE TABLE IF NOT EXISTS enrollment_tokens (
    token_hash  TEXT PRIMARY KEY,
    name        TEXT,
    created_at  TEXT NOT NULL,
    expires_at  TEXT,
    consumed_at TEXT,
    team_id     TEXT
  );
  ALTER TABLE enrollment_tokens ADD COLUMN IF NOT EXISTS team_id TEXT;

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
  ALTER TABLE users ADD COLUMN IF NOT EXISTS google_sub TEXT;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users (google_sub) WHERE google_sub IS NOT NULL;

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
  -- Migrate a pre-team client_tokens table BEFORE the index references team_id.
  ALTER TABLE client_tokens ADD COLUMN IF NOT EXISTS team_id TEXT;
  ALTER TABLE client_tokens ADD COLUMN IF NOT EXISTS role    TEXT;
  ALTER TABLE client_tokens ADD COLUMN IF NOT EXISTS user_id TEXT;
  CREATE INDEX IF NOT EXISTS idx_client_tokens_team ON client_tokens (team_id);

  CREATE TABLE IF NOT EXISTS projects (
    id          TEXT PRIMARY KEY,
    runner_id   TEXT NOT NULL,
    name        TEXT NOT NULL,
    path        TEXT NOT NULL,
    status      TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    last_run_id TEXT,
    team_id     TEXT
  );
  -- Migrate a pre-team projects table BEFORE the index references team_id.
  ALTER TABLE projects ADD COLUMN IF NOT EXISTS team_id TEXT;
  ALTER TABLE projects ADD COLUMN IF NOT EXISTS display_name TEXT;
  CREATE INDEX IF NOT EXISTS idx_projects_runner ON projects (runner_id);
  CREATE INDEX IF NOT EXISTS idx_projects_team ON projects (team_id);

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
    seq        BIGINT NOT NULL,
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
`;

/* -------------------------------------------------------------------------- */
/*  PostgresStorage                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Postgres-backed {@link StorageAdapter}.
 *
 * ```ts
 * const store = new PostgresStorage(config.databaseUrl);
 * await store.init();     // connects + creates schema (idempotent)
 * // …
 * await store.close();    // drains the pool
 * ```
 *
 * The constructor only builds the {@link Pool} (no I/O). {@link init} is where
 * the connection + schema creation happen — call it (and `await` it) once at
 * boot, matching the `createStorage()` → `await storage.init()` contract.
 */
export class PostgresStorage implements StorageAdapter {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString });
  }

  /* ---- low-level query helpers ---------------------------------------- */

  /** Run a query and return all rows (typed as generic {@link DbRow}s). */
  private async all(sql: string, params: Param[] = []): Promise<DbRow[]> {
    const res = await this.pool.query(sql, params);
    return res.rows as DbRow[];
  }

  /** Run a query and return the first row, or `undefined`. */
  private async one(sql: string, params: Param[] = []): Promise<DbRow | undefined> {
    const rows = await this.all(sql, params);
    return rows[0];
  }

  /* ---- schema ---------------------------------------------------------- */

  async init(): Promise<void> {
    // A multi-statement DDL string (no params) runs as a single simple-query
    // round trip and implicitly opens the first pooled connection.
    await this.pool.query(SCHEMA_DDL);
    // Auto-provision the default team so legacy tokens/projects (NULL team)
    // always have a home. Idempotent.
    await this.ensureDefaultTeam();
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  hashToken(token: string): string {
    return hashToken(token);
  }

  /* ---- teams ----------------------------------------------------------- */

  async createTeam(input: CreateTeamInput): Promise<TeamRecord> {
    const row = await this.one(
      `INSERT INTO teams (id, name, created_at) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name
       RETURNING *`,
      [input.id, input.name, new Date().toISOString()],
    );
    if (row === undefined) {
      throw new Error(`createTeam: team ${input.id} vanished after write`);
    }
    return mapTeam(row);
  }

  async getTeam(id: string): Promise<TeamRecord | undefined> {
    const row = await this.one(`SELECT * FROM teams WHERE id = $1`, [id]);
    return row === undefined ? undefined : mapTeam(row);
  }

  async deleteTeam(id: string): Promise<void> {
    await this.pool.query(`DELETE FROM teams WHERE id = $1`, [id]);
  }

  async ensureDefaultTeam(): Promise<TeamRecord> {
    await this.pool.query(
      `INSERT INTO teams (id, name, created_at) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO NOTHING`,
      [DEFAULT_TEAM_ID, DEFAULT_TEAM_NAME, new Date().toISOString()],
    );
    const team = await this.getTeam(DEFAULT_TEAM_ID);
    if (team === undefined) {
      throw new Error("ensureDefaultTeam: default team vanished after write");
    }
    return team;
  }

  /* ---- users ----------------------------------------------------------- */

  async createUser(input: CreateUserInput): Promise<UserRecord> {
    const row = await this.one(
      `INSERT INTO users (id, team_id, name, role, created_at, google_sub, email)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE SET
         team_id    = EXCLUDED.team_id,
         name       = EXCLUDED.name,
         role       = EXCLUDED.role,
         google_sub = COALESCE(EXCLUDED.google_sub, users.google_sub),
         email      = COALESCE(EXCLUDED.email, users.email)
       RETURNING *`,
      [
        input.id,
        input.teamId,
        input.name,
        input.role,
        new Date().toISOString(),
        input.googleSub ?? null,
        input.email ?? null,
      ],
    );
    if (row === undefined) {
      throw new Error(`createUser: user ${input.id} vanished after write`);
    }
    return mapUser(row);
  }

  async getUser(id: string): Promise<UserRecord | undefined> {
    const row = await this.one(`SELECT * FROM users WHERE id = $1`, [id]);
    return row === undefined ? undefined : mapUser(row);
  }

  async getUserByGoogleSub(googleSub: string): Promise<UserRecord | undefined> {
    const row = await this.one(`SELECT * FROM users WHERE google_sub = $1`, [googleSub]);
    return row === undefined ? undefined : mapUser(row);
  }

  async listUsers(teamId: string): Promise<UserRecord[]> {
    const rows = await this.all(
      `SELECT * FROM users WHERE team_id = $1 ORDER BY created_at ASC`,
      [teamId],
    );
    return rows.map(mapUser);
  }

  /* ---- runners --------------------------------------------------------- */

  async upsertRunner(input: UpsertRunnerInput): Promise<RunnerRecord> {
    // ON CONFLICT preserves owner_instance (not written here) + a NULL last_seen
    // never clobbers an existing one, mirroring the SQLite COALESCE upsert.
    const row = await this.one(
      `INSERT INTO runners (id, name, token_hash, enrolled_at, last_seen, team_id)
         VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE SET
         name       = EXCLUDED.name,
         token_hash = EXCLUDED.token_hash,
         last_seen  = COALESCE(EXCLUDED.last_seen, runners.last_seen),
         team_id    = COALESCE(EXCLUDED.team_id, runners.team_id)
       RETURNING *`,
      [
        input.id,
        input.name,
        input.tokenHash,
        input.enrolledAt,
        input.lastSeen ?? null,
        input.teamId ?? null,
      ],
    );
    if (row === undefined) {
      throw new Error(`upsertRunner: runner ${input.id} vanished after write`);
    }
    return mapRunner(row);
  }

  async getRunner(id: string): Promise<RunnerRecord | undefined> {
    const row = await this.one(`SELECT * FROM runners WHERE id = $1`, [id]);
    return row === undefined ? undefined : mapRunner(row);
  }

  async getRunnerByTokenHash(
    tokenHash: string,
  ): Promise<RunnerRecord | undefined> {
    const row = await this.one(
      `SELECT * FROM runners WHERE token_hash = $1`,
      [tokenHash],
    );
    return row === undefined ? undefined : mapRunner(row);
  }

  async setRunnerLastSeen(id: string, lastSeen: string): Promise<void> {
    await this.pool.query(
      `UPDATE runners SET last_seen = $2 WHERE id = $1`,
      [id, lastSeen],
    );
  }

  async setRunnerOwner(
    runnerId: string,
    instanceId: string | null,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE runners SET owner_instance = $2 WHERE id = $1`,
      [runnerId, instanceId],
    );
  }

  /* ---- enrollment tokens ---------------------------------------------- */

  async createEnrollmentToken(
    input: CreateEnrollmentTokenInput,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO enrollment_tokens (token_hash, name, created_at, expires_at, consumed_at, team_id)
       VALUES ($1, $2, $3, $4, NULL, $5)`,
      [
        input.tokenHash,
        input.name ?? null,
        input.createdAt,
        input.expiresAt ?? null,
        input.teamId ?? null,
      ],
    );
  }

  async consumeEnrollmentToken(
    tokenHash: string,
    nowMs: number,
  ): Promise<EnrollmentTokenRecord | undefined> {
    const nowIso = new Date(nowMs).toISOString();
    // Single atomic round trip: mark consumed IFF still unconsumed and unexpired.
    // expires_at is a canonical ISO-8601 UTC string, so a lexical `>` on TEXT is
    // equivalent to a chronological comparison against `nowIso`.
    const row = await this.one(
      `UPDATE enrollment_tokens
          SET consumed_at = $3
        WHERE token_hash = $1
          AND consumed_at IS NULL
          AND (expires_at IS NULL OR expires_at > $2)
        RETURNING *`,
      [tokenHash, nowIso, nowIso],
    );
    return row === undefined ? undefined : mapEnrollment(row);
  }

  /* ---- client tokens --------------------------------------------------- */

  async createClientToken(input: CreateClientTokenInput): Promise<void> {
    await this.pool.query(
      `INSERT INTO client_tokens
         (token_hash, label, created_at, expires_at, revoked_at, team_id, role, user_id)
       VALUES ($1, $2, $3, $4, NULL, $5, $6, $7)`,
      [
        input.tokenHash,
        input.label ?? null,
        input.createdAt,
        input.expiresAt ?? null,
        input.teamId ?? null,
        input.role ?? null,
        input.userId ?? null,
      ],
    );
  }

  async verifyClientToken(
    tokenHash: string,
    nowMs: number,
  ): Promise<ClientTokenRecord | undefined> {
    const nowIso = new Date(nowMs).toISOString();
    const row = await this.one(
      `SELECT * FROM client_tokens
        WHERE token_hash = $1
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > $2)`,
      [tokenHash, nowIso],
    );
    return row === undefined ? undefined : mapClientToken(row);
  }

  async revokeClientToken(tokenHash: string, nowMs: number): Promise<boolean> {
    const revokedAt = new Date(nowMs).toISOString();
    const res = await this.pool.query(
      `UPDATE client_tokens SET revoked_at = $2
        WHERE token_hash = $1 AND revoked_at IS NULL`,
      [tokenHash, revokedAt],
    );
    return (res.rowCount ?? 0) > 0;
  }

  /* ---- projects -------------------------------------------------------- */

  async upsertProject(input: UpsertProjectInput): Promise<ProjectRecord> {
    const row = await this.one(
      `INSERT INTO projects (id, runner_id, name, path, status, created_at, last_run_id, team_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE SET
         runner_id   = EXCLUDED.runner_id,
         name        = EXCLUDED.name,
         path        = EXCLUDED.path,
         status      = EXCLUDED.status,
         last_run_id = COALESCE(EXCLUDED.last_run_id, projects.last_run_id),
         team_id     = COALESCE(EXCLUDED.team_id, projects.team_id)
       RETURNING *`,
      [
        input.id,
        input.runnerId,
        input.name,
        input.path,
        input.status,
        input.createdAt,
        input.lastRunId ?? null,
        input.teamId ?? null,
      ],
    );
    if (row === undefined) {
      throw new Error(`upsertProject: project ${input.id} vanished after write`);
    }
    return mapProject(row);
  }

  async listProjects(): Promise<ProjectRecord[]> {
    const rows = await this.all(
      `SELECT * FROM projects ORDER BY created_at ASC`,
    );
    return rows.map(mapProject);
  }

  async listProjectsByRunner(runnerId: string): Promise<ProjectRecord[]> {
    const rows = await this.all(
      `SELECT * FROM projects WHERE runner_id = $1 ORDER BY created_at ASC`,
      [runnerId],
    );
    return rows.map(mapProject);
  }

  async listProjectsByTeam(teamId: string): Promise<ProjectRecord[]> {
    // The default team also owns legacy projects with a NULL team_id.
    const rows =
      teamId === DEFAULT_TEAM_ID
        ? await this.all(
            `SELECT * FROM projects WHERE team_id = $1 OR team_id IS NULL
             ORDER BY created_at ASC`,
            [teamId],
          )
        : await this.all(
            `SELECT * FROM projects WHERE team_id = $1 ORDER BY created_at ASC`,
            [teamId],
          );
    return rows.map(mapProject);
  }

  async getProject(id: string): Promise<ProjectRecord | undefined> {
    const row = await this.one(`SELECT * FROM projects WHERE id = $1`, [id]);
    return row === undefined ? undefined : mapProject(row);
  }

  async setProjectStatus(
    id: string,
    status: RunState,
    lastRunId?: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE projects
          SET status = $2, last_run_id = COALESCE($3, last_run_id)
        WHERE id = $1`,
      [id, status, lastRunId ?? null],
    );
  }

  async setProjectDisplayName(id: string, displayName?: string): Promise<void> {
    await this.pool.query(
      `UPDATE projects SET display_name = $2 WHERE id = $1`,
      [id, displayName ?? null],
    );
  }

  /* ---- events ---------------------------------------------------------- */

  async appendEvent(event: RunnerEvent): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO events (project_id, run_id, seq, ts, type, json)
         VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (run_id, seq) DO NOTHING`,
      [
        event.projectId,
        event.runId,
        event.seq,
        event.ts,
        event.type,
        JSON.stringify(event),
      ],
    );
    // `true` on a fresh insert, `false` on a duplicate (re-sent) event.
    return (res.rowCount ?? 0) > 0;
  }

  async readEvents(runId: string, sinceSeq = -1): Promise<RunnerEvent[]> {
    const rows = await this.all(
      `SELECT json FROM events
        WHERE run_id = $1 AND seq > $2
        ORDER BY seq ASC`,
      [runId, sinceSeq],
    );
    return decodeEvents(rows);
  }

  async readEventsByProject(
    projectId: string,
    limit?: number,
  ): Promise<RunnerEvent[]> {
    const rows =
      limit === undefined
        ? await this.all(
            `SELECT json FROM events WHERE project_id = $1
              ORDER BY run_id ASC, seq ASC`,
            [projectId],
          )
        : await this.all(
            `SELECT json FROM events WHERE project_id = $1
              ORDER BY run_id ASC, seq ASC LIMIT $2`,
            [projectId, limit],
          );
    return decodeEvents(rows);
  }

  /* ---- permission requests -------------------------------------------- */

  async createPermissionRequest(
    input: CreatePermissionRequestInput,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO permission_requests
         (request_id, run_id, project_id, tool_name, input_json, status, created_at, resolved_at, behavior)
       VALUES ($1, $2, $3, $4, $5, 'pending', $6, NULL, NULL)
       ON CONFLICT (request_id) DO NOTHING`,
      [
        input.requestId,
        input.runId,
        input.projectId,
        input.toolName,
        JSON.stringify(input.input),
        input.createdAt,
      ],
    );
  }

  async resolvePermissionRequest(
    requestId: string,
    behavior: PermissionBehavior,
    nowMs: number,
  ): Promise<PermissionRequestRecord | undefined> {
    const resolvedAt = new Date(nowMs).toISOString();
    // Only a pending → resolved transition writes; a re-resolve is a no-op and
    // simply returns the already-resolved record via the SELECT below.
    await this.pool.query(
      `UPDATE permission_requests
          SET status = 'resolved', behavior = $2, resolved_at = $3
        WHERE request_id = $1 AND status = 'pending'`,
      [requestId, behavior, resolvedAt],
    );
    return this.getPermissionRequest(requestId);
  }

  async getPermissionRequest(
    requestId: string,
  ): Promise<PermissionRequestRecord | undefined> {
    const row = await this.one(
      `SELECT * FROM permission_requests WHERE request_id = $1`,
      [requestId],
    );
    return row === undefined ? undefined : mapPermissionRequest(row);
  }

  async listPendingPermissionRequests(
    runId: string,
  ): Promise<PermissionRequestRecord[]> {
    const rows = await this.all(
      `SELECT * FROM permission_requests
       WHERE run_id = $1 AND status = 'pending' ORDER BY created_at ASC`,
      [runId],
    );
    return rows.map(mapPermissionRequest);
  }

  /* ---- secrets --------------------------------------------------------- */

  async createSecret(input: CreateSecretInput): Promise<SecretRecord> {
    const row = await this.one(
      `INSERT INTO secrets (id, project_id, name, ciphertext, created_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (project_id, name) DO UPDATE SET
         ciphertext = EXCLUDED.ciphertext,
         created_at = EXCLUDED.created_at,
         created_by = EXCLUDED.created_by
       RETURNING *`,
      [
        input.id,
        input.projectId,
        input.name,
        input.ciphertext,
        new Date().toISOString(),
        input.createdBy ?? null,
      ],
    );
    if (row === undefined) {
      throw new Error(
        `createSecret: secret ${input.projectId}/${input.name} vanished after write`,
      );
    }
    return mapSecret(row);
  }

  async listSecretsMeta(projectId: string): Promise<SecretMeta[]> {
    const rows = await this.all(
      `SELECT name, created_at, created_by FROM secrets
       WHERE project_id = $1 ORDER BY name ASC`,
      [projectId],
    );
    return rows.map(mapSecretMeta);
  }

  async getSecretsCiphertext(projectId: string): Promise<SecretCiphertext[]> {
    const rows = await this.all(
      `SELECT name, ciphertext FROM secrets
       WHERE project_id = $1 ORDER BY name ASC`,
      [projectId],
    );
    return rows.map((row) => ({
      name: reqStr(row.name),
      ciphertext: reqStr(row.ciphertext),
    }));
  }

  async deleteSecret(projectId: string, name: string): Promise<boolean> {
    const res = await this.pool.query(
      `DELETE FROM secrets WHERE project_id = $1 AND name = $2`,
      [projectId, name],
    );
    return (res.rowCount ?? 0) > 0;
  }

  /* ---- push devices ---------------------------------------------------- */

  async registerDevice(input: RegisterDeviceInput): Promise<void> {
    await this.pool.query(
      `INSERT INTO push_devices (token, team_id, user_id, platform, created_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (token) DO UPDATE SET
         team_id  = EXCLUDED.team_id,
         user_id  = EXCLUDED.user_id,
         platform = EXCLUDED.platform`,
      [
        input.token,
        input.teamId,
        input.userId ?? null,
        input.platform ?? null,
        input.createdAt,
      ],
    );
  }

  async listDevicesByTeam(teamId: string): Promise<DeviceRecord[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM push_devices WHERE team_id = $1`,
      [teamId],
    );
    return rows.map(mapDevice);
  }

  async getDevice(token: string): Promise<DeviceRecord | undefined> {
    const { rows } = await this.pool.query(
      `SELECT * FROM push_devices WHERE token = $1`,
      [token],
    );
    return rows[0] ? mapDevice(rows[0]) : undefined;
  }

  async deleteDevice(token: string): Promise<boolean> {
    const res = await this.pool.query(
      `DELETE FROM push_devices WHERE token = $1`,
      [token],
    );
    return (res.rowCount ?? 0) > 0;
  }
}
