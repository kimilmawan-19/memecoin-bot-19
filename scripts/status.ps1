# One-shot health snapshot of the discovery pipeline: processes, scheduler,
# stop marker, newest stream status, checkpoint, journal growth, ledger, candle
# cache, backups. Reads only. Journal lines are parsed for safe fields only
# (kind/time/pool) - evidence signatures are never printed.
param(
  [string]$StatePath = '',
  [string]$RepoRoot = ''
)

if (-not $RepoRoot) { $RepoRoot = Split-Path -Parent $PSScriptRoot }
$dataDirectory = Join-Path $RepoRoot 'data'
if (-not $StatePath) { $StatePath = Join-Path $dataDirectory 'helius-discovery-cursors-stream.json' }
$loopLogDirectory = Join-Path $dataDirectory 'stream-loop'
$journalPath = Join-Path $dataDirectory 'discovered-events.jsonl'
$ledgerPath = Join-Path $dataDirectory 'helius-credit-ledger.json'
$candlesPath = Join-Path $dataDirectory 'candles'
$backupRoot = Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'memecoin-bot-backups'

'=== waktu: {0} ===' -f (Get-Date)

'--- proses ---'
$loop = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
  Where-Object { $_.CommandLine -match '-File\s+\S*run-helius-stream-loop\.ps1' -and
                 $_.CommandLine -notmatch 'Get-CimInstance|Where-Object|status\.ps1' })
if ($loop.Count) { $loop | ForEach-Object { "loop  : PID $($_.ProcessId) sejak $($_.CreationDate)" } }
else { 'loop  : TIDAK JALAN' }
$stream = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'src[/\\]helius-stream\.ts' -and
                 $_.CommandLine -notmatch 'Get-CimInstance|Where-Object|status\.ps1' })
if ($stream.Count) {
  $stream | ForEach-Object {
    $nodeExe = ($_.CommandLine -split '"')[1]
    "stream: PID $($_.ProcessId) sejak $($_.CreationDate) via $nodeExe"
  }
} else { 'stream: TIDAK JALAN' }

'--- marker & scheduler ---'
$marker = Join-Path $loopLogDirectory 'loop-stop.json'
if (Test-Path $marker) { "MARKER AKTIF: $((Get-Content $marker -Raw).Trim())" } else { 'marker : tidak ada' }
foreach ($taskName in @('MemecoinBot Stream Watchdog', 'MemecoinBot Candle Harvest', 'MemecoinBot Data Backup')) {
  $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  if ($task) {
    $info = $task | Get-ScheduledTaskInfo
    "{0,-28}: {1} next={2}" -f $taskName, $task.State, $info.NextRunTime
  } else { "{0,-28}: tidak terdaftar" -f $taskName }
}
if (Test-Path (Join-Path $loopLogDirectory 'watchdog.log')) {
  Get-Content (Join-Path $loopLogDirectory 'watchdog.log') -Tail 2 | ForEach-Object { "watchdog> $_" }
}

'--- status stream terbaru ---'
$iter = @(Get-ChildItem $loopLogDirectory -Filter 'stream-loop-*.log' -ErrorAction SilentlyContinue |
  Sort-Object LastWriteTime -Descending)
if ($iter.Count) {
  $lastLine = Get-Content $iter[0].FullName | Where-Object { $_ -match '"mode":"(stream-status|stream-stopped)"' } | Select-Object -Last 1
  if ($lastLine) { if ($lastLine.Length -gt 400) { $lastLine.Substring(0, 400) + '...' } else { $lastLine } }
  else { "(iter $($iter[0].Name): belum ada status)" }
} else { 'belum ada iter-log' }

'--- checkpoint ---'
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  foreach ($pattern in @((Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'),
      "$env:LOCALAPPDATA\OpenAI\Codex\runtimes\cua_node\*\bin\node.exe")) {
    $cand = Get-ChildItem $pattern -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cand) { $node = $cand.FullName; break }
  }
} else { $node = $node.Source }
if ($node -and (Test-Path $StatePath)) {
  $srcUri = ([Uri](Join-Path $RepoRoot 'src/discovery/cursor-store.ts')).AbsoluteUri
  $psPath = $StatePath.Replace('\', '\\')
  & $node --input-type=module -e "import { readDiscoveryCheckpoint } from '$srcUri'; const cp = await readDiscoveryCheckpoint('$psPath'); const age = Math.round((Date.now() - Date.parse(cp.updatedAt)) / 1000); console.log(JSON.stringify({ committedSlot: cp.committedSlot, updatedAt: cp.updatedAt, ageSeconds: age, abandonedRanges: cp.abandonedRanges?.length ?? 0 }));"
} else { 'checkpoint: node atau file belum tersedia' }

'--- journal & ledger & cache ---'
if (Test-Path $journalPath) {
  $lines = @(Get-Content $journalPath | Where-Object { $_.Trim().Length -gt 0 })
  $journalKib = [int][math]::Round((Get-Item $journalPath).Length / 1024)
  "journal: $($lines.Count) baris, $journalKib KiB"
  if ($lines.Count) {
    $last = $lines[-1] | ConvertFrom-Json
    $poolShown = ''
    if ($last.pool) { $poolShown = ('' + $last.pool).Substring(0, 8) + '...' }
    "terakhir: $($last.kind) occurred=$($last.occurredAt) pool=$poolShown"
  }
} else { 'journal: belum ada' }
if (Test-Path $ledgerPath) { "ledger : $(Get-Content $ledgerPath -Raw)" -replace '\s+', ' ' }
else { 'ledger : belum ada (belum ada charge dari proses sini)' }
if (Test-Path $candlesPath) {
  $poolDirs = @(Get-ChildItem $candlesPath -Directory)
  $missing = 0; $harvested = 0
  foreach ($dir in $poolDirs) {
    $metaPath = Join-Path $dir.FullName 'harvest-meta.json'
    if (Test-Path $metaPath) {
      try { $meta = Get-Content $metaPath -Raw | ConvertFrom-Json } catch { $meta = $null }
      if ($meta) { if ($meta.missing) { $missing++ } else { $harvested++ } }
    }
  }
  "candles: $($poolDirs.Count) pool ($harvested terisi, $missing tidak-terindeks)"
} else { 'candles: cache belum ada' }

'--- backups ---'
if (Test-Path $backupRoot) {
  $snaps = @(Get-ChildItem $backupRoot -Directory -Filter 'snapshot-*' | Sort-Object Name -Descending)
  if ($snaps.Count) {
    $snapBytes = (Get-ChildItem $snaps[0].FullName -Recurse -File | Measure-Object -Property Length -Sum).Sum
    $snapKib = [int][math]::Round($snapBytes / 1024)
    "backup : $($snaps.Count) snapshot, terbaru $($snaps[0].Name), $snapKib KiB"
  }
  else { 'backup : folder ada, belum ada snapshot' }
} else { 'backup : belum pernah berjalan (jalankan scripts\backup-data.ps1)' }
