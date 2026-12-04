# %%PROJECT_NAME%% — one-command local dev runner.
# Boots infra with docker compose, then opens each service in its own
# PowerShell window. Run from anywhere:  .\scripts\dev.ps1
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot   # repo root (this script lives in scripts/)

Write-Host "%%PROJECT_NAME%% dev — starting services..." -ForegroundColor Green

# 1) Infrastructure — background containers (%%INFRA_COMPOSE_SERVICES%%), detached.
docker compose -f "$root\%%COMPOSE_FILE%%" up -d %%INFRA_COMPOSE_SERVICES%%

# 2) Each service in its own window: cd into its dir, set env, run its start cmd.
%%#each SERVICES%%
$svcCmd = "cd '$root\%%SERVICE_DIR%%'; %%SERVICE_ENV%%%%SERVICE_START_CMD%%"
Start-Process powershell -ArgumentList "-NoExit", "-Command", $svcCmd
%%/each%%

# 3) Summary — where each service will be reachable + its health endpoint.
Write-Host ""
Write-Host "Services launching in separate windows:" -ForegroundColor Green
%%#each SERVICES%%
Write-Host "  %%SERVICE_LABEL%%  %%SERVICE_URL%%%%SERVICE_HEALTH_PATH%%" -ForegroundColor Cyan
%%/each%%

Write-Host ""
Write-Host "First run only: install each service's dependencies before it will start (see README)." -ForegroundColor DarkGray
Write-Host "Stop with: %%STOP_CMD%%" -ForegroundColor DarkGray
