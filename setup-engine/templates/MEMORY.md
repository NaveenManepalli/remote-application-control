# %%PROJECT_NAME%% — Agent Memory (`MEMORY.md`)

> **Fast-lookup fact sheet** for agents and humans — scan the tables, don't read prose.
> **This file is the single source of truth for ports.** If `%%INFRA_DOC_PATH%%`, the
> compose file, or any `.env` disagree with the [Ports](#ports--single-source-of-truth)
> table below, **this file wins** — reconcile them to match it.

---

## Identity

| Field | Value |
|-------|-------|
| Project | %%PROJECT_NAME%% (`%%PROJECT_SLUG%%`) |
| Version · status | %%VERSION%% · %%PROJECT_STATUS%% |
| Scaffolded | %%SCAFFOLD_DATE%% (%%TIMEZONE%%) |
| Source of record | `%%SOURCE_REF%%` |
| Env-var prefix | `%%ENV_PREFIX%%_*` |
| Tagline | %%PROJECT_TAGLINE%% |

---

## Ports — single source of truth

One-line summary: **%%SERVICE_PORTS%%**

Ports are pinned **off the common defaults** so a fresh checkout runs even when other
local services (or a host-installed database) are already listening.

| Service | Dir | Port | Why off-default |
|---------|-----|------|-----------------|
| Frontend | `%%FRONTEND_DIR%%` | %%FRONTEND_PORT%% | Conventional web-dev port — listed here so a clash surfaces immediately instead of silently. |
| Backend / API | `%%BACKEND_DIR%%` | %%BACKEND_PORT%% | Off 8080/8000 to dodge other local HTTP servers and proxies. |
| Database (%%DB_ENGINE%%) | — | %%DB_HOST_PORT%% | Off 5432 so a host-installed %%DB_ENGINE%% can run alongside the container. |
%%#if ML%%| ML service | `%%ML_DIR%%` | %%ML_PORT%% | Off 8000 — the uvicorn/FastAPI default — so it never collides with the API or another Python app. |
%%/if%%

### Live services (derived from the dev runner)

| Service | Port | Local URL | Health check | Start |
|---------|------|-----------|--------------|-------|
%%#each SERVICES%%| %%SERVICE_LABEL%% | %%SERVICE_PORT%% | %%SERVICE_URL%% | `%%SERVICE_HEALTH_PATH%%` | `%%SERVICE_DIR%%` → `%%SERVICE_START_CMD%%` |
%%/each%%

**Infra:** `%%COMPOSE_FILE%%` brings up **%%INFRA_COMPOSE_SERVICES%%**; tear down with `%%INFRA_TEARDOWN_HINT%%`.
%%#if OBJECT_STORE%%
- Object storage is enabled — bucket + credentials live under `%%ENV_PREFIX%%_S3_*` in `%%ENV_EXAMPLE_PATH%%`.
%%/if%%
%%#if QUEUE%%
- A message queue is enabled — broker URL lives under `%%ENV_PREFIX%%_QUEUE_*` in `%%ENV_EXAMPLE_PATH%%`.
%%/if%%

---

## OS / shell reality

| Fact | Detail |
|------|--------|
| Primary OS / shell | **Windows + PowerShell.** The `.ps1` scripts are the canonical runners. |
| POSIX mirror | Every `scripts/*.ps1` has a `scripts/*.sh` twin for macOS/Linux/bash — swap `.ps1` → `.sh`. |
| `cmd.exe` caveat | **No `&&` chaining and no `#` comments.** Do **not** paste POSIX one-liners into `cmd.exe`; use PowerShell or the `.sh` mirror. |
| Paths | Prefer forward slashes in scripts; PowerShell accepts both. Quote paths with spaces. |

---

## Run it

**One command (boots the whole stack):** `%%RUNNER_CMD%%`  ·  **Stop:** `%%STOP_CMD%%`

First-run steps (in order):

1. Copy the env reference and fill in values — `%%ENV_EXAMPLE_PATH%%` → `.env` (PowerShell: `Copy-Item %%ENV_EXAMPLE_PATH%% .env`).
2. Start infra + all services with the one-command runner: `%%RUNNER_CMD%%`.
3. Confirm health: hit each service's health path from the [Live services](#live-services-derived-from-the-dev-runner) table.
4. Log in with the seeded **dev-only** admin: `%%DEV_ADMIN%%` (never valid in prod).
5. When done: `%%STOP_CMD%%` (or `%%INFRA_TEARDOWN_HINT%%` to drop volumes too).

---

## Environments & secrets

| | Frontend | API |
|---|----------|-----|
| **Dev** | `http://localhost:%%FRONTEND_PORT%%` | `http://localhost:%%BACKEND_PORT%%` |
| **Prod** | `https://%%PROD_APP_DOMAIN%%` | `https://%%PROD_API_DOMAIN%%` |

- **Cloud target:** %%CLOUD_PROVIDER%%.
- **Secrets come from `%%ENV_EXAMPLE_PATH%%` — the checked-in reference is placeholders only; the real `.env` is *never committed*.** The dev DB password (`%%DB_PASSWORD%%`) and dev admin are placeholders, invalid in prod.
- `%%PROD_GUARD_NAME%%` refuses to boot prod against dev defaults.

**Key env vars:**

| Var | Purpose |
|-----|---------|
| `%%FRONTEND_API_BASE_VAR%%` | The API base URL the frontend calls. |
| `%%BACKEND_PROFILE_VAR%%` | Selects the backend runtime profile (dev/prod). |
| `%%ENV_PREFIX%%_*` | All app-scoped vars — documented in `%%ENV_EXAMPLE_PATH%%`. |

---

## Database quick facts

| Field | Value |
|-------|-------|
| Engine | %%DB_ENGINE%% %%POSTGRES_VERSION%% |
| Name / user | `%%DB_NAME%%` / `%%DB_USER%%` |
| Host port | %%DB_HOST_PORT%% (see [Ports](#ports--single-source-of-truth)) |
| Conventions | %%DB_CONVENTIONS%% |

---

## Decisions index & doc map

- **Decisions log (authoritative):** `%%DECISIONS_DOC%%`
- **Master / technical spec:** `%%MASTER_DOC%%`

| Doc | Path |
|-----|------|
| Infra · ports · deploy notes | `%%INFRA_DOC_PATH%%` |
| High-level design | `%%TECH_DOC_PATH%%` |
| Low-level design | `%%LLD_PATH%%` |
| Development log | `%%DEV_LOG_RELPATH%%` |
| CI workflow | `%%CI_WORKFLOW_PATH%%` |
| Security findings | `%%SECURITY_FINDINGS_PATH%%` |
| Frozen test reports | `%%TEST_DOCS_PATH%%` |
| Env reference | `%%ENV_EXAMPLE_PATH%%` |
%%#if WITH_DEMO%%

**Recent decisions (illustrative seed — replace):**

| ID | Decision | Date | Link |
|----|----------|------|------|
| D-001 | Ports pinned off common defaults; `MEMORY.md` is the authoritative source. | %%SCAFFOLD_DATE%% | `%%DECISIONS_DOC%%` |
%%/if%%
