# Removes the MemecoinBot scheduled tasks (stream watchdog, candle harvest,
# mint facts, data backup). Does not stop any currently
# running stream/loop process; stop those manually if needed.
$ErrorActionPreference = 'Stop'
foreach ($name in @('MemecoinBot Stream Watchdog', 'MemecoinBot Candle Harvest',
  'MemecoinBot Mint Facts', 'MemecoinBot Data Backup')) {
  $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  if ($task) {
    Unregister-ScheduledTask -TaskName $name -Confirm:$false
    Write-Output "removed: $name"
  } else {
    Write-Output "absent : $name"
  }
}
