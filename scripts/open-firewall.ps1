<#
.SYNOPSIS
  Allow your PHONE (over Tailscale) to reach the personal-beta relay + the Expo
  Metro dev server through the Windows Firewall.

.DESCRIPTION
  Windows Firewall blocks inbound connections by default, so a phone connecting over
  Tailscale can't reach the relay (:4700) or Expo Metro (:8081) even though both are
  listening. This adds ONE inbound allow rule for TCP 4700 + 8081, scoped to the
  Tailscale CGNAT range (100.64.0.0/10) so ONLY your own tailnet devices can use it -
  nothing on Wi-Fi or the public internet.

  Self-elevating: if not already admin it re-launches with a UAC prompt.

.PARAMETER Add     Add the allow rule. (default)
.PARAMETER Remove  Delete the rule.
.PARAMETER Status  Show whether the rule exists.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\open-firewall.ps1
  powershell -ExecutionPolicy Bypass -File scripts\open-firewall.ps1 -Status
  powershell -ExecutionPolicy Bypass -File scripts\open-firewall.ps1 -Remove
#>
[CmdletBinding(DefaultParameterSetName = 'Add')]
param(
  [Parameter(ParameterSetName = 'Add')]    [switch] $Add,
  # Also allow your LOCAL network (e.g. your phone's hotspot / home Wi-Fi), not just
  # the tailnet. Use when connecting the phone directly over a shared network instead
  # of Tailscale. Only do this on a network you trust.
  [Parameter(ParameterSetName = 'Add')]    [switch] $IncludeLocalSubnet,
  [Parameter(ParameterSetName = 'Remove')] [switch] $Remove,
  [Parameter(ParameterSetName = 'Status')] [switch] $Status
)

$ErrorActionPreference = 'Stop'
$RuleName    = 'RAC Personal Beta (Tailscale inbound)'
$Ports       = @(4700, 8081)          # relay + Expo Metro
$TailnetCidr = '100.64.0.0/10'        # Tailscale CGNAT range (your tailnet peers)
$mode        = $PSCmdlet.ParameterSetName

function Test-Admin {
  ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# ---- Status is read-only; no elevation needed ----
if ($mode -eq 'Status') {
  $rule = Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue
  if ($null -eq $rule) { Write-Host "Firewall rule is NOT present (phone cannot reach :4700/:8081 yet)." -ForegroundColor Yellow }
  else {
    $pf = $rule | Get-NetFirewallPortFilter
    $af = $rule | Get-NetFirewallAddressFilter
    Write-Host "Rule present: '$RuleName'" -ForegroundColor Green
    Write-Host "  Enabled     : $($rule.Enabled)"
    Write-Host "  Ports       : $($pf.LocalPort -join ', ')"
    Write-Host "  RemoteAddr  : $($af.RemoteAddress -join ', ')"
  }
  return
}

# ---- Add/Remove need admin: self-elevate with a UAC prompt, keep the window open ----
if (-not (Test-Admin)) {
  Write-Host "Elevation required - launching an admin PowerShell (approve the UAC prompt)..." -ForegroundColor Cyan
  $argv = @('-NoExit', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"")
  if ($mode -eq 'Remove') { $argv += '-Remove' }
  else {
    $argv += '-Add'
    if ($IncludeLocalSubnet) { $argv += '-IncludeLocalSubnet' }
  }
  Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $argv
  return
}

if ($mode -eq 'Remove') {
  if (Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue) {
    Remove-NetFirewallRule -DisplayName $RuleName
    Write-Host "Removed firewall rule '$RuleName'." -ForegroundColor Green
  } else {
    Write-Host "No rule named '$RuleName' - nothing to remove."
  }
  return
}

# ---- Add (default) - idempotent (refresh if it already exists) ----
if (Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue) {
  Remove-NetFirewallRule -DisplayName $RuleName
}

# Tailnet peers always. Optionally ALSO the local network (phone hotspot / home Wi-Fi)
# so the phone can connect directly without Tailscale. 'LocalSubnet' is a built-in
# Windows Firewall keyword meaning "the subnet(s) this machine is attached to".
$remotes = @($TailnetCidr)
if ($IncludeLocalSubnet) { $remotes += 'LocalSubnet' }

New-NetFirewallRule -DisplayName $RuleName `
  -Direction Inbound -Action Allow -Protocol TCP `
  -LocalPort $Ports -RemoteAddress $remotes `
  -Profile Any -Description 'Lets your Tailscale (and optionally local-network) devices reach the RAC relay (4700) + Expo Metro (8081).' | Out-Null

Write-Host "Firewall OPENED:" -ForegroundColor Green
Write-Host "  Ports 4700 (relay) + 8081 (Expo Metro), inbound."
Write-Host "  Allowed from: $($remotes -join ', ')"
if ($IncludeLocalSubnet) {
  Write-Host "  NOTE: your LOCAL network can now reach these ports too (use only on a trusted network)." -ForegroundColor Yellow
}
Write-Host ""
Write-Host "Undo any time:  powershell -File scripts\open-firewall.ps1 -Remove"
