# Go-Live Runbook (Beta) — Remote Application Control

> An **honest** beta go-live plan. This is a working control-plane stub with a
> real, verified localhost loop — **not** a hardened SaaS. It tells you exactly
> what is done, what you must stand up yourself, and how to prove a live turn
> works before letting anyone in. Companion to
> [`DEPLOYMENT.md`](./DEPLOYMENT.md),
> `../developer-docs/INFRA-MANAGEMENT.md`,
> and `../security/SECURITY-FINDINGS.md`.

---

## Current status (honest)

| Area | State |
|------|-------|
| **Phases 0–4** | ✅ Done + verified — plan, Setup Engine, Agent Runner (:4600), Control Relay (:4700), Mobile App. A real Claude turn has been driven end-to-end through the four-process loop. |
| **P5 — durable storage** | ✅ Done + verified — async `StorageAdapter`, `PostgresStorage`, and a Redis broadcaster. A 2-instance relay cluster shared Postgres+Redis: a client on relay-b drove a runner owned by relay-a (command routed b→a, events fanned a→b); 84 events + the project survived a relay restart (replayed from Postgres). |
| **P5 — teams / roles / secrets vault** | ✅ Done + verified — multi-tenant teams + owner/admin/member roles + an AES-256-GCM per-project secrets vault with server-side injection into runs. |
| **P5 — remainder** | ⬜ Deferred — cloud runner provisioning, push (FCM/APNs), live dashboard feed. |
| **Transport security** | 🟡 Partly built — the relay serves **native TLS (HTTPS/WSS, ≥1.2)** or sits behind a TLS ingress, **per-IP rate limiting** guards `/admin`/`/ws`/`/runner`, and an **exposure gate** refuses an insecure routable bind. Still needed for go-live: real managed TLS certs/ingress + a shared (Redis/WAF) rate limiter for multi-replica. |

So: the **software** for a scalable control plane exists and is proven on
localhost + a single-box 2-instance cluster. Go-live is about standing up the
**infrastructure** around it (managed datastores, TLS, a trusted runner box) — not
new features.

---

## Hard dependencies (must exist before go-live)

| Dependency | Why it's required | Owner / how |
|-----------|-------------------|-------------|
| **Managed Postgres** | Durable store for tokens, registry, and the replayable event store; required for >1 relay instance. | Provision (RDS / Cloud SQL / managed pg). Set `DATABASE_URL`, `RELAY_STORAGE=postgres`. |
| **Managed Redis** | Cross-instance event fan-out + command routing; required for >1 relay instance. | Provision managed Redis. Set `REDIS_URL`, `RELAY_BROADCAST=redis`. |
| **TLS (certs or ingress)** | The relay now *supports* TLS and the exposure gate *requires* it on a routable bind (**SEC-2**), but you still supply the material. | Native: `RELAY_TLS_CERT_FILE`+`RELAY_TLS_KEY_FILE`. Or terminate at an ingress and set `RELAY_TRUST_PROXY=1` (+ `RELAY_TRUSTED_PROXY_HOPS`). |
| **A strong `RELAY_ADMIN_TOKEN`** | The unset default is a KNOWN public value (**SEC-1**); it mints every other token. | `openssl rand -hex 24`, stored in the platform secret store — never committed. |
| **A strong `RELAY_SECRETS_KEY`** | At-rest key for the secrets vault; the unset default is derived + guessable (**SEC-7**). Required on a routable bind. | `openssl rand -hex 32`, in the secret store. Rotating it re-encrypts stored secrets (not yet automated). |
| **A trusted runner box (VM/dev box)** | The runner needs the **host Claude Code login** (no API key) and the **project workspaces on disk**; it is not a stateless cloud container. | A box you control, logged into Claude Code, with the repos present. Runs `npm start` + `npm run bridge` (dials OUT — no inbound port). |
| **Claude Code login on that box** | The Agent SDK spawns `claude` and drives real, billable turns using this login. | Log the box into Claude Code once; the runner inherits it. |

See `../security/SECURITY-FINDINGS.md` — SEC-1
(admin token), SEC-2 (TLS), SEC-3 (secrets vault), SEC-4 (rate limiting), SEC-5
(permission bypass) are all in scope here.

---

## Go-live phases

### P0 — Provision the datastores
- Stand up managed Postgres + Redis. Capture `DATABASE_URL` / `REDIS_URL` into the
  secret store.
- Smoke: from a jump host, `psql "$DATABASE_URL" -c 'select 1'` and
  `redis-cli -u "$REDIS_URL" ping`.
- The relay creates its own schema on boot (`storage.init()`); no manual migration.

### P1 — Deploy the relay behind TLS
- Deploy the `control-relay` image (`deploy/Dockerfile.control-relay`) with
  `RELAY_STORAGE=postgres`, `RELAY_BROADCAST=redis`, a distinct `RELAY_INSTANCE_ID`
  per replica, a strong `RELAY_ADMIN_TOKEN`, and a strong `RELAY_SECRETS_KEY`.
- Choose the transport (the exposure gate requires one on the `0.0.0.0` bind):
  terminate TLS at the ingress and set `RELAY_TRUST_PROXY=1` (+ `RELAY_TRUSTED_PROXY_HOPS`),
  **or** give the relay native certs via `RELAY_TLS_CERT_FILE`+`RELAY_TLS_KEY_FILE`.
  Expose publicly **only** through the TLS ingress. (`RELAY_ALLOW_INSECURE=1` is for
  trusted private networks only — do not use it for a public go-live.)
- Verify: `curl https://<relay-host>/health` → `{ ok: true, … }`. Scale to ≥2
  replicas and confirm both report healthy.

### P2 — Stand up a trusted runner VM + bridge
- On the trusted box (Claude Code logged in, repos present): `cd agent-runner &&
  npm start`, then register each project by absolute path (`POST /projects`).
- Mint a one-time enrollment token from the relay
  (`POST /admin/enrollment-tokens`, admin bearer), then start the bridge:
  `RELAY_URL=wss://<relay-host> RUNNER_API=http://127.0.0.1:4600
  RUNNER_ENROLLMENT_TOKEN=et_… RUNNER_NAME=… npm run bridge`.
- The bridge persists a durable token to
  `agent-runner/.runner-data/relay-bridge.json` and reconnects with a `hello`
  frame (delete that file to force a fresh enroll).
- Verify: the project shows `online` in `GET /projects` on the relay.

### P3 — Connect the mobile app
- Point the mobile app at `https://<relay-host>` and authenticate with the admin
  token (which mints a client token; the device stores only the client token,
  never the admin token).
- Verify: the project list loads and shows the runner **online**.

---

## Golden-path smoke test

Prove a **real turn** flows through all four processes before opening the doors.
This is the same loop verified on localhost (see INFRA-MANAGEMENT §2), now against
the deployed relay:

1. **Relay** up and healthy: `curl https://<relay-host>/health` → `ok: true`.
2. **Runner** up on the trusted box: `curl http://127.0.0.1:4600/health` → `ok`,
   project registered.
3. **Bridge** connected: the project reads `online` on the relay.
4. **Client** (mobile app or the headless `web-test-client`) connects with the
   admin token, opens the project thread, and sends a real prompt.
5. **Expect:** a live Claude turn streams back — assistant text, tool/file/command
   chips, an inline **permission request** you approve on the client, and a final
   `run.result` (success). Every event is appended to the relay event store
   (`GET /runs/:runId/events?since=seq`) — the audit trail.

If steps 1–5 pass, the deployment is live. If the turn stalls at the permission
step, that is **expected** — permissions are default-deny, human-in-the-loop
(**SEC-5**); approve on the client to continue.

---

## Rollback

The relay is **stateless** — all durable state is in EXTERNAL Postgres + Redis, so
rolling the relay back does not lose data.

- **Bad relay release:** redeploy the previous `control-relay` image tag. Because
  the event store, tokens, and registry live in Postgres, the prior image picks up
  exactly where it left off (durability is verified: a fresh relay replays all
  events from Postgres on boot).
- **Bad datastore change:** restore Postgres from its managed backup/snapshot;
  Redis holds only transient fan-out (no durable data) and can be flushed/restarted.
- **Runner issue:** stop the bridge on the trusted box — the relay marks the
  project `offline`; clients degrade gracefully (read history, no new turns).
  Restart `npm start` + `npm run bridge` to recover; the durable runner token means
  no re-enrollment is needed.

Rollback that touches the DB schema is **not** yet a solved problem — the relay
creates its schema idempotently on boot but there is no down-migration tooling.
Treat schema changes as forward-only for beta.

---

## Open items (tracked elsewhere, not blocking a gated beta)

- **Cloud runner provisioning** — VM-per-project with a managed login (deferred).
- **Push notifications** — FCM/APNs backend (mobile stubs only).
- **Teams / per-project secrets vault** — multi-tenant + server-side secret
  injection (**SEC-3**).
- **Rate limiting / lockout** on auth + admin endpoints (**SEC-4**).
- **Real auth provider** (OAuth/OIDC/user accounts) to replace the single-admin
  bearer model (**SEC-1**).
- **Down-migration tooling** for the relay schema.

Each is logged in
`../developer-docs/INFRA-MANAGEMENT.md` §9
and/or `../security/SECURITY-FINDINGS.md`.
