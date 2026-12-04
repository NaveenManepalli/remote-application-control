# %%PROJECT_NAME%%

> %%PROJECT_TAGLINE%%

Welcome. This is the front door — start here, then follow the links.
The full folder tree lives in [PROJECT-STRUCTURE.md](PROJECT-STRUCTURE.md); this
page stays deliberately light.

---

## Documents in this folder

| Document | What's inside |
|----------|----------------|
| [docs/](docs/) | Product + technical documentation — vision, scope, and the decisions log. |
| [developer-docs/](developer-docs/) | The build's source of truth — design docs, per-layer logs, and the development log. |
| [dashboard.html](dashboard.html) | Live, data-driven completion monitor — open it anywhere, no build step. |
| [CLAUDE.md](CLAUDE.md) | Conventions + how to run; the agent reads this first. |
| [MEMORY.md](MEMORY.md) | Agent memory index — ports, decisions, and environment facts. |
| [PROJECT-STRUCTURE.md](PROJECT-STRUCTURE.md) | The full annotated folder tree (this README's heavier sibling). |

---

## Run locally — one command

```bash
%%RUNNER_CMD%%
```

Opens: web :%%FRONTEND_PORT%% · api :%%BACKEND_PORT%%

> **First run** installs dependencies and provisions local services, so it may
> take a few minutes. Subsequent runs are fast.

Stop the whole stack with:

```bash
%%STOP_CMD%%
```

### Manual fallback — one terminal per service

Prefer to watch each service on its own? The runner is just a convenience —
open N terminals and start them by hand:

| Port | Service | Command | URL |
|------|---------|---------|-----|
%%#each SERVICES%%
| %%SERVICE_PORT%% | %%SERVICE_LABEL%% | `cd %%SERVICE_DIR%% && %%SERVICE_START_CMD%%` | %%SERVICE_URL%% |
%%/each%%

---

## Ports

At a glance: %%SERVICE_PORTS%%

These are chosen off the common defaults (8080 / 8000 / 5432 / 3000-collisions)
so the stack does not clash with other services you may already run locally.
Full port and service notes live in the developer docs.

---

## Phases & progress

Current phase board and the dated timeline live in
[DEVELOPMENT-LOG](%%DEV_LOG_RELPATH%%) — newest entry on top.

---

_Created %%SCAFFOLD_DATE%%._
