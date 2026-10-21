# Shared stop-marker helpers for the stream loop and its watchdog.
# A marker file records WHY the loop stopped so the scheduler does not
# blindly restart into the same terminal condition. Reasons in the
# auto-clear set expire at the next UTC day (credit cap, restart budget);
# everything else (audit mismatch, lock, config, repeated fast failures,
# node version) stays until a human deletes the file.
function Get-StreamLoopStopMarker {
  param([string]$Path)
  if (-not (Test-Path $Path)) { return $null }
  try {
    $parsed = ConvertFrom-Json (Get-Content -Path $Path -Raw)
    if (-not $parsed -or -not $parsed.reason -or -not $parsed.at) { return $null }
    return $parsed
  } catch {
    return $null
  }
}

function Set-StreamLoopStopMarker {
  param([string]$Path, [string]$Reason)
  $parent = Split-Path -Parent $Path
  if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
  $payload = @{ reason = $Reason; at = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json -Compress
  Set-Content -Path $Path -Value $payload -Encoding UTF8
}

function Clear-StreamLoopStopMarker {
  param([string]$Path)
  Remove-Item -Path $Path -ErrorAction SilentlyContinue
}

function Test-StreamLoopStopMarkerActive {
  param([string]$Path, [DateTime]$UtcNow)
  $marker = Get-StreamLoopStopMarker $Path
  if ($null -eq $marker) { return $false }
  $autoClear = @('credit-cap', 'max-restarts')
  if ($autoClear -notcontains $marker.reason) { return $true }
  $set = [DateTime]::SpecifyKind(
    [DateTime]::Parse($marker.at, [Globalization.CultureInfo]::InvariantCulture), 'Utc')
  return $set.Date -eq $UtcNow.Date
}
