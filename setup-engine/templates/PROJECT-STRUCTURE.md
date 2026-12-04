# %%PROJECT_NAME%% — Project Structure

One-page map of the whole repository. Specs describe *what / why*; source folders
are *how*; `developer-docs/` track *the build*. This file is the **single source
for the repo tree** — regenerate it, don't hand-edit copies.

```
%%PROJECT_DIR%%/
├── CLAUDE.md                       # conventions + how to run; the agent reads this first
├── README.md                       # what it is, quickstart
├── .env.example                    # every env var, documented
├── dashboard.html                  # live, data-driven completion monitor
├── %%COMPOSE_FILE%%                 # local stack: %%INFRA_COMPOSE_SERVICES%%
├── .gitignore
│
├── docs/                           # product + technical specs (what / why)
│   ├── %%PROJECT_NAME_PASCAL%%-Technical-Documentation.md   # master spec (vision, scope, §decisions log)
│   └── <feature>-spec.md           # per-feature specs, added as needed
│
├── developer-docs/                 # the build's source of truth (how it got built)
│   ├── DEVELOPMENT-LOG.md           # phase board + dated timeline (newest on top)
│   ├── HIGH-LEVEL-DESIGN.md         # HLD
│   ├── LOW-LEVEL-DESIGN.md          # LLD
│   ├── INFRA-MANAGEMENT.md          # ports, services, deploy notes
│   ├── DESIGN-SYSTEM.md             # tokens, fonts, components
│   ├── logs/                        # one function-level log per layer
%%#each LAYERS%%
│   │   ├── %%LAYER_SLUG%%-log.md    # %%LAYER_DISPLAY_NAME%% — %%LAYER_STACK%%
%%/each%%
│   └── database/
│       ├── schema.sql
│       └── DB-CHANGELOG.md
│
├── %%TESTING_DIR%%/                 # the test app
│   ├── tests/                       # API + real-browser e2e
│   ├── fixtures/
│   └── testing-docs/                # FROZEN per-version reports (never edited)
│       ├── TEST-REPORT-TEMPLATE.md
│       ├── README.md                # index of all reports
│       └── test-v1.md, test-v2.md, …    # immutable snapshots
│
├── security/
│   └── SECURITY-FINDINGS.md         # SEC-N table: id, severity, status, fix
│
├── scripts/
│   ├── dev.ps1 · dev.sh             # one command: boot every service
│   └── stop-dev.ps1 · stop-dev.sh   # tear the stack back down
│
├── deploy/
│   ├── Dockerfile(s)
│   ├── DEPLOYMENT.md
│   └── GO-LIVE-RUNBOOK.md           # "what's left" handoff for prod
│
├── .github/workflows/ci.yml         # build + test on push
│
└── source dirs — one per layer:
%%#each LAYERS%%
    ├── %%LAYER_DIR%%/               # %%LAYER_DISPLAY_NAME%% — %%LAYER_STACK%% (:%%LAYER_PORT%%)
%%/each%%
```

## Run locally — one command
```powershell
.\%%RUNNER_CMD%%      # boots every service, each in its own window
```
```bash
./scripts/dev.sh      # same, on macOS / Linux
```
Opens: %%#each SERVICES%%**%%SERVICE_LABEL%%** %%SERVICE_URL%% · %%/each%%
Seeds a dev admin **%%DEV_ADMIN%%** (dev-only — never valid in prod). Stop the
stack with `.\%%STOP_CMD%%` (PowerShell) or `./scripts/stop-dev.sh` (bash).

First run — install each layer's deps once:
```bash
%%#each LAYERS%%
cd %%LAYER_DIR%% && %%INSTALL_STEP%%
%%/each%%
```

### Or manually (one terminal per service)
```powershell
docker compose up -d                # start infra: %%INFRA_COMPOSE_SERVICES%% (%%DB_ENGINE%% :%%DB_HOST_PORT%%)
%%#each SERVICES%%
cd %%SERVICE_DIR%%; %%SERVICE_START_CMD%%           # %%SERVICE_LABEL%% :%%SERVICE_PORT%%
%%/each%%
```
```bash
docker compose up -d                # start infra: %%INFRA_COMPOSE_SERVICES%% (%%DB_ENGINE%% :%%DB_HOST_PORT%%)
%%#each SERVICES%%
cd %%SERVICE_DIR%% && %%SERVICE_START_CMD%%         # %%SERVICE_LABEL%% :%%SERVICE_PORT%%
%%/each%%
```
> Local ports: backend **%%BACKEND_PORT%%**, frontend **%%FRONTEND_PORT%%**, %%DB_ENGINE%%
> **%%DB_HOST_PORT%%**%%#if ML%%, ml **%%ML_PORT%%**%%/if%% — one-line summary: **%%SERVICE_PORTS%%**.
> Chosen off the common defaults (3000 / 8000 / 8080 / 5432) to avoid clashing with
> other local services. On **cmd.exe** run each line in its own terminal (no `&&` / `;`).

## Build phases
Live status lives in [%%DEV_LOG_RELPATH%%](%%DEV_LOG_RELPATH%%); this board is the summary.

| Phase | Name | Status | Focus |
|-------|------|--------|-------|
%%#each PHASES%%
| `%%PHASE_ID%%` | %%PHASE_NAME%% | %%PHASE_STATUS%% | %%PHASE_DESC%% |
%%/each%%

_Status legend: `todo` · `prog` · `done`._

_Created %%SCAFFOLD_DATE%%._
