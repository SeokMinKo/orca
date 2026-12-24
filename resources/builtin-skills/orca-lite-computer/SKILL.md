---
name: orca-lite-computer
description: Inspect and operate authorized local application windows on macOS.
---
Start with `orca-lite computer capabilities` and `orca-lite computer permissions`. Respect denied permissions. Use list-apps and list-windows --app <app> to identify the authorized window. Use get-app-state --app <app> --window-id <id> before acting. Check the target again after changes. Never act outside the approved window or expose private content.
