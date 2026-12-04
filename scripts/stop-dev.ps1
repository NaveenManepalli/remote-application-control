# stop-dev.ps1 — thin wrapper around the cross-platform Node port-freeing helper.
#
#   .\scripts\stop-dev.ps1 [--ports 4600,4700]
$ErrorActionPreference = "Stop"
node "$PSScriptRoot/stop-dev.mjs" @args
exit $LASTEXITCODE
