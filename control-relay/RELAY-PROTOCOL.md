# Control Relay — Wire Protocol (v1)

> **Phase 3 of *Remote Application Control*.** The Control Relay is the cloud
> broker between **clients** (mobile app / web dashboard) and **agent runners**
> (Phase 2). It holds no model logic — it authenticates peers, keeps a project
> registry, stores a replayable event log, relays permission prompts, and fans
> events out to subscribers.
>
> **Builds on the Agent Runner contract.** The relay speaks the *same* event
> envelope and the *same* client frames as
> [`agent-runner/PROTOCOL.md`](../agent-runner/PROTOCOL.md). Read that first —
> this document only adds the pieces the relay introduces: **auth**, the
> **runner-gateway** (runner dials out), and SQLite-backed persistence. Where the
> two overlap, the shapes are byte-for-byte compatible so a client written
> against the runner works against the relay unchanged.
>
> The machine-readable source of truth is [`src/protocol.ts`](./src/protocol.ts):
> every shape below is a zod schema (`<Name>Schema`) with an inferred type
> (`<Name>`). When this prose and the schema disagree, **the schema wins.** The
> relay re-declares (does not import) these shapes so the package is
> self-contained.

- **Protocol version:** `1` (`PROTOCOL_VERSION`; the `v` field on every event).
- **Transports:** REST (actions + replay) · client WebSocket (`GET /ws`) · runner
  gateway WebSocket (`GET /runner`).
- **Encoding:** JSON, UTF-8. All WebSocket frames are JSON text frames.
- **Auth:** roll-our-own **opaque bearer tokens** for clients, **one-time
  enrollment tokens** for runners, and a single **admin token** for minting both.
  Token *values* are never stored — only their sha-256 hashes. Client tokens carry
  a **team + role** (`owner` > `admin` > `member`); a legacy token with neither
  resolves to the auto-provisioned **default team** as an `owner` (back-compat).

---

## Forward-compatibility rule (the whole point of the relay)

The relay validates the **event envelope strictly** but treats the **payload as
opaque pass-through**:

- **Strict envelope:** `v` must be `1`, `seq` a non-negative integer, `ts` an
  ISO-8601 datetime, `projectId`/`runId` non-empty strings, `type` a non-empty
  string. These drive storage keys, replay cursors, and routing.
- **Pass-through payload:** every *other* field survives unchanged, and an
  **unknown `type` is accepted**. A new runner event (new `type` or new payload
  field) flows through storage and fan-out **with no relay code change**.

`RunnerEventSchema` is the gatekeeper (strict envelope + `.passthrough()`).
`KnownRunnerEventSchema` is the *typed* catalogue of the 14 events the relay
currently understands — use it for field-level typing on the client; a parse
miss just means "an event type not modelled yet", never a dropped event.

---

## Core concepts

| Term            | Meaning                                                                     |
| --------------- | --------------------------------------------------------------------------- |
| **client**      | A phone / browser. Authenticates with a durable client bearer token.        |
| **runner**      | An Agent Runner. Enrolls once, then holds one gateway WebSocket to the relay.|
| **project**     | A workspace a runner owns. Announced by the runner; bound to it in the relay.|
| **run**         | One command against a project → one SDK turn-set. Has a `runId`.            |
| **seq**         | Per-run, 0-based, monotonic event index (gap detection + `?since=` replay). |
| **commandId**   | Correlates a client POST → relay `command` → runner `command.accepted`.     |
| **requestId**   | Identifies one permission prompt; the decision echoes it back.              |

---

## Authentication

Three token kinds, all opaque and CSPRNG-generated; only sha-256 hashes are
persisted (`hashToken`).

| Token                | Who holds it | How obtained                              | Lifetime                         |
| -------------------- | ------------ | ----------------------------------------- | -------------------------------- |
| **admin token**      | the operator | `RELAY_ADMIN_TOKEN` env (dev fallback)    | static config                    |
| **client token**     | a client     | admin mints via `POST /admin/client-tokens` | `CLIENT_TOKEN_TTL_MS` (default ∞) |
| **enrollment token** | a runner     | admin mints via `POST /admin/enrollment-tokens` | `ENROLLMENT_TOKEN_TTL_MS` (15 min), one-time |
| **runner token**     | a runner     | issued in the `enrolled` gateway reply    | durable until re-enroll           |

- **Clients** send `Authorization: Bearer <client-token>` on every REST call and
  as a query param / first frame on the WebSocket.
- **Admin** endpoints require `Authorization: Bearer <admin-token>`.
- **Runners** never use REST auth — they authenticate *inside* the gateway
  socket (`enroll` / `hello` frames, below).

### Admin DTOs

```
POST /admin/client-tokens      body MintClientTokenInput { label? }      → 201 TokenResponse { token, kind:"client", expiresAt? }
POST /admin/enrollment-tokens  body MintEnrollmentTokenInput { name? }   → 201 EnrollmentTokenResponse { enrollmentToken, expiresAt? }
```

The plaintext token is returned **once**; the relay keeps only its hash. Both
`/admin/*` mints target the **default team**: `client-tokens` mints an `owner`
there and `enrollment-tokens` scopes the runner (and its projects) to it — so the
single-`RELAY_ADMIN_TOKEN` world keeps working unchanged.

### Teams, roles & secrets (multi-tenancy)

A **team** is the tenancy boundary (owns users, tokens, projects). A stable
**default team** (`team_default`) is auto-provisioned on first use; every legacy
token/project with no team resolves there. Roles are totally ordered
**`owner` > `admin` > `member`** — owner manages the team, admin operates projects
+ manages secrets, member drives runs. Every non-admin route is gated by role
**and** by the caller's team matching the target project/team (cross-team access
is a 404/403 — existence is never revealed across teams). The `RELAY_ADMIN_TOKEN`
resolves to the default team as an `owner` and may additionally manage **any** team
on the `/teams/:teamId/*` and `/admin/teams` routes.

```
POST /admin/teams                     body BootstrapTeamInput { name }            → 201 TeamCreated { teamId, ownerToken }   (admin token only)
POST /teams/:teamId/tokens            body MintTeamTokenInput { role, label? }    → 201 TokenResponse                        (owner/admin of team, or admin)
POST /teams/:teamId/enrollment-tokens body MintEnrollmentTokenInput { name? }     → 201 EnrollmentTokenResponse             (admin+ of team, or admin)
```

`TeamCreated.ownerToken` is the plaintext OWNER token, returned **once** — use it
to mint teammate tokens via `/teams/:teamId/tokens`.

**Project secrets** are an at-rest **vault**: values are encrypted server-side with
AES-256-GCM (`SecretsCrypto`, keyed by `RELAY_SECRETS_KEY`) and **only the
ciphertext** is persisted. Clients never send secrets on the wire and the relay
**never returns a value or ciphertext** — list returns names/metadata only.

```
POST   /projects/:id/secrets        body SecretInput { name, value }  → 201 SecretCreatedResponse { name }        (admin+ in the project's team)
GET    /projects/:id/secrets                                          → 200 SecretListResponse { secrets: SecretMeta[] }  (member+; names/metadata, NO values)
DELETE /projects/:id/secrets/:name                                    → 200 OkResponse                             (admin+ in the project's team)
```

The relay decrypts a project's secrets **server-side** and injects them into the
run's environment via the runner `command` frame's optional `secrets` map (below).
The **client wire protocol is unchanged** — `CommandInput` has no secrets field.

---

## Client REST API

Base URL `http://<host>:<port>` (default `http://127.0.0.1:4700`). Bodies are
`application/json`. Errors use `ErrorResponse` `{ error, code? }`. All routes
except `/health` require a client bearer token (**or** the admin token, which
resolves to the default team as an `owner`). Each route is gated by the minimum
**role** below **and** by the caller's team owning the target project (a project in
another team is `404`/`403`).

| Method | Path                                    | Role    | Body                 | Success response            |
| ------ | --------------------------------------- | ------- | -------------------- | --------------------------- |
| GET    | `/health`                               | none    | —                    | `200` `HealthResponse`      |
| GET    | `/projects`                             | member+ | —                    | `200` `ProjectListResponse` |
| GET    | `/projects/:id`                         | member+ | —                    | `200` `ProjectSummary`      |
| POST   | `/projects/:id/messages`                | member+ | `CommandInput`       | `202` `CommandAccepted`     |
| POST   | `/projects/:id/secrets`                 | admin+  | `SecretInput`        | `201` `SecretCreatedResponse` |
| GET    | `/projects/:id/secrets`                 | member+ | —                    | `200` `SecretListResponse` (names/metadata, NO values) |
| DELETE | `/projects/:id/secrets/:name`           | admin+  | —                    | `200` `OkResponse`          |
| POST   | `/runs/:runId/permissions/:requestId`   | member+ | `PermissionDecision` | `200` `OkResponse`          |
| POST   | `/runs/:runId/interrupt`                | member+ | `InterruptInput` `{}`| `200` `OkResponse`          |
| GET    | `/runs/:runId/events?since=seq`         | member+ | —                    | `200` `EventsPage`          |

Team-management routes (`POST /admin/teams`, `POST /teams/:teamId/tokens`,
`POST /teams/:teamId/enrollment-tokens`) are documented under
[Authentication → Teams, roles & secrets](#teams-roles--secrets-multi-tenancy).

- **`GET /health`** → `HealthResponse` `{ ok, name, version, protocolVersion,
  uptimeMs, runnersOnline? }`.
- **`GET /projects`** → `ProjectListResponse` `{ projects: ProjectSummary[] }`,
  scoped to the caller's team. `ProjectSummary` is identical to the runner's:
  `{ id, name, path, createdAt, lastRunId?, status }` with `status` one of
  `idle · running · needs-approval`.
- **`POST /projects`** (admin+) — create (scaffold via the Setup Engine) or
  register (adopt an existing dir) a project on one of the caller-team's online
  runners. Body is `CreateOrRegisterProjectInput` = register `{ name, path }` OR
  create `{ name, idea?, layers?, dir? }` (a body carrying `path` registers,
  otherwise it scaffolds). The relay allocates a `createId`, picks an online
  runner **for the caller's team on the handling instance**, sends it a
  `project.create` gateway frame, and answers once the runner replies
  `project.created` (→ `201 ProjectSummary`). Errors: `no_runner` → **503** (no
  online runner for the team here), `create_timeout` → **504**, `create_rejected`
  → **502**. The new project is bound to the runner + the caller's team, so it
  appears in `GET /projects` immediately.
- **`POST /projects/:id/messages`** — the relay allocates a `commandId`, resolves
  the owning runner, sends it a `command` gateway frame, and answers the POST
  once the runner replies `command.accepted` (→ `202 CommandAccepted
  { runId, sessionId? }`), or an error if the runner is offline / rejects it.
- **`POST /runs/:runId/permissions/:requestId`** — answers a `permission.request`
  (REST equivalent of the WS `permission.decision`). Path `requestId` is
  authoritative. The relay records the decision and forwards a
  `permission.decision` gateway frame to the runner.
- **`GET /runs/:runId/events?since=seq`** — replay from the SQLite event store:
  all events with `seq > since`, ascending. Omit `since` (or `-1`) for the full
  log. `EventsPage` `{ runId, since, nextSeq, events }`; poll again with
  `?since=nextSeq`.

---

## Client WebSocket API — `GET /ws`

Server → client frames are `RunnerEvent`s (identical envelope to REST replay).
Client → server frames are the `WsClientFrame` union, discriminated on `type`:

| Frame                          | Shape                                                        |
| ------------------------------ | ----------------------------------------------------------- |
| **`subscribe`**                | `{ type:"subscribe", projectId, since? }` — bind to a project's stream (optional replay cursor) |
| **`command`**                  | `{ type:"command", ...CommandInput }` — send a prompt        |
| **`permission.decision`**      | `{ type:"permission.decision", ...PermissionDecision }`      |
| **`interrupt`**                | `{ type:"interrupt" }` — abort the current run               |

One socket follows one project at a time; re-subscribe to switch. Malformed
frames are rejected (they never produce a `RunnerEvent`) — validate against
`WsClientFrameSchema` before sending.

### `RunnerEvent` catalogue

Unchanged from the Agent Runner — see
[`agent-runner/PROTOCOL.md` § Event catalogue](../agent-runner/PROTOCOL.md).
The 14 known types: `run.started`, `assistant.delta`, `assistant.message`,
`thinking.delta`, `tool.use`, `tool.result`, `file.edit`, `command.run`,
`command.output`, `permission.request`, `permission.resolved`, `run.result`,
`run.error`, `status`. New types flow through untouched (forward-compat rule).

---

## Runner-Gateway WebSocket — `GET /runner`  (NEW in Phase 3)

The **runner dials OUT** to the relay and holds a single WebSocket. This inverts
the connection (no inbound port on the dev box) while keeping the relay
authoritative. Both directions are discriminated on `type`.

### Runner → Relay (`RunnerToRelayFrame`)

| Frame               | Shape                                                                    | Purpose                                                    |
| ------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------- |
| **`enroll`**        | `{ type:"enroll", enrollmentToken, name, runnerId? }`                     | First connect. Relay **consumes** the one-time token, mints a durable runner token, replies `enrolled`. |
| **`hello`**         | `{ type:"hello", runnerToken }`                                           | Reconnect with the durable token. Relay verifies, replies `ready`. |
| **`projects`**      | `{ type:"projects", projects: ProjectSummary[] }`                        | Announce the current project set. Relay upserts each row + binds it to this runner. |
| **`event`**         | `{ type:"event", event: RunnerEvent }`                                   | One event to **store + fan out** to subscribed clients (envelope-strict, payload pass-through). |
| **`command.accepted`** | `{ type:"command.accepted", commandId, runId?, sessionId?, error? }`  | ACK of a relay `command`, correlated by `commandId`. Unblocks the client's POST. `error` present ⇒ no run started. |
| **`project.created`** | `{ type:"project.created", createId, project?, error? }`               | Reply to a relay `project.create`, correlated by `createId`. `project` on success (a `ProjectSummary`); `error` present ⇒ create/register failed. |
| **`pong`**          | `{ type:"pong" }`                                                        | Heartbeat reply to `ping`.                                 |

### Relay → Runner (`RelayToRunnerFrame`)

| Frame                    | Shape                                                                                 | Purpose                                            |
| ------------------------ | ------------------------------------------------------------------------------------- | -------------------------------------------------- |
| **`enrolled`**           | `{ type:"enrolled", runnerToken, runnerId }`                                           | Reply to `enroll`: the durable token + assigned id.|
| **`ready`**              | `{ type:"ready", runnerId }`                                                           | Reply to `hello`: the session is live.             |
| **`error`**              | `{ type:"error", message, code? }`                                                     | Auth / protocol failure; relay may then close.     |
| **`command`**            | `{ type:"command", commandId, projectId, input: CommandInput, secrets? }`              | Start a run. `commandId` correlates the client POST. `secrets` is a **server-injected** `{ name: value }` map (see note).|
| **`permission.decision`**| `{ type:"permission.decision", projectId, runId, requestId, behavior, updatedInput?, message? }` | Forward a client's decision (routed by project/run).|
| **`interrupt`**          | `{ type:"interrupt", projectId, runId }`                                               | Abort a specific run.                              |
| **`project.create`**     | `{ type:"project.create", createId, input: CreateOrRegisterProjectInput }`            | Create/register a project on this runner (Setup Engine scaffold or dir adoption). `createId` correlates the client's `POST /projects`. |
| **`ping`**               | `{ type:"ping" }`                                                                      | Heartbeat.                                         |

> **Server-injected `secrets` on `command`.** The `command` frame's optional
> `secrets` field is a `{ name: value }` map the relay populates **server-side** by
> decrypting the project's stored secret vault (`SecretsCrypto`) at the owning
> instance, **immediately before** the frame is written to that runner's local
> socket. It is **never client-supplied** — the client `CommandInput` has no
> secrets field, so the **client wire protocol is unchanged** — and it is **never
> carried across the cross-instance bus in plaintext** (only the owning instance
> decrypts; `relay:route` never sees plaintext secrets). It is omitted entirely
> when the project has no secrets. The runner injects these into the run's
> environment; the relay never logs the values.

### Command correlation flow

```
client POST /projects/:id/messages ──▶ relay allocates commandId
                                        relay ──▶ runner  { command, commandId, projectId, input }
                                        runner starts the run
                        relay ◀── runner  { command.accepted, commandId, runId, sessionId? }
client 202 CommandAccepted ◀── relay (matched by commandId)
                        relay ◀── runner  { event, … } × N   (stored + fanned out to /ws)
```

Permission prompt flow: runner emits a `permission.request` event → relay stores
a `permission_requests` row (`pending`) + fans out → client answers (REST or WS)
→ relay records the decision (`resolved`) + sends `permission.decision` down the
gateway → runner emits `permission.resolved` and the run continues.

### Create-project correlation flow

```
client POST /projects (admin+) ─────▶ relay allocates createId + picks an online
                                       runner for the caller's TEAM (this instance)
                                       relay ──▶ runner  { project.create, createId, input }
                                       runner scaffolds (Setup Engine) OR registers a dir
                       relay ◀── runner  { project.created, createId, project }   (or { …, error })
             relay binds `project` to the runner + caller team (appears in GET /projects)
client 201 ProjectSummary ◀── relay (matched by createId)
```

> **Runner selection is instance-LOCAL.** The relay picks a runner from the ones
> connected to the **handling instance** whose team matches the caller's. There is
> no project yet, so there is no `owner_instance` to route by (unlike `command`):
> a client must therefore reach the instance its team's runner dialed into. Single
> node — and the common case where a team's runner and clients share an instance —
> are unaffected; a cross-instance create dispatcher is a documented follow-up.

---

## Persistence (SQLite via `node:sqlite`)

The relay stores everything behind a `StorageAdapter` interface
([`src/db.ts`](./src/db.ts)) — the default `SqliteStorage` uses the built-in
`node:sqlite` `DatabaseSync` (no native dependency). Tables:

| Table                  | Key                    | Holds                                                                 |
| ---------------------- | ---------------------- | --------------------------------------------------------------------- |
| `teams`                | `id`                   | `name`, `created_at` (default team `team_default` auto-provisioned)   |
| `users`                | `id`                   | `team_id` (FK), `name`, `role`, `created_at`                          |
| `runners`              | `id`                   | `name`, `token_hash`, `enrolled_at`, `last_seen`, `owner_instance`, `team_id` |
| `enrollment_tokens`    | `token_hash`           | `name`, `created_at`, `expires_at`, `consumed_at`, `team_id` (one-time) |
| `client_tokens`        | `token_hash`           | `label`, `created_at`, `expires_at`, `revoked_at`, `team_id`, `role`, `user_id` |
| `projects`             | `id`                   | `runner_id` (FK), `name`, `path`, `status`, `created_at`, `last_run_id`, `team_id` |
| `secrets`              | `id` (unique `(project_id, name)`) | `project_id` (FK), `name`, `ciphertext` (AES-256-GCM blob; **never plaintext**), `created_at`, `created_by` |
| `events`               | `(run_id, seq)`        | `project_id`, `ts`, `type`, `json` (full event; append idempotent)   |
| `permission_requests`  | `request_id`           | `run_id`, `project_id`, `tool_name`, `input_json`, `status`, `created_at`, `resolved_at`, `behavior` |

A `team_id` that is NULL (a legacy token/project) resolves to the default team;
a NULL `role` resolves to `owner` (back-compat). Secret **values** are stored only
as an AES-256-GCM ciphertext blob (`SecretsCrypto`, keyed by `RELAY_SECRETS_KEY`).

Indexes back the hot reads (runner-by-token, projects-by-runner, events-by-project,
perms-by-run/status). **Token values are never stored** — only sha-256 hashes.
Event append is idempotent on `(run_id, seq)`, so a runner re-sending after a
reconnect never duplicates history.

---

## Configuration

`loadConfig()` ([`src/config.ts`](./src/config.ts)) reads env with defaults:

| Env                       | Default                                | Meaning                                             |
| ------------------------- | -------------------------------------- | --------------------------------------------------- |
| `PORT`                    | `4700`                                 | REST + WebSocket port                               |
| `HOST`                    | `127.0.0.1`                            | Bind address                                        |
| `DB_PATH`                 | `<package>/.relay-data/relay.sqlite`   | SQLite file (parent auto-created)                   |
| `RELAY_ADMIN_TOKEN`       | *deterministic dev fallback (warns)*   | Admin bearer — **set this in any real deployment**  |
| `RELAY_SECRETS_KEY`       | *deterministic dev fallback (warns)*   | 32-byte AES-256 key (64 hex **or** base64 of 32 bytes) for the at-rest **secrets vault** — **set this in any real deployment** |
| `CLIENT_TOKEN_TTL_MS`     | *(none — never expires)*               | Client-token lifetime                               |
| `ENROLLMENT_TOKEN_TTL_MS` | `900000` (15 min)                      | Enrollment-token lifetime                           |

If `RELAY_ADMIN_TOKEN` is unset, the relay derives a **deterministic dev-only**
admin token and logs a warning (`adminTokenIsDevDefault = true`) so the operator
knows to override it before deploying.

---

## Scaling / multi-instance (Phase 5)

> This is an **internal** deployment concern of the relay. **The client and runner
> wire protocol above is UNCHANGED** — the event envelope, `WsClientFrame`, and the
> runner-gateway frame unions are byte-for-byte identical whether the relay runs as
> one process on SQLite or as a cluster on Postgres + Redis. Clients and runners
> cannot tell the difference.

Two internal seams make horizontal scaling possible without touching the wire:

- **Pluggable storage** behind the `StorageAdapter` interface
  ([`src/db.ts`](./src/db.ts)): the default `SqliteStorage` (`node:sqlite`) or
  `PostgresStorage` ([`src/db-postgres.ts`](./src/db-postgres.ts)), selected by
  `RELAY_STORAGE=sqlite|postgres` (+ `DATABASE_URL` for Postgres). The schemas
  mirror each other and produce identical record shapes; a Postgres deployment is
  the **shared source of truth** (event log, project↔runner binding, each runner's
  `ownerInstance`) that every instance reads and writes.

- **Cross-instance coordination** via a Redis `Broadcaster`
  ([`src/broadcaster.ts`](./src/broadcaster.ts)), selected by
  `RELAY_BROADCAST=redis` (+ `REDIS_URL`). Instances coordinate over three pub/sub
  channels:
  - **`relay:events`** — the owning instance re-broadcasts each ingested
    `RunnerEvent` so siblings fan it out to their own subscribed clients.
  - **`relay:route`** — a client action (`command` / `permission.decision` /
    `interrupt`) received by an instance that does NOT hold the target runner is
    forwarded to the owning instance (addressed by `targetInstanceId`).
  - **`relay:reply`** — the owning instance returns a routed `command`'s
    request/response reply to the originating instance.

  The default `RELAY_BROADCAST=memory` is a no-op broadcaster, so a single
  instance behaves exactly as before this seam existed.

| Env                 | Default                     | Meaning                                                        |
| ------------------- | --------------------------- | -------------------------------------------------------------- |
| `RELAY_STORAGE`     | `sqlite`                    | Storage backend: `sqlite` or `postgres`.                       |
| `DATABASE_URL`      | *(none)*                    | Postgres connection string (required when storage=postgres).   |
| `RELAY_BROADCAST`   | `memory`                    | Fan-out transport: `memory` (no-op) or `redis`.                |
| `REDIS_URL`         | *(none)*                    | Redis connection string (required when broadcast=redis).       |
| `RELAY_INSTANCE_ID` | *(random `relay-xxxxxxxx`)* | Stable id of this instance; stored as a runner's `ownerInstance`. |

See the relay README's *Storage backends & scaling (Phase 5)* section for the
Docker one-liners and a runnable 2-instance cluster
([`scripts/dev-cluster.mjs`](./scripts/dev-cluster.mjs)).
