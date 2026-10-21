# Snapshots the pipeline's local state (journal, checkpoint, ledger, candle
# cache) so a corrupted or deleted data directory does not destroy the corpus.
# Reads only; never touches .lock files or running processes. Each run writes a
# complete snapshot then repoints one 'latest' junction, so a torn copy can
# never be what a consumer resolves to.
param(
  [string]$RepoRoot = '',
  [string]$BackupRoot = '',
  [int]$Keep = 14,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
if (-not $RepoRoot) { $RepoRoot = Split-Path -Parent $PSScriptRoot }
$dataDirectory = Join-Path $RepoRoot 'data'
if (-not (Test-Path $dataDirectory)) {
  Write-Error "No data directory to back up: $dataDirectory"
  exit 2
}
# Default outside the repo so repo resets/cleanups cannot take the only
# backup copies with them. Same-disk note: for disk-failure protection point
# -BackupRoot at a synced or external folder.
if (-not $BackupRoot) {
  $BackupRoot = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'memecoin-bot-backups'
}

# Only files with a durable commit protocol are worth shipping: journal lines
# are newline-terminated, the cursor store and ledger are tmp+rename writes.
# *.lock is never copied (a stale lock is a review signal, not data).
$targets = @('discovered-events.jsonl', 'helius-credit-ledger.json',
  'helius-discovery-cursors.json', 'helius-discovery-cursors-stream.json')
$directories = @('candles')

$planned = @()
foreach ($name in $targets) {
  $path = Join-Path $dataDirectory $name
  if (Test-Path $path -PathType Leaf) {
    $planned += [pscustomobject]@{ Name = $name; Path = $path; Bytes = (Get-Item $path).Length }
  }
}
foreach ($name in $directories) {
  $path = Join-Path $dataDirectory $name
  if (Test-Path $path -PathType Container) {
    $bytes = (Get-ChildItem $path -Recurse -File | Measure-Object -Property Length -Sum).Sum
    $planned += [pscustomobject]@{ Name = "$name/"; Path = $path; Bytes = [int]$bytes }
  }
}
$totalBytes = ($planned | Measure-Object -Property Bytes -Sum).Sum
$totalKib = [int][math]::Round($totalBytes / 1024)
Write-Output ('backup plan: ' + $planned.Count + ' item(s), ' + $totalKib + ' KiB total')
foreach ($item in $planned) {
  $itemKib = [int][math]::Round($item.Bytes / 1024)
  Write-Output ('  ' + $item.Name + '  ' + $itemKib + ' KiB')
}
if ($planned.Count -eq 0) {
  Write-Output 'nothing to back up yet (no data files present)'
  exit 0
}
if ($DryRun) { Write-Output 'DRY RUN: no snapshot written.'; exit 0 }

$stamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')
$staging = Join-Path $BackupRoot (".incomplete-$stamp")
$final = Join-Path $BackupRoot "snapshot-$stamp"
if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
New-Item -ItemType Directory -Path $staging -Force | Out-Null

try {
  foreach ($item in $planned) {
    if ($item.Name -eq 'discovered-events.jsonl') {
      # The journal is being appended to while we read: cut at the last
      # newline so a torn trailing line can never enter a snapshot.
      $text = [IO.File]::ReadAllText($item.Path)
      $cut = $text.LastIndexOf("`n")
      if ($cut -ge 0) { $text = $text.Substring(0, $cut + 1) } else { $text = '' }
      [IO.File]::WriteAllText((Join-Path $staging $item.Name), $text, (New-Object Text.UTF8Encoding($false)))
      continue
    }
    $destination = Join-Path $staging $item.Name
    if ($item.Name.EndsWith('/')) {
      Copy-Item -Path $item.Path -Destination $destination -Recurse -Force
    } else {
      Copy-Item -Path $item.Path -Destination $destination -Force
    }
  }
  # Integrity gate: the copied journal must still parse as JSONL. A snapshot we
  # cannot read back is worse than none, so it is discarded loudly instead.
  $journalCopy = Join-Path $staging 'discovered-events.jsonl'
  if (Test-Path $journalCopy) {
    $lines = Get-Content $journalCopy | Where-Object { $_.Trim().Length -gt 0 }
    foreach ($line in $lines) {
      try { $parsed = $line | ConvertFrom-Json } catch { throw "corrupt journal line in snapshot" }
      if ($parsed.v -ne 1) { throw "unexpected journal schema version in snapshot" }
    }
    Write-Output "journal verified: $($lines.Count) line(s)"
  }
  if (Test-Path $final) { Remove-Item $final -Recurse -Force }
  Move-Item -Path $staging -Destination $final

  $link = Join-Path $BackupRoot 'latest'
  if (Test-Path $link) { cmd /c rmdir "$link" | Out-Null }
  New-Item -ItemType Junction -Path $link -Target $final | Out-Null
  Write-Output "snapshot ready: $final"
  Write-Output "latest junction -> $final"
} catch {
  if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
  Write-Error "backup failed, staging discarded: $($_.Exception.Message)"
  exit 1
}

# Retention: keep the $Keep newest snapshots.
$existing = @(Get-ChildItem $BackupRoot -Directory -Filter 'snapshot-*' |
  Sort-Object Name -Descending)
if ($existing.Count -gt $Keep) {
  foreach ($old in $existing[$Keep..($existing.Count - 1)]) {
    Remove-Item $old.FullName -Recurse -Force
    Write-Output "pruned: $($old.Name)"
  }
}
