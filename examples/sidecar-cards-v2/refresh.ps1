# Collect your data here. Write only to ORCA_LITE_SIDECAR_DATA_FILE: any other new file in this
# folder counts as a change of the package and has to be approved again.
$ErrorActionPreference = 'Stop'
$data = [ordered]@{
  summary = 'Sample data from refresh.ps1'
  updatedAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
  search = $true
  filters = $true
  metrics = @(
    @{ label = 'Uptime'; value = 99.9; unit = '%'; trend = 'up' },
    @{ label = 'Open incidents'; value = 1; trend = 'flat' }
  )
  actions = @('recheck', 'docs')
  sections = @(
    @{
      id = 'services'; title = 'Services'; collapsed = $false
      items = @(
        @{ id = 'api'; title = 'API'; subtitle = 'Slow responses'; badge = 'Degraded'; tags = @('backend', 'attention')
           fields = @(@{ label = 'p95'; value = 840; unit = 'ms' }); actions = @('explain') },
        @{ id = 'web'; title = 'Website'; badge = 'OK'; tags = @('frontend'); url = 'https://example.com/' }
      )
    },
    @{
      id = 'deploys'; title = 'Deploys'; collapsed = $true; items = @()
      table = @{ columns = @('Service', 'Version', 'Healthy'); rows = @(@('API', '2.4.1', $false), @('Website', '1.9.0', $true)) }
    }
  )
}
# Without a byte order mark, which JSON does not allow.
[IO.File]::WriteAllText($env:ORCA_LITE_SIDECAR_DATA_FILE, ($data | ConvertTo-Json -Depth 8))
