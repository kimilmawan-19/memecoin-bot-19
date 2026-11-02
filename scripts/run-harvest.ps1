# Daily candle harvest wrapper for Task Scheduler. Public GETs only
# (api.geckoterminal.com); never touches Helius. Journal defaults to the file
# beside the state checkpoint, candles cache to <repo>\data\candles.
param(
  [string]$StatePath = '',
  [string]$JournalPath = '',
  [string]$CandlesDir = '',
  [ValidateRange(1, 30)]
  [int]$RequestsPerMinute = 25,
  # In-process wall-clock deadline: Task Scheduler's ExecutionTimeLimit failed
  # to kill a slept-over instance on Oct 30 (5.9h zombie holding the GT
  # budget). Default 150 min finishes cleanly before the 3h hard limit;
  # harvest is idempotent, so an early stop simply resumes tomorrow.
  [ValidateRange(0, 1440)]
  [int]$DeadlineMinutes = 150,
  # 'recent' harvests newest cohorts first (fills candle gaps the oldest-first
  # backfill never reaches); leave empty for the scheduled default.
  [ValidateSet('', 'oldest', 'recent')]
  [string]$Priority = '',
  [switch]$DryRun
)

$repoRoot = Split-Path -Parent $PSScriptRoot
$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
  Write-Error 'Node.js 24 or newer is required for harvesting.'
  exit 1
}

if (-not $JournalPath) {
  if ($StatePath) {
    $JournalPath = Join-Path (Split-Path -Parent $StatePath) 'discovered-events.jsonl'
  } else {
    $JournalPath = Join-Path $repoRoot 'data\discovered-events.jsonl'
  }
}
if (-not $CandlesDir) { $CandlesDir = Join-Path $repoRoot 'data\candles' }

Push-Location $repoRoot
try {
  $logDirectory = Join-Path $repoRoot 'data'
  if (-not (Test-Path $logDirectory)) { New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null }
  $logPath = Join-Path $logDirectory 'harvest.log'
  # OneDrive can hold transient locks on busy logs; never let logging kill a
  # scheduled run — fall back to a fresh timestamped file.
  $harvestHeader = '--- {0} harvest start (journal: {1}) ---' -f (Get-Date).ToString('s'), $JournalPath
  try { Add-Content -Path $logPath -Value $harvestHeader -Encoding UTF8 -ErrorAction Stop }
  catch {
    $logPath = Join-Path $logDirectory ('harvest-{0}.log' -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
    Add-Content -Path $logPath -Value ($harvestHeader + ' [fallback log: primary was locked]') -Encoding UTF8 -ErrorAction SilentlyContinue
  }
  $arguments = @(
    'src/harvest-candles.ts',
    '--journal-path', $JournalPath,
    '--candles-dir', $CandlesDir,
    '--requests-per-minute', $RequestsPerMinute,
    '--deadline-minutes', $DeadlineMinutes
  )
  if ($Priority) { $arguments += @('--priority', $Priority) }
  if ($DryRun) { $arguments += '--dry-run' }
  & node @arguments 2>&1 | Tee-Object -FilePath $logPath -Append
  $exitCode = $LASTEXITCODE
  Add-Content -Path $logPath -Value ('--- done exit={0} ---' -f $exitCode) -Encoding UTF8
} finally {
  Pop-Location
}
exit $exitCode
