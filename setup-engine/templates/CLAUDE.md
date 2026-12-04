# %%PROJECT_NAME%% — agent brief

%%PROJECT_TAGLINE%% Read this file first, then the pointers below, before writing any code.

## Layers

Where things live and who owns what.

| Directory | Stack | Role | Log tag |
|-----------|-------|------|---------|
%%#each LAYERS%%
| `%%LAYER_DIR%%/` | %%LAYER_STACK%% | %%LAYER_ROLE%% | `%%LAYER_TAG%%` |
%%/each%%

## Read these first

1. `README.md` — what this is + quickstart.
2. `MEMORY.md` — ports, decisions, environment facts; the resume index.
3. `%%DEV_LOG_RELPATH%%` — phase board + dated timeline (newest on top).
4. `%%TECH_DOC_PATH%%` — high-level design: services, data flow, topology.

## How to run

One command boots the whole stack:

```
%%RUNNER_CMD%%
```

Stop it with `%%STOP_CMD%%`. First run: see `README.md` for the per-layer installs.

Ports at a glance: %%SERVICE_PORTS%%.

| Service | URL | Port | Health |
|---------|-----|------|--------|
%%#each SERVICES%%
| %%SERVICE_LABEL%% | %%SERVICE_URL%% | %%SERVICE_PORT%% | `%%SERVICE_HEALTH_PATH%%` |
%%/each%%

## Conventions (do these every session)

- **Living docs, same session.** When code, design, schema, or infra changes, update the matching doc in the *same* session. Stale docs = broken process.
- **Dev log, newest on top.** Add one dated row per work session to `%%DEV_LOG_RELPATH%%`. Tag the layer — one of `%%LAYER_TAGS%%`. Append only; never rewrite history — correct a mistake with a new row.
- **Log-line shape.** Every entry answers: *when · what · for which feature · what it connects to · status* (one of `%%STATUS_ENUM%%`).
- **Frozen test reports.** After each slice: extend specs → run them → copy the template to `%%TEST_DOCS_PATH%%/test-vN.md` → fill with **real** results → **never edit that file again**. Index it in that folder's `README.md`.
- **Dashboard.** Bump the `DATA` block in `dashboard.html` after each slice; re-render headless and confirm zero JS errors before calling it done.
- **Security log.** Record every finding in `%%SECURITY_FINDINGS_PATH%%` as `SEC-N` with severity + status; update the status when it's fixed.
- **No silent scope cuts.** If something is stubbed or placeholder, say so in the log *and* the dashboard (e.g. "real X pending GPU/cloud").
- **Real timestamps.** Use the actual date + time, never a placeholder.

## Phases

Live status in `%%DEV_LOG_RELPATH%%`.

| Phase | Name | Status | Focus |
|-------|------|--------|-------|
%%#each PHASES%%
| %%PHASE_ID%% | %%PHASE_NAME%% | `%%PHASE_STATUS%%` | %%PHASE_DESC%% |
%%/each%%
