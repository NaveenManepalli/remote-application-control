# dev.ps1 — thin wrapper so the Playbook's `scripts/dev.ps1` convention works.
# Forwards all arguments to the cross-platform Node orchestrator.
#
#   .\scripts\dev.ps1 [--postgres] [--admin-token <t>] [--project <path>]
#                     [--relay-port 4700] [--runner-port 4600] [--help]
$ErrorActionPreference = "Stop"
node "$PSScriptRoot/dev.mjs" @args
exit $LASTEXITCODE
