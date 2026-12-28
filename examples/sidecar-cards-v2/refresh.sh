# Collect your data here. Write only to ORCA_LITE_SIDECAR_DATA_FILE: any other new file in this
# folder counts as a change of the package and has to be approved again.
set -eu
now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
cat > "$ORCA_LITE_SIDECAR_DATA_FILE" <<JSON
{
  "summary": "Sample data from refresh.sh",
  "updatedAt": "$now",
  "search": true,
  "filters": true,
  "metrics": [
    { "label": "Uptime", "value": 99.9, "unit": "%", "trend": "up" },
    { "label": "Open incidents", "value": 1, "trend": "flat" }
  ],
  "actions": ["recheck", "docs"],
  "sections": [
    {
      "id": "services",
      "title": "Services",
      "collapsed": false,
      "items": [
        { "id": "api", "title": "API", "subtitle": "Slow responses", "badge": "Degraded", "tags": ["backend", "attention"],
          "fields": [{ "label": "p95", "value": 840, "unit": "ms" }], "actions": ["explain"] },
        { "id": "web", "title": "Website", "badge": "OK", "tags": ["frontend"], "url": "https://example.com/" }
      ]
    },
    {
      "id": "deploys",
      "title": "Deploys",
      "collapsed": true,
      "items": [],
      "table": { "columns": ["Service", "Version", "Healthy"], "rows": [["API", "2.4.1", false], ["Website", "1.9.0", true]] }
    }
  ]
}
JSON
