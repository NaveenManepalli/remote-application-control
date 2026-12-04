#!/usr/bin/env bash
# %%PROJECT_NAME%% — one-command local dev runner (POSIX mirror of dev.ps1).
# Brings up the infra containers, then launches each app service in the
# background. Run from anywhere:  scripts/dev.sh
set -euo pipefail

# Repo root (this script lives in scripts/).
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "%%PROJECT_NAME%% dev - starting services..."

# 1) Infra containers (background).
docker compose -f "$ROOT/%%COMPOSE_FILE%%" up -d %%INFRA_COMPOSE_SERVICES%%

# 2) App services — each launched backgrounded in its own subshell.
%%#each SERVICES%%
( cd "$ROOT/%%SERVICE_DIR%%" && %%SERVICE_ENV%% %%SERVICE_START_CMD%% ) &
%%/each%%

# 3) Summary.
echo ""
echo "Services launching in the background:"
%%#each SERVICES%%
echo "  %%SERVICE_LABEL%%  ->  %%SERVICE_URL%%  (health %%SERVICE_HEALTH_PATH%%)"
%%/each%%
echo ""
echo "Dev admin:  %%DEV_ADMIN%%  (dev-only credential)"
echo "First run only: install each service's deps first - see README.md for the per-layer installs."
echo "Stop with: scripts/stop-dev.sh"
