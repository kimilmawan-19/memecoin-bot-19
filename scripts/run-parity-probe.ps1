# D1 measurement wrapper for the public-vs-Helius gap parity probe.
# -PublicOnly performs ZERO Helius requests (public endpoint only, no key
# touched at all). Full parity mode loads the DPAPI key exactly like the
# other run-helius-*.ps1 scripts. Nothing is ever signed or submitted.
param(
  [ValidateRange(0, 10000000000000)]
  [long]$FromSlot = -1,
  [ValidateRange(0, 10000000000000)]
  [long]$ToSlot = -1,
  [switch]$PublicOnly,
  [string]$Endpoint = '',
  [ValidateRange(1, 600)]
  [int]$RequestsPerMinute = 30,
  [ValidateRange(1, 600)]
  [int]$HeavyRequestsPerMinute = 6,
  [ValidateRange(1, 20000000)]
  [int]$MaxSignatures = 25000,
  [ValidateRange(1000, 21600000)]
  [int]$DeadlineMilliseconds = 1800000,
  [ValidateRange(1, 100000)]
  [int]$MaxCredits = 2000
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

if ($FromSlot -lt 0 -or $ToSlot -lt $FromSlot) {
  Write-Error 'Provide -FromSlot and -ToSlot (ToSlot >= FromSlot).'
  return
}

$baseArguments = @(
  'src/gap-parity-probe.ts',
  '--from-slot', $FromSlot,
  '--to-slot', $ToSlot,
  '--requests-per-minute', $RequestsPerMinute,
  '--heavy-requests-per-minute', $HeavyRequestsPerMinute,
  '--max-signatures', $MaxSignatures,
  '--deadline-ms', $DeadlineMilliseconds,
  '--max-credits', $MaxCredits
)
if ($Endpoint) { $baseArguments += @('--rpc-url', $Endpoint) }
if ($PublicOnly) { $baseArguments += '--public-only' }

$exitCode = 0
Push-Location $repoRoot
try {
  if ($PublicOnly) {
    & node @baseArguments
    $exitCode = $LASTEXITCODE
  } else {
    $keyHelper = Join-Path $PSScriptRoot 'helius-key.ps1'
    . $keyHelper
    $secret = Get-HeliusApiKeySecureString
    $secretPointer = [IntPtr]::Zero
    $previousApiKey = [Environment]::GetEnvironmentVariable('HELIUS_API_KEY', 'Process')
    try {
      $secretPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
      $env:HELIUS_API_KEY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($secretPointer)
      & node @baseArguments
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
    }
  }
} finally {
  Pop-Location
}

if ($exitCode -eq 3) {
  Write-Output 'Probe finished with a PARITY MISMATCH - review the report lines above.'
}
exit $exitCode
