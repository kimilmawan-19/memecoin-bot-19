# Registers the control-box pull task only. Safe to re-run; it does not touch
# the four (disabled-by-decision) collection tasks - those stay registered as
# the emergency rollback path for the laptop.
param(
  [string]$RepoRoot = '',
  [ValidateRange(0, 23)]
  [int]$PullHour = 8,
  [ValidateRange(0, 59)]
  [int]$PullMinute = 15
)

if (-not $RepoRoot) { $RepoRoot = Split-Path -Parent $PSScriptRoot }
$pullScript = Join-Path $RepoRoot 'scripts\pull-vps-data.ps1'
if (-not (Test-Path $pullScript)) { Write-Error "pull script missing: $pullScript"; exit 2 }

$powershell = Join-Path $env:Windir 'System32\WindowsPowerShell\v1.0\powershell.exe'
$action = New-ScheduledTaskAction -Execute $powershell -Argument (
  '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $pullScript
)
$trigger = New-ScheduledTaskTrigger -Daily -At ('{0:d2}:{1:d2}' -f $PullHour, $PullMinute)
$settings = New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 30)

Register-ScheduledTask -TaskName 'MemecoinBot VPS Pull' -Action $action `
  -Trigger $trigger -Settings $settings -Description 'Daily corpus mirror pull from the VPS (laptop = control box only)' -Force | Out-Null
Write-Output ('registered: MemecoinBot VPS Pull daily {0:d2}:{1:d2} + StartWhenAvailable' -f $PullHour, $PullMinute)
