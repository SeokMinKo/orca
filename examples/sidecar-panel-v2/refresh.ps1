# Write only to ORCA_LITE_SIDECAR_DATA_FILE: any other new file here has to be approved again.
$ErrorActionPreference = 'Stop'
$data = @{
  updatedAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
  items = @(@{ name = 'API'; value = 72 }, @{ name = 'Website'; value = 38 }, @{ name = 'Queue'; value = 91 })
}
[IO.File]::WriteAllText($env:ORCA_LITE_SIDECAR_DATA_FILE, ($data | ConvertTo-Json -Depth 5))
