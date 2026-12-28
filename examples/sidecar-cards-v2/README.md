# Cards sidecar

One package for macOS and Windows: `refresh.sh` and `refresh.ps1` write the same cards.

```sh
orca-lite sidecar validate .
orca-lite sidecar pack . --out ../my-sidecar.zip
orca-lite sidecar install ../my-sidecar.zip
orca-lite sidecar trust <id>                      # what it may do, and the hash of all its files
orca-lite sidecar trust <id> --approve <sha256>
orca-lite sidecar refresh <id>
```

- Write only to `ORCA_LITE_SIDECAR_DATA_FILE`. Any other change below the installed folder ends the approval.
- Commands see `PATH`, `HOME`, the temporary folder, `LANG` and `ORCA_LITE_SIDECAR_*`. Name others in `permissions.envAllow`.
- Cards refer to the `actions` of `sidecar.json` by id. An action needs its entry in `permissions.actions` as well.
