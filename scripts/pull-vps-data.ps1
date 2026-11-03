# Laptop control-box pull (etape 9). Architecture decision 3 Nov: the VPS is
# the ONLY runtime; the laptop is connector + developer. This task fetches the
# VPS's daily one-file corpus mirror and unpacks it under
# Documents\memecoin-bot-vps-backups\latest-<utc> (junction 'latest' repoints
# atomically). It NEVER touches the repo data dir - no surprise overwrites.
# scp is used (not rsync): one file per day, present on Windows by default.
param(
  [string]$IdentityFile = '',
  [string]$VpsUser = 'ubuntu',
  [string]$VpsHost = '43.156.224.66',
  [string]$RemoteBundle = '/home/ubuntu/memecoin-bot-backups/latest-data.tar.gz',
  [string]$Root = '',
  [ValidateRange(2, 30)]
  [int]$Keep = 7
)

$ErrorActionPreference = 'Stop'
if (-not $IdentityFile) { $IdentityFile = Join-Path $env:USERPROFILE '.ssh\memecoin_vps' }
if (-not $Root) { $Root = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'memecoin-bot-vps-backups' }
if (-not (Test-Path $Root)) { New-Item -ItemType Directory -Path $Root | Out-Null }
$logPath = Join-Path $Root 'pull.log'
$stamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')
$tmp = Join-Path $Root ("incoming-$stamp.tar.gz")

function Write-PullLog([string]$line) {
  Add-Content -Path $logPath -Value ('{0} {1}' -f (Get-Date).ToString('s'), $line) -Encoding UTF8
}

try {
  & scp -i $IdentityFile -o BatchMode=yes -o ConnectTimeout=20 `
    ('{0}@{1}:{2}' -f $VpsUser, $VpsHost, $RemoteBundle) $tmp 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path $tmp)) {
    Write-PullLog "FAIL: scp exit=$LASTEXITCODE (VPS unreachable? bundle missing?)"
    exit 1
  }
  $extract = Join-Path $Root ("latest-$stamp")
  New-Item -ItemType Directory -Path $extract | Out-Null
  & tar -xzf $tmp -C $extract
  if ($LASTEXITCODE -ne 0) { throw "tar extract failed exit=$LASTEXITCODE" }
  Remove-Item $tmp -Force
  # Repoint the junction atomically (rmdir on a junction unlinks, never deletes target).
  $link = Join-Path $Root 'latest'
  if (Test-Path $link) { cmd /c rmdir """$link""" | Out-Null }
  New-Item -ItemType Junction -Path $link -Target $extract | Out-Null
  Write-PullLog "OK: $extract ($((Get-ChildItem $extract -Recurse -File | Measure-Object -Property Length -Sum).Sum) bytes)"
} catch {
  Write-PullLog "ERROR: $($_.Exception.Message)"
  if (Test-Path $tmp) { Remove-Item $tmp -Force -EA SilentlyContinue }
  exit 1
}

# Retention: keep $Keep newest latest-* folders and matching history none
# (we deleted the tmp; the extracted folder IS the archive).
$existing = @(Get-ChildItem $Root -Directory -Filter 'latest-*' | Sort-Object Name -Descending)
if ($existing.Count -gt $Keep) {
  foreach ($old in $existing[$Keep..($existing.Count - 1)]) {
    Remove-Item $old.FullName -Recurse -Force
    Write-PullLog "pruned: $($old.Name)"
  }
}
exit 0
