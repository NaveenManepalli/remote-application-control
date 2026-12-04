# Deploying the Control Relay to Fly.io (Production — Phase P-A)

> **The no-Tailscale path.** This hosts the **relay** on Fly so your phone reaches
> it at a fixed `https://<app>.fly.dev` URL from anywhere, and your machine's
> **runner dials OUT** to it (no inbound ports, no mesh). It replaces the local
> relay half of `scripts/personal-beta.mjs`; the **runner + bridge still run on
> your machine** (they need your Claude Code login and your files on disk).
>
> Companion: PRODUCTION-BUILD-PLAN.md (the roadmap),
> [DEPLOYMENT.md](DEPLOYMENT.md) (host-agnostic / Docker), and the app manifest
> [`control-relay/fly.toml`](../control-relay/fly.toml).

---

## What you get

```
  Phone (Expo)  ──https/wss──▶  Fly edge (TLS)  ──http──▶  Control Relay (Fly machine)
                                                              │  Fly Postgres (durable state)
  Your machine  ──wss dial-out (runner bridge)──────────────▶┘
```

- **One Fly machine** running the relay, in front of **Fly Postgres**.
- **In-memory broadcast** (no Redis) — correct + cheapest for a single machine, and
  it keeps the **orphaned-run reconciliation** feature on. (Redis is only needed to
  run **more than one** relay machine — see [Scaling](#scaling-beyond-one-machine).)
- TLS at Fly's edge; the relay's **exposure gate** is satisfied by
  `RELAY_TRUST_PROXY=1` (already in `fly.toml`).

---

## Prerequisites

1. **Fly CLI** — already installed here (`fly version`). Otherwise: https://fly.io/docs/flyctl/install/
2. **A Fly account** + `fly auth login`.
3. Nothing else — no domain, no cert (Fly gives you `*.fly.dev` + TLS free).

---

## Step 1 — Create the app

From the repo root:

```bash
cd control-relay
# Edit fly.toml first: set a UNIQUE `app` name and your `primary_region`
#   (list regions with: fly platform regions)
fly apps create rac-control-relay        # use the SAME name you put in fly.toml
```

> Don't run `fly launch` (it tries to auto-detect + overwrite `fly.toml`). We already
> have a hand-tuned manifest; `fly apps create` + `fly deploy` uses it as-is.

## Step 2 — Provision Postgres and attach it

```bash
fly postgres create --name rac-relay-db --region iad   # same region as the app
fly postgres attach rac-relay-db --app rac-control-relay
```

`attach` creates a database + user and **sets the `DATABASE_URL` secret** on the app
automatically — which is exactly what `RELAY_STORAGE=postgres` reads (`config.ts` reads
the env var `DATABASE_URL` verbatim). Nothing else to do.

> **flyctl version note:** Fly is moving from the legacy unmanaged "Fly Postgres"
> (`fly postgres …`) to **Managed Postgres** (`fly mpg create` / `fly mpg attach`). If
> `fly postgres` warns or is gone on your flyctl, use the `fly mpg` equivalents — they
> also set the `DATABASE_URL` secret. Either way, confirm it landed with
> `fly secrets list --app rac-control-relay` (you should see `DATABASE_URL`).
>
> **External Postgres (Neon/Supabase/RDS) instead?** Just set the secret yourself:
> `fly secrets set DATABASE_URL="postgres://…?sslmode=require"`. Include `sslmode=require`
> — an external DB needs TLS (the relay's pool connects with whatever the URL specifies;
> Fly's own internal `DATABASE_URL` is plaintext over Fly's private encrypted network,
> which is correct).

## Step 3 — Set the two required secrets

The relay's exposure gate **refuses to boot** on a public host without a real admin
token and a real at-rest secrets key. Generate strong values and set them:

```bash
fly secrets set \
  RELAY_ADMIN_TOKEN="$(openssl rand -hex 24)" \
  RELAY_SECRETS_KEY="$(openssl rand -hex 32)" \
  --app rac-control-relay
```

- `RELAY_ADMIN_TOKEN` — guards token minting (you'll use it once to pair the phone).
- `RELAY_SECRETS_KEY` — 32 bytes (64 hex) AES-256 key for the per-project secrets vault.
  **Keep both safe.** Changing `RELAY_SECRETS_KEY` later makes existing stored secrets
  undecryptable (by design — SEC-10 fault-isolates that, but the values are lost).

> On Windows PowerShell without `openssl`, generate with Node:
> `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"` (admin) and
> `...randomBytes(32)...` (key), then `fly secrets set RELAY_ADMIN_TOKEN=... RELAY_SECRETS_KEY=...`.

## Step 4 — Deploy

```bash
# from control-relay/  (fly.toml points build.dockerfile at ../deploy/Dockerfile.control-relay;
# the build CONTEXT is this dir, exactly like docker-compose.yml)
fly deploy

# If the Fly REMOTE builder rejects the out-of-context Dockerfile, build with your
# LOCAL Docker instead (this is the exact `docker build -f ../deploy/... .` verified
# in this repo, so it always works):
fly deploy --local-only
```

Fly builds the multi-stage image, runs the exposure gate, connects to Postgres, and
starts one machine. First deploy pulls the base image + installs deps, so give it a few
minutes.

> The image only `COPY`s `package*.json`, `tsconfig.json`, and `src/` — all inside the
> `control-relay/` context — so the Dockerfile living one level up in `deploy/` is fine
> for buildkit. `--local-only` removes any doubt (it uses the local build that's been
> verified here).

## Step 5 — Verify

```bash
fly status --app rac-control-relay
curl https://rac-control-relay.fly.dev/health
# → {"ok":true,"name":"@rac/control-relay","protocolVersion":1,...}
fly logs --app rac-control-relay        # should show: storage postgres · bind ROUTABLE · transport plaintext (TLS at upstream proxy)
```

If `/health` is 200 and the logs show **no dev-default warnings** (admin token /
secrets key), the exposure gate passed and you're production-configured.

---

## Step 6 — Point your machine + phone at the cloud relay

**Runner bridge (on your machine)** — same as the personal beta, but dialing the Fly URL
instead of a tailnet IP. First mint a one-time enrollment token from the relay admin API:

```bash
# from your machine (using the RELAY_ADMIN_TOKEN you set in Step 3):
curl -X POST https://rac-control-relay.fly.dev/admin/enrollment-tokens \
  -H "authorization: Bearer <RELAY_ADMIN_TOKEN>" -H "content-type: application/json" -d '{}'
# → { "enrollmentToken": "et_…", ... }

# start the runner (agent-runner/) if it isn't up, then the bridge dialing Fly over WSS:
cd agent-runner
RELAY_URL=wss://rac-control-relay.fly.dev RUNNER_API=http://127.0.0.1:4600 \
  RUNNER_ENROLLMENT_TOKEN=et_… npm run bridge
```

> PowerShell: `$env:RELAY_URL="wss://rac-control-relay.fly.dev"; $env:RUNNER_API="http://127.0.0.1:4600"; $env:RUNNER_ENROLLMENT_TOKEN="et_…"; npm run bridge`

**Phone (Expo)** — on the Connect screen, point it at the Fly URL and paste the admin
token once (the app mints itself a client token):

```
relay base URL:  https://rac-control-relay.fly.dev
token:           <RELAY_ADMIN_TOKEN>   (used once to mint a client token)
```

Send a prompt — a real Claude turn streams back **through the cloud, over the public
internet, with no Tailscale and no IP typed**. That's the P-A exit criterion met.

> This still uses the admin-token pairing of the beta. **Phase P-B** replaces it with
> Google sign-in + machine discovery (no token typed); **P-C** replaces the bridge
> terminal with the VS Code extension. See the production plan.

---

## Scaling beyond one machine

The relay is a **stateless broker** — to run N replicas you only add a shared fan-out bus:

```bash
fly redis create                              # Upstash Redis (managed); note the rediss:// URL
fly secrets set REDIS_URL="rediss://…" --app rac-control-relay
# in fly.toml set:  RELAY_BROADCAST = "redis"
fly deploy
fly scale count 2 --app rac-control-relay     # now 2 machines share PG + route/fan-out via Redis
```

With Redis, a client on one machine can drive a runner whose live WS is held by another
(cross-instance routing) and events fan out to all.

> **Only flip `RELAY_BROADCAST=redis` when you actually run ≥2 machines.** The
> orphaned-run reconciliation sweep is gated on the broadcaster **type** (it runs only
> under the in-memory broadcaster), NOT on the machine count. So `redis` on a *single*
> machine buys nothing **and silently turns reconciliation off** — leaving a client
> potentially stranded on a dead permission prompt after a restart. On a genuine
> multi-machine deployment, reconciliation is intentionally off (it isn't multi-instance
> safe); there, rely on the runner's own durable event store + reconnect for recovery.

---

## Operating notes

- **Never scale to zero.** `auto_stop_machines=false` + `min_machines_running=1` are set
  because the relay holds the runner's long-lived dial-out WebSocket; a stopped machine
  drops it. (The runner auto-reconnects, but you'd miss events during the gap.)
- **Secrets / config changes** (`fly secrets set`, `fly.toml` env) require a redeploy /
  machine restart to take effect. Postgres state survives restarts.
- **CORS:** native mobile clients send no `Origin`, so no CORS config is needed. If you use
  the Expo **web** client, set `RELAY_CORS_ORIGINS` to its origin (a warning in the logs
  reminds you).
- **Logs / audit:** `fly logs`; the relay's Postgres event store is the durable audit trail.
- **Cost:** one `shared-cpu-1x` machine + a small Postgres is a few dollars/month; no Redis
  on the single-machine default.
- **Rollback:** `fly releases` + `fly deploy --image <previous>` (or `fly releases rollback`).

---

## Troubleshooting

| Symptom | Cause / fix |
|--------|-------------|
| Machine crash-loops on boot; logs say *"Refusing to bind … insecure configuration"* | The exposure gate: a required secret is missing. Confirm `RELAY_ADMIN_TOKEN` + `RELAY_SECRETS_KEY` secrets are set and `RELAY_TRUST_PROXY=1` is in `fly.toml`. |
| Logs say *"Storage is set to 'postgres' but DATABASE_URL is not set"* | `fly postgres attach` didn't run (or the app name was wrong). Re-attach; confirm `fly secrets list` shows `DATABASE_URL`. |
| `/health` OK but the phone can't connect | Use `https://` (not `http://`) and the exact `<app>.fly.dev` host; `force_https=true` rejects plaintext. |
| Build fails: *dockerfile not within build context* (Fly remote builder) | Build with your **local Docker** instead — this is the exact build verified in this repo: from `control-relay/`, run `fly deploy --local-only`. (Requires Docker running locally, which you have.) |
| Runner won't enroll | Enrollment tokens are one-time + short-TTL (15 min). Mint a fresh one right before starting the bridge. |
