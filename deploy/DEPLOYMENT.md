# Deployment — Remote Application Control

> **Phase-8 deploy stubs.** This guide covers what is actually buildable today:
> containerizing the **control-relay** (the scalable broker) and running the
> **agent-runner** on a trusted dev box / VM via the bridge. It is honest about the
> gaps — see [§4 Known gaps](#4-known-gaps--not-yet-done). Companion to
> `../developer-docs/INFRA-MANAGEMENT.md`
> and `../security/SECURITY-FINDINGS.md`.

**System shape in one line:** the **control-relay** is a stateless broker that
scales horizontally behind Postgres + Redis; the **agent-runner** is NOT (it reuses
the host's Claude Code login and the on-disk workspaces), so it runs on a trusted
box and dials OUT to the relay. Clients (mobile app / web-test-client) connect to
the relay.

```
  mobile app / web client ──► control-relay (:4700, N replicas) ──► agent-runner (:4600, dev box)
                                    │  Postgres (durable store)          │  Claude Code login
                                    └► Redis (cross-instance fan-out)    └► project workspaces on disk
                                                          ▲ runner dials OUT via `npm run bridge`
```

---

## 1. Build images

Two images live under `deploy/`. Build them via compose (recommended — the build
context is wired for you) or directly with Docker.

```bash
# From the repo root — builds the control-relay image used by the control plane:
docker compose build control-relay

# The agent-runner image is a self-hosted-VM stub (see §3 + its Dockerfile caveats);
# build it directly (context = the sub-project, Dockerfile = deploy/):
docker build -f deploy/Dockerfile.agent-runner -t rac/agent-runner ./agent-runner
```

Both images are **multi-stage**: stage 1 runs `npm ci` + `npm run build` (`tsc`);
stage 2 keeps only production deps + the compiled `dist/` and runs as the
non-root `node` user.

- **control-relay** runtime: `node --experimental-sqlite dist/src/index.js`. The
  `--experimental-sqlite` flag is required because `config.ts` imports the built-in
  `node:sqlite` adapter at load even in postgres mode (drop it once the project's
  Node ships node:sqlite flag-free).
- **agent-runner** runtime: `node dist/src/index.js` (the :4600 server). The
  bridge is the separate compiled entry `dist/src/relay-bridge.js`.

> **agent-runner honesty:** its Dockerfile has a top-of-file caveat block — the
> runner needs the **host Claude Code login** and the **project workspaces on
> disk**, so the container only makes sense on a **self-hosted VM** where you can
> mount both. It is not a fleet-scalable anonymous container. Read that block
> before deploying it.

---

## 2. Config + secrets

All configuration is environment variables — **no secret is committed**. Provide
them from your platform's secret store / an untracked `.env`, never from source.
Relay tokens are stored only as **sha-256 hashes**, so a leaked DB cannot
impersonate anyone.

> **Exposure gate (read first).** When `HOST` is routable (`0.0.0.0` or a real
> address — the container default), the relay **refuses to start** unless
> `RELAY_ADMIN_TOKEN` **and** `RELAY_SECRETS_KEY` are set **and** a transport is
> chosen (`RELAY_TLS_CERT_FILE`+`RELAY_TLS_KEY_FILE`, or `RELAY_TRUST_PROXY=1`
> behind a TLS ingress, or `RELAY_ALLOW_INSECURE=1` for a trusted private net).
> This is enforced in `config.ts assertSafeToServe` — a misconfigured container
> exits 1 rather than serving insecurely. `docker-compose.yml` sets a working set.

| Var | Component | Why it matters |
|-----|-----------|----------------|
| `RELAY_ADMIN_TOKEN` | control-relay | Bearer guarding `/admin/*` (mints client + runner-enrollment tokens). **Must be set** — when unset the relay falls back to a KNOWN, public dev value (SEC-1). Generate with `openssl rand -hex 24`. |
| `RELAY_SECRETS_KEY` | control-relay | AES-256-GCM key for the at-rest secrets vault (64-hex / base64 of 32 bytes). **Required for a routable bind** (SEC-7) — the unset fallback is derived + guessable. `openssl rand -hex 32`. |
| `RELAY_TLS_CERT_FILE` / `RELAY_TLS_KEY_FILE` | control-relay | PEM cert + key paths → serve **HTTPS/WSS** natively (TLS ≥ 1.2). One of the three transport options for a routable bind (SEC-2). |
| `RELAY_TRUST_PROXY` / `RELAY_TRUSTED_PROXY_HOPS` | control-relay | `1` = TLS terminates at an upstream ingress; trust the Nth-from-right `X-Forwarded-For` hop (`HOPS` = proxy count) for rate-limit keying. |
| `RELAY_ALLOW_INSECURE` | control-relay | `1` = permit **plaintext** on a routable host (trusted private network only). Waives ONLY the TLS requirement, never the token/key. |
| `RELAY_CORS_ORIGINS` / `RELAY_RATE_LIMIT_*` | control-relay | CORS Origin allowlist (default: reflect any) and per-IP rate limit on `/admin`,`/ws`,`/runner` (default 60/60s; SEC-4). |
| `DATABASE_URL` | control-relay | Postgres DSN, e.g. `postgres://relay:relay@postgres:5432/relay`. **Required when `RELAY_STORAGE=postgres`.** Contains the DB password — treat as a secret. |
| `REDIS_URL` | control-relay | Redis DSN, e.g. `redis://redis:6379`. **Required when `RELAY_BROADCAST=redis`** (cross-instance fan-out + command routing). |
| `RELAY_STORAGE` | control-relay | `sqlite` (default, single-instance, file-backed) or `postgres` (durable, multi-instance). Use `postgres` for any scaled/production deploy. |
| `RELAY_BROADCAST` | control-relay | `memory` (default, single-instance no-op) or `redis` (required once you run more than one relay replica). |
| `RELAY_INSTANCE_ID` | control-relay | Stable per-replica id (e.g. `relay-a`). Recorded as a runner's owning instance so a multi-node deployment routes commands to the node holding that runner's live connection. Set a **distinct** value per replica. |

Secondary knobs (safe defaults): `PORT`/`HOST` (relay `4700`, runner `4600`;
set `HOST=0.0.0.0` in a container so the published port is reachable),
`CLIENT_TOKEN_TTL_MS`, `ENROLLMENT_TOKEN_TTL_MS`, and — for the runner — `DATA_DIR`
and `DEFAULT_PERMISSION_MODE` (leave `default`; never `bypassPermissions` for
remote-driven runs, SEC-5). The full table is in
`INFRA-MANAGEMENT.md` §5. The runner uses
**no `ANTHROPIC_API_KEY`** — it inherits the machine's Claude Code login.

**The scaled control plane** is one command from the repo root:

```bash
RELAY_ADMIN_TOKEN=$(openssl rand -hex 24) \
RELAY_SECRETS_KEY=$(openssl rand -hex 32) docker compose up --build
```

(The compose file ships gate-satisfying dev defaults + `RELAY_ALLOW_INSECURE=1`, so
a bare `docker compose up` works on a laptop; override the two secrets — and swap
`ALLOW_INSECURE` for a TLS ingress — before any real exposure.)

This starts Postgres (volume-backed, health-gated), Redis, and one control-relay
replica wired to both (`RELAY_STORAGE=postgres`, `RELAY_BROADCAST=redis`). A
commented `relay-b` in [`../docker-compose.yml`](../docker-compose.yml) shows how
to add a second instance on `:4701` for the horizontal-scale demo.

---

## 3. Startup order + health

Bring the tiers up in dependency order:

1. **Postgres + Redis** — `docker compose up -d postgres redis`. Both have
   healthchecks; wait for `healthy` (`docker compose ps`).
2. **control-relay** — `docker compose up -d control-relay`. It `depends_on` the
   two datastores being **healthy**, so compose sequences this for you. Verify:
   ```bash
   curl http://127.0.0.1:4700/health     # { ok, name, version, protocolVersion, uptimeMs, runnersOnline }
   ```
3. **Dev-box runner + bridge** — on the trusted box (already logged into Claude
   Code, repos on disk):
   ```bash
   # a) start the local runner
   ( cd agent-runner && npm start )                 # http://127.0.0.1:4600
   curl http://127.0.0.1:4600/health

   # b) register a project (absolute path on THIS box)
   curl -X POST http://127.0.0.1:4600/projects \
     -H 'content-type: application/json' \
     -d '{"name":"My Repo","path":"/abs/path/to/repo"}'

   # c) mint a one-time enrollment token from the relay (admin bearer)
   curl -X POST http://<relay-host>:4700/admin/enrollment-tokens \
     -H "authorization: Bearer $RELAY_ADMIN_TOKEN" \
     -H 'content-type: application/json' -d '{"name":"devbox-runner"}'

   # d) start the bridge (dials OUT to the relay; persists a durable runner token
   #    to agent-runner/.runner-data/relay-bridge.json — delete it to re-enroll)
   ( cd agent-runner && RELAY_URL=ws://<relay-host>:4700 \
       RUNNER_API=http://127.0.0.1:4600 \
       RUNNER_ENROLLMENT_TOKEN=et_… RUNNER_NAME=devbox-runner npm run bridge )
   ```
4. **Clients** — the mobile app (`npx expo start`, run interactively) or the
   headless web-test-client connect to the relay with the admin token, which mints
   a client token. The relay annotates the project as `online` once the bridge is
   connected.

Health endpoints: `GET :4700/health` (relay) and `GET :4600/health` (runner).

---

## 4. Known gaps / not-yet-done

This is a **beta control-plane stub**, not a turnkey production deploy. Honest
gaps (cross-referenced to `../security/SECURITY-FINDINGS.md`):

| Gap | Status | Reference |
|-----|--------|-----------|
| **Cloud runner provisioning** | Not built. The runner runs on a trusted dev box / VM and dials out; there is no VM-per-project on-demand provisioner with a managed Claude login. | INFRA §9 |
| **Push notifications** | Stubbed in the mobile app; no FCM/APNs backend. | INFRA §9 |
| **Teams / multi-tenant + per-project secrets vault** | ✅ Built + verified. Multi-tenant teams + owner/admin/member roles + an AES-256-GCM per-project secrets vault with server-side injection. | **SEC-3** (fixed) |
| **TLS / ingress** | ✅ Supported + gate-enforced. The relay serves native HTTPS/WSS (`RELAY_TLS_*`, TLS ≥ 1.2) or sits behind a TLS ingress (`RELAY_TRUST_PROXY=1`); the exposure gate refuses a routable **plaintext** bind unless `RELAY_ALLOW_INSECURE=1`. | **SEC-2** (mitigated) |
| **Real auth provider** | Roll-our-own bearer tokens (hashed, one admin token mints the rest). No OAuth/OIDC/user accounts yet. Per-IP **rate limiting** now guards `/admin`,`/ws`,`/runner` (per-instance; SEC-4). | **SEC-1** (gated), **SEC-4** (mitigated) |
| **agent-runner containerization** | Best-effort image only; needs mounted host credentials + workspaces (self-hosted VM). Not a scalable anonymous container. | `deploy/Dockerfile.agent-runner` |

The **beta go-live plan** for closing the hard blockers (provision pg+redis, TLS,
a trusted runner VM, connect mobile) is in
[`GO-LIVE-RUNBOOK.md`](./GO-LIVE-RUNBOOK.md).

---

## 5. CI

Continuous integration lives at
[`../.github/workflows/ci.yml`](../.github/workflows/ci.yml) (push + PR on
`main`/`master`). It:

- Runs `npm ci` + `npm run typecheck` for **all four** sub-projects (Node 22).
- Runs `npm test` for **control-relay** (protocol · hub · storage, sqlite path,
  under `--experimental-sqlite`) and **mobile-app** (pure reducer), plus the
  offline **agent-runner** unit tests (protocol schemas + the SDK-message→event
  mapper — both offline; the runner's *live, billable* Claude turn is **not** in CI).
- Runs an **optional** job that stands up a `postgres:16` service container and
  runs the **Postgres storage test** (`npm run test:pg`) against it.
- Validates this repo's `docker compose config`.

What CI does **not** exercise: any real Claude turn (needs the host login + is
billable), the mobile Expo bundle/native build, and the end-to-end four-process
loop — those are verified by hand / on the dev box (see the
[go-live smoke test](./GO-LIVE-RUNBOOK.md#golden-path-smoke-test)).
