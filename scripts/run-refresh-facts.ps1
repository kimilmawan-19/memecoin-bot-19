# Daily public mint-fact refresh wrapper for Task Scheduler (P4-prime).
# Public Solana RPC getMultipleAccounts + GeckoTerminal pool details only;
# NEVER touches Helius, no API key involved. Writes data\mint-facts.jsonl,
# which the discovery stream gate consults (fresh facts only).
param(
  [string]$StatePath = '',
  [string]$JournalPath = '',
  [string]$FactsPath = '',
  [ValidateRange(1, 60)]
  [int]$RequestsPerMinute = 20,
  [ValidateRange(1, 30)]
  [int]$GtRequestsPerMinute = 20,
  [ValidateRange(1, 5000)]
  [int]$MaxMints = 400,
  [switch]$DryRun
)

$repoRoot = Split-Path -Parent $PSScriptRoot
$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
  Write-Error 'Node.js 24 or newer is required for mint facts.'
  exit 1
}

if (-not $JournalPath) {
  if ($StatePath) {
    $JournalPath = Join-Path (Split-Path -Parent $StatePath) 'discovered-events.jsonl'
  } else {
    $JournalPath = Join-Path $repoRoot 'data\discovered-events.jsonl'
  }
}
if (-not $FactsPath) {
  if ($StatePath) {
    $FactsPath = Join-Path (Split-Path -Parent $StatePath) 'mint-facts.jsonl'
  } else {
    $FactsPath = Join-Path $repoRoot 'data\mint-facts.jsonl'
  }
}

Push-Location $repoRoot
try {
  $logDirectory = Join-Path $repoRoot 'data'
  if (-not (Test-Path $logDirectory)) { New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null }
  # OneDrive (Documents folder) can hold transient exclusive handles on busy
  # log files; if the primary path is locked, fall back to a fresh timestamped
  # log so a scheduled run NEVER dies at the logging step itself.
  $logPath = Join-Path $logDirectory 'facts.log'
  $header = '--- {0} facts start (journal: {1}) ---' -f (Get-Date).ToString('s'), $JournalPath
  try { Add-Content -Path $logPath -Value $header -Encoding UTF8 -ErrorAction Stop }
  catch {
    $logPath = Join-Path $logDirectory ('facts-{0}.log' -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
    Add-Content -Path $logPath -Value ($header + ' [fallback log: primary was locked]') -Encoding UTF8 -ErrorAction SilentlyContinue
  }
  $arguments = @(
    'src/refresh-facts.ts',
    '--journal-path', $JournalPath,
    '--facts-path', $FactsPath,
    '--requests-per-minute', $RequestsPerMinute,
    '--gt-requests-per-minute', $GtRequestsPerMinute,
    '--max-mints', $MaxMints
  )
  if ($DryRun) { $arguments += '--dry-run' }
  & node @arguments 2>&1 | Tee-Object -FilePath $logPath -Append
  $exitCode = $LASTEXITCODE
  Add-Content -Path $logPath -Value ('--- done exit={0} ---' -f $exitCode) -Encoding UTF8
} finally {
  Pop-Location
}
exit $exitCode
