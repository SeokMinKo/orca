#requires -Version 5.1
# Builds the Windows installer and a portable archive. -StageOnly stops once the programs that the
# app bundles are in place: any build of src-tauri on Windows needs them there.
param([switch]$StageOnly, [switch]$CheckSigning)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
if (-not $env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR = Join-Path $PWD 'target' }

# A failing program does not stop a script by itself.
function Invoke-Checked([string]$Program, [string[]]$Arguments) {
  & $Program @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$Program failed with exit code $LASTEXITCODE" }
}

function Assert-Program([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "$Path is missing" }
  if ((Get-Item -LiteralPath $Path).Length -eq 0) { throw "$Path is empty" }
}

$pfx = $env:WINDOWS_CERT_PFX_PATH
$encoded = $env:WINDOWS_CERT_PFX_BASE64
$password = $env:WINDOWS_CERT_PASSWORD
$timestamp = $env:WINDOWS_TIMESTAMP_URL
$sign = $pfx -or $encoded -or $password -or $timestamp
$needs = 'Set WINDOWS_CERT_PFX_PATH or WINDOWS_CERT_PFX_BASE64, WINDOWS_CERT_PASSWORD and WINDOWS_TIMESTAMP_URL.'
if (-not $sign) {
  Write-Host "UNSIGNED. $needs"
  if ($env:ORCA_REQUIRE_SIGNED -and $env:ORCA_REQUIRE_SIGNED -ne '0') { throw $needs }
} elseif (([bool]$pfx -eq [bool]$encoded) -or !$password -or $timestamp -notmatch '^https?://[^ ]+$') {
  throw $needs
}
if ($CheckSigning) { return }
function Sign-Program([string]$File) {
  Assert-Program $File
  if (!$sign) { return }
  Invoke-Checked $tool @('sign', '/fd', 'SHA256', '/f', $pfx, '/p', $password, '/tr', $timestamp, '/td', 'SHA256', $File)
  Invoke-Checked $tool @('verify', '/pa', $File)
}

$temporary = $null
try {
if ($sign) {
  $tool = (Get-Command signtool.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
  if (!$tool) {
    $tool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" |
      Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
  }
  if (!$tool) { throw 'Missing Windows SDK signtool.exe' }
  if ($encoded) {
    $temporary = Join-Path ([IO.Path]::GetTempPath()) ("orca-" + [guid]::NewGuid() + ".pfx")
    [IO.File]::WriteAllBytes($temporary, [Convert]::FromBase64String($encoded))
    $pfx = $temporary
  }
  Assert-Program $pfx
  Remove-Item Env:WINDOWS_CERT_PASSWORD, Env:WINDOWS_CERT_PFX_BASE64 -ErrorAction SilentlyContinue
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
foreach ($name in $programs) { Sign-Program (Join-Path $stage $name) }

$bundle = Join-Path $release 'bundle'
foreach ($old in 'nsis', 'portable') {
  $dir = Join-Path $bundle $old
  if (Test-Path -LiteralPath $dir) { Remove-Item -Recurse -Force -LiteralPath $dir }
}
Invoke-Checked 'npx.cmd' @('tauri', 'build', '--no-bundle', '-c', 'src-tauri/tauri.windows.conf.json')
Sign-Program (Join-Path $release 'OrcaLite.exe')
Invoke-Checked 'npx.cmd' @('tauri', 'bundle', '--no-binary-patching', '-c', 'src-tauri/tauri.windows.conf.json')
$installers = @(Get-ChildItem -Path (Join-Path $bundle 'nsis') -Filter '*.exe')
if ($installers.Count -ne 1) { throw "Expected one installer, found $($installers.Count)" }

Sign-Program $installers[0].FullName
if ($sign) {
  Invoke-Checked $tool @('verify', '/pa', (Join-Path $release 'OrcaLite.exe'))
  foreach ($name in $programs) { Invoke-Checked $tool @('verify', '/pa', (Join-Path $stage $name)) }
}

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
  $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash
  Set-Content -LiteralPath "$file.sha256" -Value "$hash  $([IO.Path]::GetFileName($file))" -Encoding ascii
  '{0:N1} MB  {1}  {2}' -f ((Get-Item -LiteralPath $file).Length / 1MB), (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash, $file
}

if ($sign) { Write-Host 'SIGNED and verified with Authenticode' }
} finally {
  if ($temporary -and (Test-Path -LiteralPath $temporary)) { Remove-Item -Force -LiteralPath $temporary }
}
