# %%PROJECT_NAME%% — Deployment

> Status: **%%PROJECT_STATUS%%**. This document covers production-shaped
> deployment. For local dev use the one-command runner (`%%RUNNER_CMD%%`) —
> full port/service notes live in the [infra doc](%%INFRA_DOC_PATH%%).

The app runs as a set of layers plus a managed **%%DB_ENGINE%%** database:

%%#each LAYERS%%
- **%%LAYER_DISPLAY_NAME%%** (`%%LAYER_DIR%%/`) — %%LAYER_STACK%%
%%/each%%

---

## 1. Build images

One image per layer; tag them under the project slug.

```bash
%%#each LAYERS%%
docker build -t %%PROJECT_SLUG%%/%%LAYER_DIR%% ./%%LAYER_DIR%%
%%/each%%
```

The web/frontend image bakes its API base **at build time** — add
`--build-arg %%FRONTEND_API_BASE_VAR%%=https://%%PROD_API_DOMAIN%%` to that
layer's build so the shipped bundle points at production.

> Images aren't built in every dev environment (registry pulls may be
> unavailable) — build in CI or a network-enabled host.

## 2. Configuration & secrets

All config is env-driven — see [.env.example](%%ENV_EXAMPLE_PATH%%). The
critical production values:

| Var | Why |
|-----|-----|
| `%%BACKEND_PROFILE_VAR%%=prod` | selects the production profile — enables **%%PROD_GUARD_NAME%%** (fails fast on insecure config) |
| `%%ENV_PREFIX%%_JWT_SECRET` | token-signing secret — strong, ≥32 chars, unique (SEC-N) |
| `%%ENV_PREFIX%%_WEB_ORIGINS` | real web origin(s) for CORS, **no `localhost`** (SEC-N) |
| `%%ENV_PREFIX%%_DB_URL` / `_DB_USER` / `_DB_PASSWORD` | managed %%DB_ENGINE%% connection |
| `%%ENV_PREFIX%%_ADMIN_BOOTSTRAP_*` | optional seeded admin — strong secret or leave unset (SEC-N) |
%%#if ML%%
| `%%ENV_PREFIX%%_ML_BASE_URL` | backend → ML service base URL |
%%/if%%
%%#if OBJECT_STORE%%
| `%%ENV_PREFIX%%_S3_ENDPOINT` / `_S3_BUCKET` | object storage endpoint + bucket (private; server-side encryption, SEC-N) |
%%/if%%
%%#if QUEUE%%
| `%%ENV_PREFIX%%_QUEUE_URL` | message-queue connection for async jobs |
%%/if%%

**Prod guard.** With `%%BACKEND_PROFILE_VAR%%=prod`, the backend **refuses to
start** if `%%ENV_PREFIX%%_JWT_SECRET` is the dev default or too short, if
`%%ENV_PREFIX%%_WEB_ORIGINS` contains `localhost`, or if a weak bootstrap
password is set. The seeded dev admin (`%%DEV_ADMIN%%`) is dev-only and never
valid in prod. This makes an insecure production boot impossible — it is
**%%PROD_GUARD_NAME%%**.

## 3. Order & health

Bring services up in dependency order; each must pass its health check before
the next starts.

1. **%%DB_ENGINE%%** — managed instance; run migrations (`%%MIGRATION_TOOL%%` on backend boot).
2. Then the application layers, each gated on its health endpoint:

| Service | URL | Health |
|---------|-----|--------|
%%#each SERVICES%%
| %%SERVICE_LABEL%% | %%SERVICE_URL%% | `%%SERVICE_HEALTH_PATH%%` |
%%/each%%

The web/frontend is served behind TLS; its API base
(`%%FRONTEND_API_BASE_VAR%%`) is baked at build time and points at
`https://%%PROD_API_DOMAIN%%`.

## 4. Known production gaps

Track these in the [security log](%%SECURITY_FINDINGS_PATH%%) as `SEC-N` and
clear them before go-live.

- **SEC-N** — token stored in the browser's `localStorage` (web) → revisit (httpOnly cookie / refresh-token flow).
%%#if OBJECT_STORE%%
- **SEC-N** — confirm objects are encrypted at rest and buckets are private (no public ACLs).
%%/if%%
%%#if QUEUE%%
- **SEC-N** — move long-running work off the request path onto the job queue (async, retryable).
%%/if%%
%%#if ML%%
- **SEC-N** — inference/training use placeholder executors; wire real GPU compute (swappable — no orchestration change).
%%/if%%
- Compliance — confirm hosting, data-residency, and legal sign-off for your domain before launch. Record each go/no-go in the [decisions log](%%DECISIONS_DOC%%).

## 5. CI

The [CI workflow](%%CI_WORKFLOW_PATH%%) builds every layer on push / PR:

%%#each LAYERS%%
- **%%LAYER_DISPLAY_NAME%%** — `%%BUILD_STEP%%`
%%/each%%

End-to-end tests need all services up — run them in a compose-based job or a
dedicated environment, not the unit-build job.

---

_Created %%SCAFFOLD_DATE%%._
