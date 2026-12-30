#requires -Version 7
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$bundle = Join-Path $PWD 'target/release/bundle'
$work = Join-Path $env:RUNNER_TEMP ("Orca Lite " + [guid]::NewGuid())
$env:ORCA_LITE_DATA_DIR = Join-Path $work 'profile'
$env:ORCA_BACKGROUND_LAUNCH = '1'
$files = foreach ($glob in 'nsis/*.exe', 'portable/*.zip') {
  $matchesFound = @(Get-ChildItem (Join-Path $bundle $glob) -File)
  if ($matchesFound.Count -ne 1) { throw "Expected one $glob" }
  $file = $matchesFound[0]
  if ($file.Length -lt 1MB -or $file.Length -gt 30MB) { throw "Invalid artifact size: $file" }
  $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $file.FullName).Hash
  if ((Get-Content -LiteralPath "$($file.FullName).sha256" -Raw).Trim() -ne "$hash  $($file.Name)") { throw 'Checksum mismatch' }
  $file
}
Expand-Archive -LiteralPath $files[1].FullName -DestinationPath $work
$unpacked = Join-Path $work 'installer'
& 7z.exe x -y "-o$unpacked" $files[0].FullName | Out-Null
if ($LASTEXITCODE) { throw 'Cannot inspect NSIS payload' }
$bytes = 0
foreach ($name in 'OrcaLite.exe', 'orca-lite.exe', 'orca-lite-daemon.exe', 'computer-use-windows/runtime.ps1') {
  $item = Get-Item -LiteralPath (Join-Path $work $name)
  if (!$item.Length) { throw "Empty $name" }
  $installed = @(Get-ChildItem -LiteralPath $unpacked -Recurse -File | Where-Object Name -eq $item.Name)
  if ($installed.Count -ne 1 -or
      (Get-FileHash -LiteralPath $installed[0].FullName -Algorithm SHA256).Hash -ne
      (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash) {
    throw "NSIS payload mismatch for $name"
  }
  $bytes += $item.Length
  Write-Host ('{0}: {1} bytes ({2:N2} MiB)' -f $name, $item.Length, ($item.Length / 1MB))
}
Write-Host ('Portable programs: {0} bytes ({1:N2} MiB), limit 30 MiB' -f $bytes, ($bytes / 1MB))
if ($bytes -gt 30MB) { throw 'Portable programs exceed 30 MiB' }
$cli = Join-Path $work 'orca-lite.exe'
function Invoke-Lite([string[]]$Arguments) {
  $output = & $cli @Arguments
  if ($LASTEXITCODE) { throw "CLI failed: $output" }
  $response = $output | ConvertFrom-Json
  if (!$response.ok) { throw 'Missing success response' }
  return $response.result
}
$daemon = Start-Process (Join-Path $work 'orca-lite-daemon.exe') -WindowStyle Hidden -PassThru
try {
  $deadline = [datetime]::UtcNow.AddSeconds(15)
  do {
    if ($daemon.HasExited -or [datetime]::UtcNow -gt $deadline) { throw 'Named pipe unavailable' }
    Start-Sleep -Milliseconds 100
    $state = Invoke-Lite @('daemon','status')
  } until ($state.running)
  if ($state.pid -ne $daemon.Id -or (Invoke-Lite @('daemon','schema')).protocol -ne 1) { throw 'Wrong daemon or protocol' }
  $token = Join-Path $env:ORCA_LITE_DATA_DIR 'run/daemon.token'
  $secret = [IO.File]::ReadAllText($token)
  if ($secret -notmatch '^[a-f0-9]{64}$') { throw 'Malformed token' }
  try {
    [IO.File]::WriteAllText($token, 'wrong')
    & $cli daemon status | Out-Null
    if ($LASTEXITCODE -eq 0) { throw 'Accepted incorrect token' }
  } finally { [IO.File]::WriteAllText($token, $secret) }

  $term = Invoke-Lite @('terminal','create','--cwd',$work,'--',$env:ComSpec,'/d','/q')
  $tid = [string]$term.id
  Invoke-Lite @('terminal','send',$tid,'--text','echo ORCA_%OS% & exit','--enter')
  Invoke-Lite @('terminal','wait',$tid,'--for','exit','--timeout-ms','15000')
  if ((Invoke-Lite @('terminal','read',$tid)).text -notmatch 'ORCA_Windows_NT') { throw 'ConPTY output missing' }
  Invoke-Lite @('terminal','close',$tid)
  Invoke-Lite @('agent','installed')
  Invoke-Lite @('agent','list')
  Invoke-Lite @('worktree','ps')
  Invoke-Lite @('search','--index-status')
  Invoke-Lite @('search','release "*" OR foo:(')
  if (!(Invoke-Lite @('computer','capabilities'))) { throw 'Missing Computer Use capabilities' }
  $login = Join-Path $work 'login'
  foreach ($op in 'status','enable','disable') {
    $state = Invoke-Lite @('daemon','autostart',$op,'--dir',$login)
    if ($state.enabled -ne ($op -eq 'enable')) { throw "Invalid autostart $op" }
  }
  $script = @'
$child = Start-Process "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -ArgumentList '-NoProfile -Command Start-Sleep -Seconds 60' -WindowStyle Hidden -PassThru
[IO.File]::WriteAllText((Join-Path $env:ORCA_LITE_DATA_DIR 'child.pid'), "$PID,$($child.Id)")
$child.WaitForExit()
'@
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))
  $shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $a = Invoke-Lite @('automations','create','--name','ci','--once','--by','1h','--',$shell,'-NoProfile','-EncodedCommand',$encoded)
  $aid = [string]$a.id
  Invoke-Lite @('automations','edit',$aid,'--name','updated')
  $shown = Invoke-Lite @('automations','show',$aid)
  if ($shown.name -ne 'updated' -or $shown.approved) { throw 'Invalid edit or trust' }
  Invoke-Lite @('automations','approve',$aid,'--sha256',$shown.sha256)
  $run = Invoke-Lite @('automations','run',$aid)
  $pidFile = Join-Path $env:ORCA_LITE_DATA_DIR 'child.pid'
  $deadline = [datetime]::UtcNow.AddSeconds(15)
  do {
    if ([datetime]::UtcNow -gt $deadline) { throw 'Automation child never started' }
    Start-Sleep -Milliseconds 100
  } until ((Test-Path $pidFile) -and (Get-Content -Raw $pidFile) -match '^\d+,\d+$')
  $children = [int[]]((Get-Content -Raw $pidFile).Split(','))
  $finished = Invoke-Lite @('automations','cancel-run',[string]$run.runId)
  if ($finished.status -ne 'cancelled') { throw 'Cancellation failed' }
  if (Get-Process -Id $children -ErrorAction SilentlyContinue) { throw 'Surviving Job Object member' }
  node scripts/update-smoke.mjs $cli
  if ($LASTEXITCODE) { throw 'Update fixture failed' }
} catch {
  # Stopping the daemon can fail as well, and PowerShell then reports only that.
  Write-Host "Smoke test failed: $_`n$($_.ScriptStackTrace)"
  throw
} finally {
  Invoke-Lite @('daemon','stop')
  if (!$daemon.WaitForExit(10000)) { throw 'Daemon did not stop' }
}
if ((Test-Path $token) -or (Get-Process | Where-Object { $_.Path -like "$work\*" })) { throw 'Residual runtime state' }
