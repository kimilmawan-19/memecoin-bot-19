# Registers four Windows Scheduled Tasks for the read-only discovery pipeline:
#   1. "MemecoinBot Stream Watchdog" - starts at logon (2-min delay) and then
#      repeats every $WatchdogIntervalMinutes: it launches the auto-restart
#      stream loop hidden whenever neither the loop nor the stream process is
#      alive, and honours the stop marker for terminal conditions.
#   2. "MemecoinBot Candle Harvest" - daily public-API candle harvest from the
#      journal into the local cache.
#   3. "MemecoinBot Data Backup" - daily integrity-checked snapshot of journal,
#      checkpoint, ledger and candle cache (14-day rotation).
#   4. "MemecoinBot Mint Facts" - daily P4-prime sidecar refresh: current mint
#      authority state from a PUBLIC Solana RPC plus pool liquidity from
#      GeckoTerminal (data\mint-facts.jsonl); never touches Helius.
# Run from the persistent repo checkout (not a temporary worktree), as the
# same Windows user that owns the DPAPI Helius key. Admin rights not required.
param(
  [string]$RepoRoot = '',
  [ValidateRange(5, 720)]
  [int]$WatchdogIntervalMinutes = 15,
  [ValidatePattern('^\d{2}:\d{2}$')]
  [string]$HarvestDailyTime = '07:15',
  [ValidatePattern('^\d{2}:\d{2}$')]
  [string]$BackupDailyTime = '07:05',
  [ValidatePattern('^\d{2}:\d{2}$')]
  [string]$MintFactsDailyTime = '07:45',
  [string]$BackupRoot = '',
  [string]$StreamStatePath = '',
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
if (-not $RepoRoot) { $RepoRoot = Split-Path -Parent $PSScriptRoot }

$required = @(
  (Join-Path $RepoRoot 'scripts\run-helius-stream-loop.ps1'),
  (Join-Path $RepoRoot 'scripts\stream-loop-marker.ps1'),
  (Join-Path $RepoRoot 'scripts\ensure-stream-loop.ps1'),
  (Join-Path $RepoRoot 'scripts\run-harvest.ps1'),
  (Join-Path $RepoRoot 'scripts\run-refresh-facts.ps1'),
  (Join-Path $RepoRoot 'scripts\backup-data.ps1'),
  (Join-Path $RepoRoot 'src\harvest-candles.ts'),
  (Join-Path $RepoRoot 'src\refresh-facts.ts')
)
foreach ($file in $required) {
  if (-not (Test-Path $file)) {
    Write-Error "Not a valid repo checkout for the scheduler (missing $file)."
    exit 2
  }
}

if (-not $StreamStatePath) {
  $StreamStatePath = Join-Path $RepoRoot 'data\helius-discovery-cursors-stream.json'
}
$powershell = Join-Path $env:Windir 'System32\WindowsPowerShell\v1.0\powershell.exe'
$watchdogScript = Join-Path $RepoRoot 'scripts\ensure-stream-loop.ps1'
$harvestScript = Join-Path $RepoRoot 'scripts\run-harvest.ps1'

$watchdogAction = New-ScheduledTaskAction -Execute $powershell -Argument (
  '-NoProfile -ExecutionPolicy Bypass -File "{0}" -StatePath "{1}"' -f $watchdogScript, $StreamStatePath
)
$watchdogTrigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$watchdogTrigger.Delay = 'PT2M'
$watchdogTrigger.Repetition = (New-ScheduledTaskTrigger -Once -At '00:01' `
  -RepetitionInterval (New-TimeSpan -Minutes $WatchdogIntervalMinutes)).Repetition
# Empty Duration means "no repetition" in practice on Windows 5.1's Task
# Scheduler; P9999D is the accepted "indefinite" sentinel.
$watchdogTrigger.Repetition.Duration = 'P9999D'
# Second trigger: repeat from install time too, so a machine that stays
# logged on without a fresh logon still re-checks every interval.
$watchdogTimeTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) `
  -RepetitionInterval (New-TimeSpan -Minutes $WatchdogIntervalMinutes)
$watchdogTimeTrigger.Repetition.Duration = 'P9999D'
$watchdogSettings = New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 10)

$harvestAction = New-ScheduledTaskAction -Execute $powershell -Argument (
  '-NoProfile -ExecutionPolicy Bypass -File "{0}" -StatePath "{1}"' -f $harvestScript, $StreamStatePath
)
$harvestTrigger = New-ScheduledTaskTrigger -Daily -At (Get-Date $HarvestDailyTime)
$harvestSettings = New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Hours 3)

$backupScript = Join-Path $RepoRoot 'scripts\backup-data.ps1'
$backupArguments = '-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $backupScript
if ($BackupRoot) { $backupArguments += ' -BackupRoot "{0}"' -f $BackupRoot }
$backupAction = New-ScheduledTaskAction -Execute $powershell -Argument $backupArguments
$backupTrigger = New-ScheduledTaskTrigger -Daily -At (Get-Date $BackupDailyTime)
$backupSettings = New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 30)

# P4-prime: public mint-fact refresh; StatePath lets the wrapper derive the
# journal + sidecar location that the running stream actually uses.
$factsScript = Join-Path $RepoRoot 'scripts\run-refresh-facts.ps1'
$factsAction = New-ScheduledTaskAction -Execute $powershell -Argument (
  '-NoProfile -ExecutionPolicy Bypass -File "{0}" -StatePath "{1}"' -f $factsScript, $StreamStatePath
)
$factsTrigger = New-ScheduledTaskTrigger -Daily -At (Get-Date $MintFactsDailyTime)
$factsSettings = New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Hours 2)

Write-Output "RepoRoot : $RepoRoot"
Write-Output "State    : $StreamStatePath"
Write-Output "Watchdog : logon+2min, repeat every ${WatchdogIntervalMinutes}min"
Write-Output "Harvest  : daily $HarvestDailyTime"
Write-Output "MintFacts: daily $MintFactsDailyTime"
Write-Output "Backup   : daily $BackupDailyTime$(if ($BackupRoot) { " -> $BackupRoot" } else { ' -> Documents\memecoin-bot-backups' })"

if ($DryRun) {
  Write-Output 'DRY RUN: no tasks registered.'
  Write-Output ('watchdog action: ' + $watchdogAction.Arguments)
  Write-Output ('harvest action : ' + $harvestAction.Arguments)
  Write-Output ('facts action   : ' + $factsAction.Arguments)
  Write-Output ('backup action  : ' + $backupAction.Arguments)
  exit 0
}

Register-ScheduledTask -TaskName 'MemecoinBot Stream Watchdog' -Force `
  -Action $watchdogAction -Trigger @($watchdogTrigger, $watchdogTimeTrigger) -Settings $watchdogSettings `
  -Description 'Starts the read-only Helius discovery stream loop at logon and keeps it alive.' |
  Out-Null
Register-ScheduledTask -TaskName 'MemecoinBot Candle Harvest' -Force `
  -Action $harvestAction -Trigger $harvestTrigger -Settings $harvestSettings `
  -Description 'Daily public-API candle harvest into the local backtest cache.' | Out-Null
Register-ScheduledTask -TaskName 'MemecoinBot Mint Facts' -Force `
  -Action $factsAction -Trigger $factsTrigger -Settings $factsSettings `
  -Description 'Daily public mint-authority and pool-liquidity refresh (no Helius).' | Out-Null
Register-ScheduledTask -TaskName 'MemecoinBot Data Backup' -Force `
  -Action $backupAction -Trigger $backupTrigger -Settings $backupSettings `
  -Description 'Daily integrity-checked snapshot of journal, checkpoint, ledger and candle cache.' | Out-Null

Write-Output 'Registered. Verify: Get-ScheduledTask -TaskName "MemecoinBot*"'
Write-Output 'Remove again   : scripts\uninstall-scheduler.ps1'
