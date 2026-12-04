# Stop local dev services — frees the dev ports (%%SERVICE_PORTS%%).
# Infra (database, plus any object store / queue) is left running on purpose;
# tear it down separately with: %%INFRA_TEARDOWN_HINT%%

%%#each SERVICES%%
# %%SERVICE_LABEL%% — free port %%SERVICE_PORT%%.
$conns = Get-NetTCPConnection -LocalPort %%SERVICE_PORT%% -State Listen -ErrorAction SilentlyContinue
foreach ($c in $conns) {
    try {
        Stop-Process -Id $c.OwningProcess -Force -ErrorAction Stop
        Write-Host "Stopped %%SERVICE_LABEL%% on port %%SERVICE_PORT%% (PID $($c.OwningProcess))"
    } catch {
        Write-Host "Could not stop %%SERVICE_LABEL%% on port %%SERVICE_PORT%%"
    }
}
%%/each%%
Write-Host "Done. Infra left running — %%INFRA_TEARDOWN_HINT%%"
