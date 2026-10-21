# Watchdog: called at logon and on a repetition timer by Task Scheduler.
# Starts the auto-restart stream loop in the background only when nothing is
# already protecting the pipeline, and honours the loop's stop marker so a
# terminal condition (audit mismatch, lock, config...) is never restarted in
# a loop by the scheduler. Every decision is appended to watchdog.log.
param(
  [ValidateSet('all', 'graduated')]
  [string]$Scope = 'graduated',
  [ValidateRange(1, 1000000000)]
  [int]$DailyCreditCap = 45000,
  [ValidateRange(15, 7200)]
  [int]$StatusIntervalSeconds = 900,
  [ValidateRange(1, 10080)]
  [int]$AuditIntervalMinutes = 180,
  [string]$StatePath = '',
  [string]$LoopLogDirectory = '',
  [switch]$DryRun
)

$repoRoot = Split-Path -Parent $PSScriptRoot
$loopScript = Join-Path $PSScriptRoot 'run-helius-stream-loop.ps1'
$markerHelper = Join-Path $PSScriptRoot 'stream-loop-marker.ps1'
if (-not (Test-Path $loopScript) -or -not (Test-Path $markerHelper)) {
  Write-Error 'Loop script or marker helper missing; cannot run watchdog.'
  exit 2
}
. $markerHelper

if (-not $LoopLogDirectory) { $LoopLogDirectory = Join-Path $repoRoot 'data\stream-loop' }
if (-not (Test-Path $LoopLogDirectory)) {
  New-Item -ItemType Directory -Path $LoopLogDirectory -Force | Out-Null
}
$markerPath = Join-Path $LoopLogDirectory 'loop-stop.json'
$watchdogLog = Join-Path $LoopLogDirectory 'watchdog.log'
$resolvedStatePath = if ($StatePath) {
  $StatePath
} else {
  Join-Path $repoRoot 'data\helius-discovery-cursors-stream.json'
}

# An offline machine costs one cheap probe per iteration; only act when the
# pipeline is actually down.
$decision = $null
$loopProcess = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
  Where-Object { $_.CommandLine -match '-File\s+\S*run-helius-stream-loop\.ps1' }
$nodeProcess = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'helius-stream' }
if ($loopProcess) {
  $decision = 'skip: loop already running'
} elseif ($nodeProcess) {
  $decision = 'skip: stream running without loop (manual run?)'
} else {
  $marker = Get-StreamLoopStopMarker $markerPath
  if ($null -ne $marker -and
      (Test-StreamLoopStopMarkerActive -Path $markerPath -UtcNow (Get-Date).ToUniversalTime())) {
    $decision = "skip: stop marker active (reason=$($marker.reason))"
  } elseif ($null -ne $marker) {
    Clear-StreamLoopStopMarker -Path $markerPath
  }
}

if (-not $decision) {
  if ($DryRun) {
    $decision = 'would-start: loop'
  } else {
    $powershell = Join-Path $env:Windir 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $loopArguments = @(
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
      '-File', $loopScript,
      '-Scope', $Scope,
      '-DailyCreditCap', $DailyCreditCap,
      '-StatusIntervalSeconds', $StatusIntervalSeconds,
      '-AuditIntervalMinutes', $AuditIntervalMinutes,
      '-StatePath', $resolvedStatePath,
      '-LoopLogDirectory', $LoopLogDirectory
    )
    Start-Process -FilePath $powershell -ArgumentList $loopArguments -WindowStyle Hidden `
      -RedirectStandardOutput (Join-Path $LoopLogDirectory 'loop-console.log') `
      -RedirectStandardError (Join-Path $LoopLogDirectory 'loop-console.err.log') | Out-Null
    $decision = 'started: loop'
  }
}

$line = '{0} watchdog: {1} (state: {2})' -f (Get-Date).ToString('s'), $decision, $resolvedStatePath
Add-Content -Path $watchdogLog -Value $line -Encoding UTF8
Write-Output $line
exit 0
