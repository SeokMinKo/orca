---
name: orca-lite-orchestration
description: Coordinate local bots, isolated workers, decisions and replies.
---
Inside OrcaLite, use the adjacent orca-lite program for orchestration even when an external orca-cli skill is available. Keep the supplied data directory and sender identity.
Run `orca-lite orchestrate run-create --title 'Review'`, then `task-create --title 'Review' --spec 'Inspect changes'` in the same command group. Pass --run and --task explicitly when multiple runs exist.
Use `orca-lite orchestrate worker-start --repo <path> --task <id> --agent codex` and worker-read --dispatch <id>. Release only after saving work.
Send a question with `orca-lite orchestration send --to bot:<name> --type question --body-file <path>`. Reply with `orca-lite orchestration reply --id <id> --body <text>`. A status never wakes a bot.
