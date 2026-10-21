param(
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
  [ValidateRange(0, 1)]
  [int]$BackupConnections = 1,
  [ValidateRange(15, 7200)]
  [int]$StatusIntervalSeconds = 300,
  [string]$JournalPath = '',
  [string]$StatePath = ''
)

$repoRoot = Split-Path -Parent $PSScriptRoot
$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
  Write-Error 'Node.js 24 or newer is required.'
  return
}

$nodeMajor = [int](& node -p "process.versions.node.split('.')[0]" 2>$null)
if ($LASTEXITCODE -ne 0 -or $nodeMajor -lt 24) {
  Write-Error 'Node.js 24 or newer is required.'
  return
}

$keyHelper = Join-Path $PSScriptRoot 'helius-key.ps1'
. $keyHelper
$secret = Get-HeliusApiKeySecureString
$secretPointer = [IntPtr]::Zero
$previousApiKey = [Environment]::GetEnvironmentVariable('HELIUS_API_KEY', 'Process')
$exitCode = 0

Push-Location $repoRoot
try {
  $secretPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
  $env:HELIUS_API_KEY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($secretPointer)

  $arguments = @(
    'src/helius-stream.ts',
    '--max-gap-slots', $MaxGapSlots,
    '--max-gap-credits', $MaxGapCredits,
    '--page-limit', $PageLimit,
    '--audit-interval-minutes', $AuditIntervalMinutes,
    '--audit-slots', $AuditSlots,
    '--audit-lag-slots', $AuditLagSlots,
    '--audit-max-credits', $AuditMaxCredits,
    '--scope', $Scope,
    '--daily-credit-cap', $DailyCreditCap,
    '--max-consecutive-discards', $MaxConsecutiveDiscards,
    '--keepalive-seconds', $KeepaliveSeconds,
    '--max-reconnect-attempts', $MaxReconnectAttempts,
    '--backup-connections', $BackupConnections,
    '--status-interval-seconds', $StatusIntervalSeconds
  )
  if ($MaxRuntimeMinutes -gt 0) { $arguments += @('--max-runtime-minutes', $MaxRuntimeMinutes) }
  if ($JournalPath) { $arguments += @('--journal-path', $JournalPath) }
  if ($StatePath) { $arguments += @('--state-path', $StatePath) }
  & node @arguments
  $exitCode = $LASTEXITCODE
} finally {
  if ($secretPointer -ne [IntPtr]::Zero) {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($secretPointer)
  }
  if ($previousApiKey -eq $null) {
    Remove-Item Env:HELIUS_API_KEY -ErrorAction SilentlyContinue
  } else {
    $env:HELIUS_API_KEY = $previousApiKey
  }
  $secret.Dispose()
  Remove-Variable secret, secretPointer, previousApiKey -ErrorAction SilentlyContinue
  Pop-Location
}

if ($exitCode -ne 0) {
  Write-Output 'Stream stopped after an error. The last successful checkpoint is preserved.'
}
exit $exitCode
