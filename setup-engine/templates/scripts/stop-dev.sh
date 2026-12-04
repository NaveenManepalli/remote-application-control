#!/usr/bin/env bash
# %%PROJECT_NAME%% — stop local dev services (frees the app dev ports).
#
# POSIX mirror of scripts/stop-dev.ps1. Infra (DB / compose services) is left
# running on purpose — it is cheap to keep up and slow to re-seed. Tear it down
# separately with the hint printed at the end.
#
# Frees APP ports only — one per launchable service. Requires: lsof.

for port in %%#each SERVICES%%%%SERVICE_PORT%% %%/each%%; do
  pid=$(lsof -ti "tcp:${port}" -sTCP:LISTEN 2>/dev/null)
  [ -n "$pid" ] && kill -9 $pid && echo "Stopped port $port (PID $pid)"
done

echo "Infra left running — %%INFRA_TEARDOWN_HINT%%"
