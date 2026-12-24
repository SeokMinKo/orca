#requires -Version 5.1
# Builds the Windows installer and a portable archive. -StageOnly stops once the programs that the
# app bundles are in place: any build of src-tauri on Windows needs them there.
param([switch]$StageOnly)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
if (-not $env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR = Join-Path $PWD 'target' }

# A failing program does not stop a script by itself.
function Invoke-Checked([string]$Program, [string[]]$Arguments) {
  & $Program @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$Program $($Arguments -join ' ') failed with exit code $LASTEXITCODE" }
}

function Assert-Program([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "$Path is missing" }
  if ((Get-Item -LiteralPath $Path).Length -eq 0) { throw "$Path is empty" }
}

$release = Join-Path $env:CARGO_TARGET_DIR 'release'
$stage = Join-Path $PWD 'src-tauri/windows-stage'
$programs = 'orca-lite.exe', 'orca-lite-daemon.exe'

$build = @('build', '--locked', '-p', 'orca-lite-cli', '-p', 'orca-lite-daemon')
# A development build of the app copies these over the ones in target/debug, so they have to match.
$built = Join-Path $env:CARGO_TARGET_DIR 'debug'
if (-not $StageOnly) { $build += '--release'; $built = $release }
Invoke-Checked 'cargo' $build
New-Item -ItemType Directory -Force -Path $stage | Out-Null
foreach ($name in $programs) {
  Copy-Item -Force -LiteralPath (Join-Path $built $name) -Destination $stage
  Assert-Program (Join-Path $stage $name)
}
if ($StageOnly) { return }

$bundle = Join-Path $release 'bundle'
foreach ($old in 'nsis', 'portable') {
  $dir = Join-Path $bundle $old
  if (Test-Path -LiteralPath $dir) { Remove-Item -Recurse -Force -LiteralPath $dir }
}
Invoke-Checked 'npx.cmd' @('tauri', 'build', '-c', 'src-tauri/tauri.windows.conf.json')
$installers = @(Get-ChildItem -Path (Join-Path $bundle 'nsis') -Filter '*.exe')
if ($installers.Count -ne 1) { throw "Expected one installer, found $($installers.Count)" }

# The same files at the same places as the installer puts them.
$portable = Join-Path $bundle 'portable/OrcaLite'
New-Item -ItemType Directory -Force -Path (Join-Path $portable 'computer-use-windows') | Out-Null
Copy-Item -LiteralPath (Join-Path $release 'OrcaLite.exe') -Destination $portable
foreach ($name in $programs) { Copy-Item -LiteralPath (Join-Path $stage $name) -Destination $portable }
Copy-Item -LiteralPath 'native/computer-use-windows/runtime.ps1' -Destination (Join-Path $portable 'computer-use-windows')
Copy-Item -Recurse -LiteralPath 'resources/builtin-skills' -Destination $portable
foreach ($file in @('OrcaLite.exe') + $programs + @(
    'computer-use-windows/runtime.ps1'
    'builtin-skills/orca-lite-computer/SKILL.md'
    'builtin-skills/orca-lite-orchestration/SKILL.md'
  )) {
  Assert-Program (Join-Path $portable $file)
}
$archive = Join-Path $bundle 'portable/OrcaLite-windows-x64-portable.zip'
Compress-Archive -Path (Join-Path $portable '*') -DestinationPath $archive
Assert-Program $archive

foreach ($file in @($installers.FullName) + $archive) {
  '{0:N1} MB  {1}  {2}' -f ((Get-Item -LiteralPath $file).Length / 1MB), (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash, $file
}
