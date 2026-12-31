# Workspace links, notifications and hooks

What `orca-lite ports`, `file`, `reference`, `hook` and `notifications` do, and what they never do.

## Ports

`ports [--worktree <path> | --all]` asks the system once which local TCP ports listen. Nothing polls and no name is
looked up. A port belongs here when its program descends from a terminal, an agent or the app, or works in a
registered worktree. An unregistered path is refused.

- `unreadable` lists programs of ours that the system would not show, and `hidden` counts the others it kept back.
- `daemonError` tells that the terminals are unknown, so only the folders were used.
- Windows does not tell the folder of another program. There `byFolder` is `false` and only the process tree counts.

## Files

`file open <path> [--line <n>] [--column <n>]` and `file diff <path> [--staged]` ask the running app and return its
answer as the exit code. The app is never started. The path must be a real file in a registered worktree. The app
checks it again and sends its main window `file://request`:

```json
{ "kind": "open", "workspace": "/repo", "path": "src/a.rs", "line": 3, "column": 1, "staged": false }
```

A request that is older than three seconds is dropped, and a starting app removes what is left.

## References

`reference add <url>` takes `https://github.com/<owner>/<repo>/pull/<n>` or `/issues/<n>`. Only `reference refresh`
uses the network: it runs the user's own `gh` without a shell. When that fails, the last known state stays and
`errorCode` says why: `gh_missing`, `gh_signed_out`, `gh_timeout` or `gh_failed`.

## Events

| Event | When |
| --- | --- |
| `item.needs_you` | An item starts to wait for the user. |
| `gate.created` | A decision gate opens. |
| `worker.done`, `worker.failed` | A worker ends. A stopped or interrupted one does not count. |
| `automation.failed` | A scheduled run fails. |
| `chat.done`, `chat.failed` | A reply ends in a chat that is not on screen. |
| `chat.approval` | A plan in such a chat waits for approval. |
| `group.done` | The bots of a group chat have written the conclusion of a discussion. |

SQLite triggers write an event in the transaction of the change itself. Whoever marks it first handles it, so the app
and the daemon together notify once and run each hook at most once. A crash in between means not at all. An event
is worth handling for ten minutes and is deleted after seven days.

## Notifications

`notifications status|on|off|list`. At most five appear per minute. Titles go to the system as arguments, never as part
of a script. Debug builds, `CI` and `ORCA_BACKGROUND_LAUNCH=1` only record them.

## Hooks

`hook add --event <event> -- <program> [args]`, then `hook list` shows the SHA-256, then
`hook trust <id> --sha256 <hash>`. `hook test <id>` runs an approved hook with a sample, `hook runs` shows the results.

- The hash covers the event, every argument, and the real path and whole content of the program. One changed byte stops
  the hook until the user approves it again. Links, shells and interpreters as the program, and arguments that name
  another file by its absolute path are refused: name the script itself.
- What runs is a private copy of the bytes that were checked, so a file swapped after the check has no effect.
  A script finds the files next to it through `ORCA_LITE_HOOK_PROGRAM`, its real path, and not through `$0`.
- The event arrives as JSON on standard input, with the title but no output of a worker or an automation.
- Hooks run one after another, for at most 30 seconds each, with 16 KB of output kept. A failure is only recorded.
- Only the user adds, approves or removes a hook. A hook's own program cannot do that, cannot use the daemon, and what it
  changes calls no hook and wakes no bot. A hook that writes into a watched folder can still start that automation. Like for agents,
  this stops mistakes; it is no sandbox for a program that clears its environment.

## In the app

- The header of a worktree has a button for its ports and one to link an issue or a pull request. Ports are read when you open the list or press **Look again**. GitHub is asked only when you press the refresh button of a link.
- **Settings > Notifications** switches notifications, shows the latest ones and manages hooks. **Review…** shows the event, the command, the real path and the SHA-256 before you approve a hook. *Changed since approval* and *Cannot run* mean that the hook does not run.
- `orca-lite file open` and `file diff` use the tab that is open already and keep text you have not saved.
