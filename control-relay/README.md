# Control Relay

> **Phase 3 of [Remote Application Control](../README.md).** The cloud **broker**
> that sits between **clients** (the phone / web dashboard) and **agent runners**
> (Phase 2). It holds **no model logic** — it authenticates both populations,
> keeps a **project ↔ runner registry**, stores a **replayable event log** in
> SQLite, **relays permission prompts** to a human, and lets runners **dial out**
> from behind NAT so nothing has to reach into a dev box.

The relay speaks the **same event envelope and client frames** as the Agent
Runner, so a client written against the runner works against the relay unchanged.
Its full wire contract lives in [`RELAY-PROTOCOL.md`](./RELAY-PROTOCOL.md), whose
machine-readable source of truth is [`src/protocol.ts`](./src/protocol.ts).

**Status: Phase 3.** The wire protocol, SQLite storage + replayable event store,
token auth, the project registry, the permission relay, the transport-agnostic
message hub, and both gateways (client REST/WS + runner dial-out) are implemented,
typechecked, and unit-tested. Next up is **Phase 4 (mobile)** — see
[What's next](#whats-next).

---

## What it is

The Control Relay does five things:

1. **Brokers clients ⇄ runners.** The two peer populations never talk directly.
   Clients issue commands / permission decisions / interrupts and receive a live
   `RunnerEvent` stream; runners hold one gateway socket each and exchange events
   for those commands. The [`Hub`](./src/hub.ts) is the transport-agnostic bus in
   the middle (it never touches a socket — the gateways own all ws lifecycle).
2. **Stores a replayable event log (SQLite).** Every `RunnerEvent` is appended,
   keyed by `(runId, seq)`, so a reconnecting client can catch up from any cursor
   (`GET /runs/:runId/events?since=seq`). Backed by Node's built-in `node:sqlite`
   behind the swappable [`StorageAdapter`](./src/db.ts) interface — **no native
   dependency**.
3. **Authenticates with opaque bearer tokens.** Durable **client** tokens, one-time
   **enrollment** tokens, and durable **runner** tokens — all minted from a single
   **admin** token. Token *values* are never stored, only their sha-256 hashes.
4. **Lets runners dial out.** Runners live behind NAT/firewalls, so they open a
   long-lived WebSocket **up** to the relay's `/runner` gateway. The relay pushes
   commands / decisions / interrupts down; the runner pushes events up.
5. **Relays permissions.** When a run needs a human decision the runner emits a
   `permission.request`; the relay routes a client's `PermissionDecision` back
   down to that run and tracks the request's lifecycle for status + replay.

The relay is **forward-compatible by design**: it validates the event *envelope*
strictly but treats the *payload* as opaque pass-through, so new runner event
types flow through storage and fan-out with **no relay code change**.

---

## Architecture

The relay is the middle of a four-hop chain. Clients dial the relay; the
**runner-bridge** (shipped with the Agent Runner) dials the relay *from the other
side* and drives a local Agent Runner over its localhost API; the runner wraps the
Claude Agent SDK.

```
   phone / web            Control Relay (this package)                  dev box (localhost)
 ┌───────────┐            ┌──────────────────────────┐            ┌──────────────┐        ┌──────────────┐
 │  client   │  REST+WS   │  auth · registry ·       │  WS /runner │ runner-bridge│ REST+WS│ agent-runner │   Claude
 │ (Phase 4) │ ─────────▶ │  event store · hub ·     │ ◀────────── │  (dials out) │ ─────▶ │  (Phase 2)   │ ▶ Agent SDK
 │           │ ◀───────── │  permission relay        │  events up  │              │ ◀───── │              │
 └───────────┘   events   └──────────────────────────┘  cmds down  └──────────────┘        └──────────────┘
       client  ⇄  relay  ⇄  runner-bridge  ⇄  agent-runner  ⇄  Claude Agent SDK
```

- **client ⇄ relay** — REST (actions + replay) and a client WebSocket (`GET /ws`)
  for the live event stream. Authenticated with a durable client bearer token.
- **relay ⇄ runner-bridge** — the runner **dials out** to `GET /runner` and holds
  one gateway WebSocket. Auth handshake (`enroll` / `hello`), then commands down /
  events up. See [`agent-runner/src/relay-bridge.ts`](../agent-runner/src/relay-bridge.ts).
- **runner-bridge ⇄ agent-runner** — the bridge drives the Phase-2 runner entirely
  through its documented localhost REST + WebSocket API (runner is a black box).
- **agent-runner ⇄ Claude Agent SDK** — each command becomes one SDK `query()`.

---

## Prerequisites

- **Node.js 22.5+** — the relay uses the built-in `node:sqlite` (`DatabaseSync`),
  added in 22.5.0. It runs behind an `ExperimentalWarning`; no native build step.
- **No `ANTHROPIC_API_KEY`.** The relay holds no model logic and never touches an
  API key — that's the runner's job (which inherits the machine's Claude login).

Runtime dependencies are just `ws` and `zod`.

---

## Quickstart

```bash
npm install        # install deps
npm start          # boot the relay on http://127.0.0.1:4700  (tsx src/index.ts)
```

On boot the relay prints its three URLs (REST, client WS, runner WS), the DB path,
and — **only when `RELAY_ADMIN_TOKEN` is unset** — a **dev-only admin token** you
can copy for local testing (never a secret; set `RELAY_ADMIN_TOKEN` in production).

Handy check that it's up:

```bash
curl http://127.0.0.1:4700/health
# { "ok": true, "name": "@rac/control-relay", "version": "0.1.0",
#   "protocolVersion": 1, "uptimeMs": ..., "runnersOnline": 0 }
```

Then drive it end-to-end through the relay only, with the bundled web test-client
([`scripts/web-test-client.mjs`](./scripts/web-test-client.mjs)) — it mints a
client token via the admin endpoint, lists projects, subscribes to the live event
stream, sends a command, watches `RunnerEvent`s fan out, and auto-answers any
permission prompt (this is the Phase-3 exit-criterion proof):

```bash
npm run web-client        # (needs a runner online — see the full end-to-end below)
```

A `bin/control-relay.mjs` launcher is also published (`bin.control-relay`): it runs
the compiled `dist/` build in-process if present, else falls back to the TypeScript
source through `tsx` — so it works straight from a checkout with no build step.

### Configuration

All config comes from environment variables with sane defaults (resolved in
[`src/config.ts`](./src/config.ts)); the relay boots with near-zero setup.

| Env var                   | Default                          | Purpose                                                                 |
| ------------------------- | -------------------------------- | ----------------------------------------------------------------------- |
| `PORT`                    | `4700`                           | TCP port for the REST + WebSocket server.                               |
| `HOST`                    | `127.0.0.1`                      | Bind address (loopback; set a routable host to expose it).              |
| `DB_PATH`                 | `<package>/.relay-data/relay.sqlite` | SQLite file (parent dir auto-created; `:memory:` for an ephemeral DB). |
| `RELAY_STORAGE`           | `sqlite`                         | Storage backend: `sqlite` (default) or `postgres` (see [Storage backends & scaling](#storage-backends--scaling-phase-5)). |
| `DATABASE_URL`            | *(none)*                         | Postgres connection string, e.g. `postgres://user:pass@host:port/db`. **Required** when `RELAY_STORAGE=postgres`. |
| `RELAY_BROADCAST`         | `memory`                         | Cross-instance fan-out transport: `memory` (single-instance no-op) or `redis`. |
| `REDIS_URL`               | *(none)*                         | Redis connection string, e.g. `redis://host:port`. **Required** when `RELAY_BROADCAST=redis`. |
| `RELAY_INSTANCE_ID`       | *(random `relay-xxxxxxxx`)*      | Stable id for THIS instance; recorded as a runner's `ownerInstance` for cross-instance routing. Set it explicitly in a cluster. |
| `RELAY_ADMIN_TOKEN`       | *(dev-only fallback if unset)*   | Bearer that guards the `/admin/*` token-minting endpoints.              |
| `RELAY_SECRETS_KEY`       | *(dev-only fallback if unset)*   | 32-byte AES-256 key (64 hex chars **or** base64 of 32 bytes) for the at-rest **secrets vault**. A deterministic dev key is derived when unset (warns loudly; stored secrets are **not** secure until you set a real key). See [Teams, roles & secrets vault](#teams-roles--secrets-vault). |
| `CLIENT_TOKEN_TTL_MS`     | *(none — never expire)*          | TTL for minted client bearer tokens.                                    |
| `ENROLLMENT_TOKEN_TTL_MS` | `900000` (15 min)                | TTL for one-time runner enrollment tokens.                              |

---

## The full local end-to-end (4 processes on localhost)

To exercise the whole chain on one machine you run **four** processes. Ports below
are the defaults (relay `4700`, runner `4600`).

**1 — Control Relay** (this package). Boot it and note the printed **dev admin
token** (or set `RELAY_ADMIN_TOKEN` yourself):

```bash
# terminal 1  (control-relay/)
npm start
```

**2 — Agent Runner** (Phase 2). The local service that actually runs Claude on a
repo (requires you to be logged into Claude Code on this machine):

```bash
# terminal 2  (agent-runner/)
npm start          # http://127.0.0.1:4600
```

**3 — Runner bridge** (Phase 2, dials out to the relay). Mint a one-time
enrollment token from the relay's admin endpoint, then start the bridge with it —
it enrolls once, persists the durable runner token, announces the runner's
projects, and forwards events up / commands down:

```bash
# mint an enrollment token (uses the relay's ADMIN token)
curl -s -X POST http://127.0.0.1:4700/admin/enrollment-tokens \
  -H "authorization: Bearer $RELAY_ADMIN_TOKEN" -H "content-type: application/json" -d '{}'
# -> { "enrollmentToken": "et_…", "expiresAt": "…" }

# terminal 3  (agent-runner/)
RUNNER_ENROLLMENT_TOKEN=et_… RELAY_URL=ws://127.0.0.1:4700 RUNNER_API=http://127.0.0.1:4600 \
  npm run bridge
```

**4 — Web test-client** (this package). Drives the relay end-to-end and prints the
streamed events:

```bash
# terminal 4  (control-relay/)
ADMIN_TOKEN=$RELAY_ADMIN_TOKEN npm run web-client
```

The client mints its own client token (from `ADMIN_TOKEN`), picks the first project
the bridge announced, sends a safe read-only prompt, streams the run, and exits on
`run.result`. That closes the loop **phone-shaped client → relay → bridge → runner
→ Claude → back**, entirely through the relay.

---

## The surface: REST + client WS + runner gateway

> **[`RELAY-PROTOCOL.md`](./RELAY-PROTOCOL.md) is the authoritative contract**, and
> its source of truth is [`src/protocol.ts`](./src/protocol.ts) (every shape is a
> zod schema with an inferred type; when prose and schema disagree, the schema
> wins). The tables below are a pointer, not a substitute.

**REST** (base `http://127.0.0.1:4700`, JSON bodies, permissive localhost CORS):

| Method | Path                                  | Auth   | Body                     | Success                     |
| ------ | ------------------------------------- | ------ | ------------------------ | --------------------------- |
| GET    | `/health`                             | none   | —                        | `HealthResponse`            |
| POST   | `/admin/enrollment-tokens`            | admin  | `MintEnrollmentTokenInput` | `201 EnrollmentTokenResponse` |
| POST   | `/admin/client-tokens`                | admin  | `MintClientTokenInput`   | `201 TokenResponse`         |
| POST   | `/admin/teams`                        | admin  | `BootstrapTeamInput`     | `201 TeamCreated`           |
| POST   | `/teams/:teamId/tokens`               | owner/admin of team (or admin) | `MintTeamTokenInput` | `201 TokenResponse` |
| POST   | `/teams/:teamId/enrollment-tokens`    | admin+ of team (or admin) | `MintEnrollmentTokenInput` | `201 EnrollmentTokenResponse` |
| GET    | `/projects`                           | member+ | —                       | `ProjectListResponse` (+`online`) |
| GET    | `/projects/:id`                       | member+ | —                       | `ProjectSummary` (+`online`) |
| POST   | `/projects/:id/messages`              | member+ | `CommandInput`          | `202 CommandAccepted`       |
| POST   | `/projects/:id/secrets`               | admin+  | `SecretInput`           | `201 SecretCreatedResponse` (name only) |
| GET    | `/projects/:id/secrets`               | member+ | —                       | `SecretListResponse` (names/metadata, NEVER values) |
| DELETE | `/projects/:id/secrets/:name`         | admin+  | —                       | `OkResponse`                |
| POST   | `/runs/:runId/permissions/:requestId` | member+ | `PermissionDecision`    | `OkResponse`                |
| POST   | `/runs/:runId/interrupt`              | member+ | —                       | `OkResponse`                |
| GET    | `/runs/:runId/events?since=seq`       | member+ | —                       | `EventsPage` (replay)       |

`?since=` is an **exclusive** cursor (`seq > since`); poll the returned `nextSeq`
to catch up after a reconnect. Invalid REST bodies get a `400` `ErrorResponse` with
the first few zod issues; a `HubError` maps to a precise status (`runner_offline`
→ 503, `command_timeout` → 504, `command_rejected` → 502, …).

**Client WebSocket** — `GET /ws?token=…` (or an `Authorization: Bearer` header on
the upgrade). Server → client frames are `RunnerEvent`s; client → server frames are
the `WsClientFrame` union: `subscribe` · `command` · `permission.decision` ·
`interrupt`. On `subscribe` (without a cursor) the relay replays the latest
`status` of the project's most recent run so the status dot is immediately correct;
malformed / schema-invalid frames are ignored (the WS channel has no `400`).

**Runner gateway** — `GET /runner`. The runner **dials out** and holds one socket.
Runner → relay frames: `enroll` · `hello` · `projects` · `event` · `command.accepted`
· `pong`. Relay → runner frames: `enrolled` · `ready` · `error` · `command` ·
`permission.decision` · `interrupt` · `ping`. Both directions are discriminated on
`type` (`RunnerToRelayFrame` / `RelayToRunnerFrame`).

---

## Auth model

One **admin token** mints everything; every token *value* is CSPRNG entropy,
returned to the caller **once**, and stored only as a sha-256 hash.

- **Admin token** (`RELAY_ADMIN_TOKEN`) guards the `/admin/*` endpoints. If unset,
  the relay derives a **deterministic dev-only** value and prints it at boot —
  override it in any real deployment. The admin compare is constant-time.
- **Client tokens** — `POST /admin/client-tokens` → a durable bearer a client
  presents on every REST call and as `?token=` on `/ws`. Never expires unless
  `CLIENT_TOKEN_TTL_MS` is set; revocable.
- **Enrollment tokens** — `POST /admin/enrollment-tokens` → a **one-time** secret
  (15-min TTL by default). The runner-bridge presents it once in an `enroll` frame;
  the relay **consumes it atomically** (a second use fails) and issues a durable
  **runner token** in the `enrolled` reply.
- **Runner tokens** — the durable bearer the bridge persists and replays on every
  reconnect via a `hello` frame; the relay verifies it and replies `ready`.

Verification never does a byte-compare on a plaintext token: the relay hashes the
presented token and probes the store by hash, so a leaked DB cannot impersonate
anyone. See [`src/auth.ts`](./src/auth.ts) and [`src/db.ts`](./src/db.ts).

---

## Teams, roles & secrets vault

Multi-tenancy is layered on top of the single-admin auth model **without breaking
it**. The `RELAY_ADMIN_TOKEN` still mints client + enrollment tokens exactly as
before; those now resolve into a stable, auto-provisioned **default team** so
every existing token, project, and script keeps working untouched.

### The model — a default team for back-compat, plus owner/admin/member

- **Teams** are the top-level tenancy boundary; they own users, tokens, and
  projects. A stable **default team** (`team_default`) is auto-provisioned on
  first use. The `RELAY_ADMIN_TOKEN` acts as an **owner of the default team**:
  `POST /admin/client-tokens` mints an **owner** token there, and
  `POST /admin/enrollment-tokens` mints an enrollment token scoped to it. Any
  legacy token or project with **no team** resolves to the default team, and a
  legacy token with **no role** resolves to `owner` — so pre-team deployments
  retain full access.
- **Roles** are totally ordered **`owner` > `admin` > `member`** (see
  `roleAtLeast` in [`src/auth.ts`](./src/auth.ts)):
  - **owner** — manage the team (mint teammate tokens, everything below);
  - **admin** — operate projects **and manage secrets** (write / delete);
  - **member** — drive runs (send commands, answer permissions, list secret
    *names*) but not write/delete secrets or manage the team.

  A minted client token carries its `{ teamId, role }`; the gateway gates each
  route by role **and** by the caller's team matching the target project/team
  (a project in another team is a 404/403, never revealed cross-team).

### Endpoints

Team management (the `/admin/teams` bootstrap is **admin-token only**; the
`/teams/:teamId/*` routes accept an owner/admin of that team **or** the admin
token):

```
POST   /admin/teams                     body BootstrapTeamInput { name }   → 201 TeamCreated { teamId, ownerToken }
POST   /teams/:teamId/tokens            body MintTeamTokenInput { role, label? } → 201 TokenResponse
POST   /teams/:teamId/enrollment-tokens body MintEnrollmentTokenInput { name? }  → 201 EnrollmentTokenResponse
```

`TeamCreated.ownerToken` (like every minted token) is the **plaintext, returned
once** — use it to mint further teammate tokens via `/teams/:teamId/tokens`.

Project secrets (scoped to the project's team; **member+** to read names,
**admin+** to write/delete):

```
POST   /projects/:id/secrets        body SecretInput { name, value }  → 201 SecretCreatedResponse { name }
GET    /projects/:id/secrets                                          → 200 SecretListResponse { secrets: SecretMeta[] }
DELETE /projects/:id/secrets/:name                                    → 200 OkResponse
```

### The vault — encrypted at rest, injected server-side, never returned

Project secrets (API keys, DB URLs, tokens a run needs in its environment) are
protected end-to-end:

- **Encrypted at rest with AES-256-GCM.** On write, the relay encrypts the value
  server-side with `SecretsCrypto` ([`src/crypto-secrets.ts`](./src/crypto-secrets.ts))
  keyed by **`RELAY_SECRETS_KEY`**, and stores **only** the self-contained
  ciphertext blob (`iv | tag | ciphertext`, base64). The plaintext is never
  persisted and never logged; a tampered blob fails the GCM auth check and throws
  rather than returning garbage.
- **Never returned to clients.** `GET /projects/:id/secrets` returns only
  **names + provenance** (`SecretMeta`) — never a value or ciphertext. The write
  response echoes only the name.
- **Injected into the run's environment server-side.** When a client sends a
  command, the relay instance that owns the runner decrypts the project's secrets
  **immediately before** writing the runner `command` frame, and the runner
  injects them into the run's environment. Clients never send secrets — the
  **client wire protocol is unchanged** (`CommandInput` has no secrets field); the
  relay injects them.
- **Never traverses Redis in plaintext.** In a multi-instance deployment only the
  instance that holds the runner's socket decrypts. A cross-instance routed
  command carries no plaintext secrets over `relay:route`; the owning instance
  decrypts locally just before the local socket write. See
  [Storage backends & scaling](#storage-backends--scaling-phase-5).

### Env

| Env var             | Default                        | Purpose                                                                                       |
| ------------------- | ------------------------------ | --------------------------------------------------------------------------------------------- |
| `RELAY_SECRETS_KEY` | *(dev-only fallback if unset)* | 32-byte AES-256 master key for the vault: **64 hex chars** or **base64 of 32 bytes**. When unset, a deterministic dev-only key is derived and a loud warning is printed — **set a real key before deploying** (stored secrets are not secure under the dev key). |

Generate a key with e.g. `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.

---

## Storage backends & scaling (Phase 5)

The relay runs single-instance on **SQLite** out of the box (zero setup). To run
**multiple relay instances behind one shared state** — so a client attached to
instance **B** can watch and command a runner whose gateway socket is held by
instance **A** — swap two internal seams for their networked implementations:
**Postgres** for durable storage and **Redis** for cross-instance fan-out. Both
are chosen purely by env; **the client/runner [wire protocol](./RELAY-PROTOCOL.md)
is unchanged**, so agent-runner, relay-bridge, and the mobile app keep working
untouched.

### The `StorageAdapter` abstraction (sqlite | postgres)

Everything durable — runners, tokens, the project registry, the replayable event
log, permission requests — lives behind the single async
[`StorageAdapter`](./src/db.ts) interface. Two implementations satisfy it with
byte-identical record shapes (the row→record mappers are shared):

- **`SqliteStorage`** (default) — Node's built-in `node:sqlite`; no native
  dependency, no external service. Selected by `RELAY_STORAGE=sqlite` (or unset).
- **`PostgresStorage`** ([`src/db-postgres.ts`](./src/db-postgres.ts)) — a `pg`
  connection pool; the schema mirrors the SQLite one column-for-column. Selected
  by `RELAY_STORAGE=postgres` + `DATABASE_URL`. This is the shared source of truth
  every instance reads and writes (the event log, the project↔runner binding, and
  each runner's `ownerInstance`).

`createStorage(config)` ([`src/config.ts`](./src/config.ts)) dispatches on
`RELAY_STORAGE`; the boot path is `createStorage()` → `await storage.init()` (which
creates the schema idempotently) → … → `await storage.close()`.

### The Redis broadcaster (multi-instance fan-out + routing)

A single process brokers clients ⇄ runners entirely in memory. Across instances,
the [`Broadcaster`](./src/broadcaster.ts) seam lets each instance reach its
siblings over three Redis pub/sub channels:

- **`relay:events`** — the instance that OWNS a runner re-broadcasts every
  `RunnerEvent` it ingests, so siblings fan it out to THEIR subscribed clients.
- **`relay:route`** — an instance that receives a client action (command /
  permission decision / interrupt) for a runner it does NOT hold forwards it to
  the owning instance (addressed by `targetInstanceId`).
- **`relay:reply`** — the owning instance sends a routed `command`'s
  request/response reply back to the originating instance.

Selected by `RELAY_BROADCAST=redis` + `REDIS_URL`. The default
`RELAY_BROADCAST=memory` is an `InMemoryBroadcaster` whose methods are no-ops, so a
single instance behaves exactly as it did before this seam existed.

### Bring up Postgres + Redis (Docker one-liners)

```bash
# Postgres on :55432  (user/pass/db = relay)
docker run -d --name relay-pg -p 55432:5432 \
  -e POSTGRES_USER=relay -e POSTGRES_PASSWORD=relay -e POSTGRES_DB=relay postgres:16

# Redis on :6380
docker run -d --name relay-redis -p 6380:6379 redis:7
```

Point the relay at them (the env is per-operator — npm scripts stay
env-agnostic):

```bash
# bash / sh
RELAY_STORAGE=postgres DATABASE_URL=postgres://relay:relay@127.0.0.1:55432/relay \
  npm run start:pg
```

```powershell
# PowerShell
$env:RELAY_STORAGE="postgres"; $env:DATABASE_URL="postgres://relay:relay@127.0.0.1:55432/relay"; npm run start:pg
```

Run the Postgres storage tests against a live DB (they SKIP gracefully if it is
unreachable, so `npm test` stays green without Postgres):

```bash
DATABASE_URL=postgres://relay:relay@127.0.0.1:55432/relay npm run test:pg   # bash
```

### Run a 2-instance cluster

[`scripts/dev-cluster.mjs`](./scripts/dev-cluster.mjs) (zero-dep, `node:child_process`)
documents and can launch two instances — **A** on `4700` and **B** on `4701` —
both with `RELAY_STORAGE=postgres` + `RELAY_BROADCAST=redis`, a **shared**
`RELAY_ADMIN_TOKEN`, and distinct `RELAY_INSTANCE_ID` (`relay-A` / `relay-B`):

```bash
npm run cluster             # print the exact per-instance commands (bash + PowerShell) and exit
node scripts/dev-cluster.mjs spawn   # actually launch BOTH (Ctrl-C stops both; output prefixed [A]/[B])
```

**What it proves:** mint a client token on instance **B**, enroll a runner that
dials instance **A**, then subscribe + send a command from **B**. The command is
routed **B→A** over `relay:route` to the owning instance, which drives its local
runner; A's resulting `RunnerEvent`s fan back out to B's subscriber over
`relay:events` — all over one shared Postgres event log. A client on B thus
watches and commands a runner on A with **no protocol change**.

---

## Project layout

| Path                         | Responsibility                                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `src/protocol.ts`            | **Full wire protocol.** Zod schemas + inferred types: the pass-through `RunnerEvent` envelope + typed catalogue, client frames + REST DTOs, auth/admin DTOs, and both runner-gateway frame unions. `PROTOCOL_VERSION`. |
| `src/config.ts`              | Env-driven `Config` (`port`, `host`, `dbPath`, `adminToken`, token TTLs). Holds no API key.                            |
| `src/db.ts`                  | `StorageAdapter` interface + `SqliteStorage` (`node:sqlite`): runners, tokens (client + enrollment), projects, the event store, permission requests. **Only token hashes are stored.** |
| `src/db-postgres.ts`         | `PostgresStorage`: the `pg`-backed `StorageAdapter` for multi-instance deploys (schema mirrors SQLite; `RELAY_STORAGE=postgres`). |
| `src/broadcaster.ts`         | `Broadcaster` seam: `InMemoryBroadcaster` (single-instance no-op) + `RedisBroadcaster` (cross-instance event fan-out + command routing; `RELAY_BROADCAST=redis`). |
| `src/auth.ts`                | `AuthService`: teams/roles + mint/verify client tokens (team + role scoped), bootstrap teams, mint/consume one-time enrollment tokens, verify runner tokens, constant-time admin guard, secret encrypt/decrypt. |
| `src/crypto-secrets.ts`      | `SecretsCrypto`: AES-256-GCM at-rest encryption for project secrets (self-contained `iv\|tag\|ciphertext` blob; tamper-detecting) + `RELAY_SECRETS_KEY` loading/derivation. |
| `src/registry.ts`            | `ProjectRegistry`: durable project ↔ runner binding + in-memory online presence; annotates each `ProjectSummary` with `online`. |
| `src/eventstore.ts`          | `EventStore`: envelope-validated `append` + replay pages (`readRun` with the `sinceSeq` window and `nextSeq` cursor; `latestRunPage`). |
| `src/permissions.ts`         | `PermissionTracker`: permission-request lifecycle (`pending → resolved`, one-way) + an in-memory open-per-run index.   |
| `src/hub.ts`                 | `Hub`: the transport-agnostic message bus — runner registration, client subscriptions + fan-out, command correlation, `decide` / `interrupt`. |
| `src/runner-gateway.ts`      | `RunnerGateway`: the `/runner` dial-in WebSocket — `enroll`/`hello` handshake, registration, heartbeat.                |
| `src/client-gateway.ts`      | `ClientGateway`: the client REST + `/ws` surface — auth, zod validation, routing, catch-up on subscribe.              |
| `src/server.ts`              | `RelayServer`: the composition root — one `node:http` server splits `/runner`, `/ws`, and REST; wires the service layer. |
| `src/index.ts`               | Entrypoint: `loadConfig()`, start the server, graceful shutdown on SIGINT/SIGTERM (`npm start`).                       |
| `bin/control-relay.mjs`      | Thin launcher: runs the compiled `dist/` build if present, else the TS source via `tsx`.                              |
| `scripts/web-test-client.mjs`| Headless web test-client (`npm run web-client`) — the Phase-3 exit-criterion proof, talking to the relay only.         |
| `test/protocol.test.ts`      | Round-trip / rejection tests for every wire schema (envelope + pass-through, client frames, REST + auth DTOs, both gateway frame unions). |
| `test/storage.test.ts`       | `SqliteStorage` + `EventStore`: token create/verify, enrollment consume-once, project upsert/list/bind, event append + replay, permission create/resolve. |
| `test/storage-postgres.test.ts`| The SAME core storage assertions against `PostgresStorage` over a live `DATABASE_URL` (skips gracefully if unreachable). |
| `test/hub.test.ts`           | `Hub` routing with fake send-callbacks over an in-memory store: fan-out, command correlation, `decide`/`interrupt`.    |
| `test/crypto-secrets.test.ts`| `SecretsCrypto`: AES-256-GCM round-trip, fresh-IV semantic security, tamper/​wrong-key rejection, key parsing + dev-fallback flag. |
| `test/secrets.test.ts`       | The **secrets vault** end-to-end: `SecretsCrypto` × `SqliteStorage` — `createSecret` stores ciphertext (stored value ≠ plaintext), `listSecretsMeta` hides values, `getSecretsCiphertext` + decrypt round-trip, `deleteSecret`. |
| `test/auth-teams.test.ts`    | `AuthService` teams/roles: `roleAtLeast`/`resolveRole`, default-team owner minting, `bootstrapTeam`, `mintTeamToken`, legacy-token back-compat, wired secret crypto. |
| `test/roles.test.ts`         | `AuthService` × in-memory `SqliteStorage`: role ordering, `bootstrapTeam` owner token, `mintTeamToken` member/admin, `verifyClientToken` `{teamId, role}`, legacy/no-team → default-team owner. |
| `scripts/dev-cluster.mjs`    | Zero-dep helper that documents (and can `spawn`) a two-instance Postgres+Redis cluster (`npm run cluster`).            |

---

## Verify

```bash
npm run typecheck   # tsc --noEmit — strict; no drift between zod schemas and inferred types
npm test            # node --test over protocol + storage + crypto/secrets + auth/roles + hub (91 tests)
```

Both are offline and deterministic (no live SDK, network, or Claude login — the
storage/secrets/roles tests run against a `:memory:` DB and the hub tests use fake
send callbacks). The Postgres storage suite
([`test/storage-postgres.test.ts`](./test/storage-postgres.test.ts)) is the one
exception: it needs a live `DATABASE_URL` and adds its own assertions when one is
reachable, otherwise it **skips gracefully** so `npm test` stays green without
Postgres. Run it explicitly with `npm run test:pg` (see
[Storage backends & scaling](#storage-backends--scaling-phase-5)). For a live
end-to-end check, run the
[four-process flow](#the-full-local-end-to-end-4-processes-on-localhost).

---

## What's next

**Phase 4 — the mobile app** — is the experience layer on top of this relay: a
chat-styled project list with status dots, a project thread with streamed replies
and inline approve/deny, a per-project dashboard, and push notifications. Because
the wire contract is frozen, the app speaks these exact frames.

See **../BUILD-PLAN.md** for the full phased roadmap.
