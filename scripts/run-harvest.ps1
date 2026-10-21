# Daily candle harvest wrapper for Task Scheduler. Public GETs only
# (api.geckoterminal.com); never touches Helius. Journal defaults to the file
# beside the state checkpoint, candles cache to <repo>\data\candles.
param(
  [string]$StatePath = '',
  [string]$JournalPath = '',
  [string]$CandlesDir = '',
  [ValidateRange(1, 30)]
  [int]$RequestsPerMinute = 25,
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
  $arguments = @(
    'src/harvest-candles.ts',
    '--journal-path', $JournalPath,
    '--candles-dir', $CandlesDir,
    '--requests-per-minute', $RequestsPerMinute
  )
  if ($DryRun) { $arguments += '--dry-run' }
  & node @arguments
  $exitCode = $LASTEXITCODE
} finally {
  Pop-Location
}
exit $exitCode
