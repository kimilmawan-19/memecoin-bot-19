# The VPS's daily one-file corpus mirror, unpacked under a LOCAL (non-synced)
# folder. MyDocuments on this machine resolves to a CORPORATE OneDrive
# (D:\OneDrive - PT. Federal International Finance\...) - project data must
# never land in work cloud storage, so the default is a plain user-profile
# folder instead. Override with -Root if a different local disk is preferred.
param(
  [string]$IdentityFile = '',
  [string]$VpsUser = 'ubuntu',
  [string]$VpsHost = '43.156.224.66',
  [string]$RemoteBundle = '/home/ubuntu/memecoin-bot-backups/latest-data.tar.gz',
  [string]$Root = '',
  # Port non-22 dipakai saat jalur publik diblok dan operasi lewat relay
  # bore/cloudflared (mis. -VpsPort 48177); default tetap ssh standar.
  [ValidateRange(1, 65535)]
  [int]$VpsPort = 22,
  [ValidateRange(2, 30)]
  [int]$Keep = 7
)

$ErrorActionPreference = 'Stop'
if (-not $IdentityFile) { $IdentityFile = Join-Path $env:USERPROFILE '.ssh\memecoin_vps' }
if (-not $Root) { $Root = Join-Path $env:USERPROFILE 'memecoin-bot-vps-backups' }
if (-not (Test-Path $Root)) { New-Item -ItemType Directory -Path $Root | Out-Null }
$logPath = Join-Path $Root 'pull.log'
$stamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')
$tmp = Join-Path $Root ("incoming-$stamp.tar.gz")

function Write-PullLog([string]$line) {
  Add-Content -Path $logPath -Value ('{0} {1}' -f (Get-Date).ToString('s'), $line) -Encoding UTF8
}

try {
  & scp -i $IdentityFile -o BatchMode=yes -o ConnectTimeout=20 -P $VpsPort `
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
