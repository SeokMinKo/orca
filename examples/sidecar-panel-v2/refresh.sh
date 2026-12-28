# Write only to ORCA_LITE_SIDECAR_DATA_FILE: any other new file here has to be approved again.
set -eu
now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
cat > "$ORCA_LITE_SIDECAR_DATA_FILE" <<JSON
{ "updatedAt": "$now", "items": [{ "name": "API", "value": 72 }, { "name": "Website", "value": 38 }, { "name": "Queue", "value": 91 }] }
JSON
