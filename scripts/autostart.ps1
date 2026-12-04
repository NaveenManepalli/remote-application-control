<#
.SYNOPSIS
  Enable/disable the Remote Application Control personal beta as an AUTO-START loop
  that boots at logon and stays running in the background.

.DESCRIPTION
  Registers a Windows Scheduled Task ("RAC-PersonalBeta") that runs
  `node scripts/personal-beta.mjs` at logon, in YOUR user session (so the agent
  runner inherits your interactive Claude Code login - a SYSTEM service would not),
  hidden, logging to scripts/personal-beta.log, restarting on failure.

  Reversible: -Remove deletes the task. Nothing is installed until you run this.

.PARAMETER Install   Register (or refresh) the auto-start task. (default)
.PARAMETER Remove    Delete the auto-start task.
.PARAMETER Status    Show the task's current state + last run result.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\autostart.ps1 -Install
  powershell -ExecutionPolicy Bypass -File scripts\autostart.ps1 -Status
  powershell -ExecutionPolicy Bypass -File scripts\autostart.ps1 -Remove

.NOTES
  No admin rights required (ports 4600/4700 are unprivileged; the task runs as you).
  Your PC must be ON and LOGGED IN for the loop to run - Tailscale can't wake a
  sleeping machine. Consider disabling sleep, or wake-on-LAN, for always-available.
#>
[CmdletBinding(DefaultParameterSetName = 'Install')]
param(
  [Parameter(ParameterSetName = 'Install')] [switch] $Install,
  [Parameter(ParameterSetName = 'Remove')]  [switch] $Remove,
  [Parameter(ParameterSetName = 'Status')]  [switch] $Status
)

$ErrorActionPreference = 'Stop'
$TaskName = 'RAC-PersonalBeta'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$Entry    = Join-Path $RepoRoot 'scripts\personal-beta.mjs'
$LogFile  = Join-Path $RepoRoot 'scripts\personal-beta.log'

function Get-NodePath {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($null -ne $cmd) { return $cmd.Source }
  throw "node.exe not found on PATH. Install Node.js 18+ (control-relay needs 22.5+) and retry."
}

if ($PSCmdlet.ParameterSetName -eq 'Remove') {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed scheduled task '$TaskName'. Auto-start is OFF." -ForegroundColor Green
    Write-Host "(A currently-running loop is not killed - close its window or reboot.)"
  } else {
    Write-Host "No task named '$TaskName' - nothing to remove."
  }
  return
}

if ($PSCmdlet.ParameterSetName -eq 'Status') {
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($null -eq $t) { Write-Host "Auto-start is OFF (no task '$TaskName')."; return }
  $info = Get-ScheduledTaskInfo -TaskName $TaskName
  Write-Host "Task     : $TaskName"
  Write-Host "State    : $($t.State)"
  Write-Host "LastRun  : $($info.LastRunTime)"
  Write-Host "LastCode : $($info.LastTaskResult)"
  Write-Host "NextRun  : $($info.NextRunTime)"
  Write-Host "Log      : $LogFile"
  return
}

# ---- Install (default) ----
if (-not (Test-Path $Entry)) { throw "Bring-up script not found at $Entry" }
$Node = Get-NodePath

# Run the loop hidden via a PowerShell shim so no console window pops up, cd'd into
# the repo, appending both streams to the log. Single quotes in the path/exe are
# DOUBLED so an apostrophe (e.g. C:\Users\O'Neil\...) can't break out of the literal
# or inject commands into the -Command string.
$rr = $RepoRoot.Replace("'", "''")
$nd = $Node.Replace("'", "''")
$inner = "Set-Location -LiteralPath '$rr'; & '$nd' 'scripts\personal-beta.mjs' *>> 'scripts\personal-beta.log'"
$psArgs = "-WindowStyle Hidden -NoProfile -ExecutionPolicy Bypass -Command `"$inner`""

$action   = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $psArgs -WorkingDirectory $RepoRoot
$trigger  = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -MultipleInstances IgnoreNew `
  -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero)   # never auto-kill a long-running loop

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
  -Principal $principal -Settings $settings -Force | Out-Null

Write-Host "Auto-start ENABLED - task '$TaskName' runs the personal-beta loop at logon." -ForegroundColor Green
Write-Host ""
Write-Host "  Log        : $LogFile   (tail it: Get-Content $LogFile -Wait)"
Write-Host "  Start now  : Start-ScheduledTask -TaskName $TaskName"
Write-Host "  Status     : powershell -File scripts\autostart.ps1 -Status"
Write-Host "  Disable    : powershell -File scripts\autostart.ps1 -Remove"
Write-Host ""
Write-Host "First-run credentials land in scripts\.personal-beta.json (git-ignored)."
Write-Host "Your PC must be on + logged in for the loop to run (Tailscale can't wake it)."
