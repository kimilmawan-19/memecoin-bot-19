# Auto-restart supervisor for the read-only Helius discovery stream.
# Each iteration: (1) accept-gap the downtime (recorded in abandonedRanges,
# never paid backfill), (2) run run-helius-stream.ps1. Transient deaths
# (network drops, beta-endpoint churn) restart automatically with backoff.
# Terminal conditions stop the loop for a human: credit cap, audit mismatch,
# held/stale lock, config errors, or three sub-minute failures in a row.
param(
  [ValidateRange(1, 200)]
  [int]$MaxRestarts = 50,
  [ValidateRange(5, 3600)]
  [int]$RestartDelaySeconds = 60,
  [string]$LoopLogDirectory = '',
  [switch]$DryRun,
  [ValidateRange(1, 10000000)]
  [int]$MaxGapSlots = 1800,
  [ValidateRange(1, 100000000)]
  [int]$MaxGapCredits = 20000,
  [ValidateRange(1, 1000)]
  [int]$PageLimit = 500,
  [ValidateRange(1, 10080)]
  [int]$AuditIntervalMinutes = 1440,
  [ValidateRange(1, 10000)]
  [int]$AuditSlots = 100,
  [ValidateRange(0, 10000)]
  [int]$AuditLagSlots = 32,
  [ValidateRange(1, 1000000)]
  [int]$AuditMaxCredits = 5000,
  [ValidateSet('all', 'graduated')]
  [string]$Scope = 'all',
  [ValidateRange(1, 1000000000)]
  [int]$DailyCreditCap = 50000,
  [ValidateRange(0, 1440)]
  [int]$MaxRuntimeMinutes = 0,
  [ValidateRange(1, 10000)]
  [int]$MaxConsecutiveDiscards = 25,
  [ValidateRange(0, 600)]
  [int]$KeepaliveSeconds = 240,
  [ValidateRange(1, 50)]
  [int]$MaxReconnectAttempts = 10,
  [ValidateRange(15, 7200)]
  [int]$StatusIntervalSeconds = 300,
  [string]$JournalPath = '',
  [string]$StatePath = ''
)

$repoRoot = Split-Path -Parent $PSScriptRoot
$streamScript = Join-Path $PSScriptRoot 'run-helius-stream.ps1'
$reconcileScript = Join-Path $PSScriptRoot 'run-helius-reconcile.ps1'
$markerHelper = Join-Path $PSScriptRoot 'stream-loop-marker.ps1'
foreach ($requiredScript in @($streamScript, $reconcileScript, $markerHelper)) {
  if (-not (Test-Path $requiredScript)) {
    Write-Error "Required script not found: $requiredScript"
    exit 2
  }
}
. $markerHelper

# Forward only stream parameters the caller actually bound, so the inner
# script's own defaults stay authoritative.
$streamParamNames = @(
  'MaxGapSlots', 'MaxGapCredits', 'PageLimit', 'AuditIntervalMinutes',
  'AuditSlots', 'AuditLagSlots', 'AuditMaxCredits', 'Scope', 'DailyCreditCap',
  'MaxRuntimeMinutes', 'MaxConsecutiveDiscards', 'KeepaliveSeconds',
  'MaxReconnectAttempts', 'StatusIntervalSeconds', 'JournalPath', 'StatePath'
)
$streamParams = @{}
foreach ($name in $streamParamNames) {
  if ($PSBoundParameters.ContainsKey($name)) { $streamParams[$name] = $PSBoundParameters[$name] }
}

if (-not $LoopLogDirectory) { $LoopLogDirectory = Join-Path $repoRoot 'data\stream-loop' }
$markerPath = Join-Path $LoopLogDirectory 'loop-stop.json'

function Format-StreamParams {
  param([hashtable]$Values)
  $parts = @()
  foreach ($key in ($Values.Keys | Sort-Object)) {
    $parts += "-$key '$($Values[$key])'"
  }
  return ($parts -join ' ')
}

if ($DryRun) {
  Write-Output 'LOOP DRY RUN - nothing is executed, no Helius or RPC request is sent.'
  if ($streamParams.ContainsKey('StatePath')) {
    Write-Output ("gap  : & '$reconcileScript' -AcceptGap -StatePath '{0}'" -f $streamParams['StatePath'])
  } else {
    Write-Output ("gap  : & '$reconcileScript' -AcceptGap")
  }
  Write-Output ("run  : & '$streamScript' $(Format-StreamParams $streamParams)")
  Write-Output ("logs : $LoopLogDirectory\stream-loop-<utc>-iter<k>.log")
  Write-Output ("max  : $MaxRestarts iterations, base delay ${RestartDelaySeconds}s (capped 900s)" )
  exit 0
}

function Get-TerminalCode {
  param([string]$Path)
  if (-not (Test-Path $Path)) { return '' }
  $content = Get-Content -Path $Path -Raw
  if ($content -match 'credit cap reached') { return 'credit-cap' }
  if ($content -match 'audit mismatch') { return 'audit-mismatch' }
  if ($content -match 'stale local lock|already running') { return 'stale-lock' }
  if ($content -match 'Node\.js 24') { return 'node-version' }
  return ''
}

function Get-TerminalMessage {
  param([string]$Code)
  if ($Code -eq 'credit-cap') { return 'daily credit cap reached; wait for the UTC day rollover' }
  if ($Code -eq 'audit-mismatch') { return 'audit mismatch; evidence review required before continuing' }
  if ($Code -eq 'stale-lock') { return 'cursor lock held or stale; never auto-delete, inspect manually' }
  if ($Code -eq 'node-version') { return 'node version check failed' }
  return $Code
}

if (-not (Test-Path $LoopLogDirectory)) {
  New-Item -ItemType Directory -Path $LoopLogDirectory -Force | Out-Null
}

# Stop-marker gate: a terminal reason recorded by an earlier iteration keeps
# the loop down (and the watchdog from restarting it) until it self-expires
# at the next UTC day (credit-cap, max-restarts) or a human deletes it.
if (Test-StreamLoopStopMarkerActive -Path $markerPath -UtcNow (Get-Date).ToUniversalTime()) {
  $activeMarker = Get-StreamLoopStopMarker $markerPath
  Write-Output "LOOP: stop marker active (reason=$($activeMarker.reason) since $($activeMarker.at)). Remove $markerPath to allow restarts."
  exit 1
}
Clear-StreamLoopStopMarker -Path $markerPath

$iteration = 0
$consecutiveFastFailures = 0

while ($true) {
  $iteration++
  if ($iteration -gt $MaxRestarts) {
    Write-Output "LOOP: reached MaxRestarts ($MaxRestarts); giving up - human review required."
    Set-StreamLoopStopMarker -Path $markerPath -Reason 'max-restarts'
    exit 1
  }

  $stamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')
  $iterationLog = Join-Path $LoopLogDirectory ('stream-loop-{0}-iter{1}.log' -f $stamp, $iteration)
  $startedAt = Get-Date
  Write-Output "LOOP: iteration $iteration starting at $startedAt; log: $iterationLog"

  # Step 1: record any downtime gap as an accepted skip before (re)starting.
  if ($streamParams.ContainsKey('StatePath')) {
    & $reconcileScript -AcceptGap -StatePath $streamParams['StatePath'] 2>&1 |
      Tee-Object -FilePath $iterationLog
  } else {
    & $reconcileScript -AcceptGap 2>&1 | Tee-Object -FilePath $iterationLog
  }
  if ($LASTEXITCODE -ne 0) {
    $gapCode = Get-TerminalCode $iterationLog
    if ($gapCode) {
      Write-Output "LOOP: accept-gap failed terminally ($(Get-TerminalMessage $gapCode)). Not restarting."
      Set-StreamLoopStopMarker -Path $markerPath -Reason $gapCode
      exit 1
    }
    $gapFastPenalty = 1
    if ($consecutiveFastFailures -gt 0) { $gapFastPenalty = [Math]::Min([int][Math]::Pow(2, $consecutiveFastFailures), 8) }
    $gapWait = [Math]::Min($RestartDelaySeconds * $gapFastPenalty, 900)
    Write-Output "LOOP: accept-gap failed (transient?); stream skipped this iteration, retrying in ${gapWait}s."
    Start-Sleep -Seconds $gapWait
    continue
  }

  # Step 2: run the stream; append its output to the same iteration log.
  & $streamScript @streamParams 2>&1 | Tee-Object -FilePath $iterationLog -Append
  $streamExit = $LASTEXITCODE
  $elapsed = [int]((Get-Date) - $startedAt).TotalSeconds

  if ($streamExit -eq 0) {
    Write-Output "LOOP: stream stopped cleanly after ${elapsed}s (runtime budget exhausted). Loop done."
    Clear-StreamLoopStopMarker -Path $markerPath
    exit 0
  }
  if ($streamExit -eq 2) {
    Write-Output 'LOOP: stream rejected its configuration (exit 2) - terminal, no restart.'
    Set-StreamLoopStopMarker -Path $markerPath -Reason 'config'
    exit 1
  }

  $terminal = Get-TerminalCode $iterationLog
  if ($terminal) {
    Write-Output "LOOP: terminal condition detected ($(Get-TerminalMessage $terminal)). Not restarting - human review required."
    Set-StreamLoopStopMarker -Path $markerPath -Reason $terminal
    exit 1
  }

  if ($elapsed -lt 60) { $consecutiveFastFailures++ } else { $consecutiveFastFailures = 0 }
  if ($consecutiveFastFailures -ge 3) {
    Write-Output 'LOOP: stream failed within a minute three times in a row - stopping for human review.'
    Set-StreamLoopStopMarker -Path $markerPath -Reason 'repeated-fast-failure'
    exit 1
  }

  $factor = 1
  if ($consecutiveFastFailures -gt 0) { $factor = [Math]::Min([int][Math]::Pow(2, $consecutiveFastFailures), 8) }
  $waitSeconds = [Math]::Min($RestartDelaySeconds * $factor, 900)
  $left = $MaxRestarts - $iteration
  Write-Output "LOOP: stream died (exit $streamExit after ${elapsed}s). Restart in ${waitSeconds}s, $left restart(s) left."
  Start-Sleep -Seconds $waitSeconds
}
