$ErrorActionPreference = 'Stop'
foreach ($key in 'ORCA_REQUIRE_SIGNED','WINDOWS_CERT_PASSWORD','WINDOWS_CERT_PFX_BASE64','WINDOWS_CERT_PFX_PATH','WINDOWS_TIMESTAMP_URL') {
  Set-Item "Env:$key" '1'
  $refused = $false
  try { & "$PSScriptRoot/build-release-windows.ps1" -CheckSigning }
  catch {
    if ($_.Exception.Message -notmatch 'WINDOWS_CERT_PFX_PATH') { throw }
    $refused = $true
  } finally { Remove-Item "Env:$key" }
  if (!$refused) { throw "Incomplete credentials accepted for $key" }
}
& "$PSScriptRoot/build-release-windows.ps1" -CheckSigning
