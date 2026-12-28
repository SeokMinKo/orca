# Interrupted work

A reply that was still running when its process ended is *interrupted*. It waits until the user
resumes or dismisses it. Nothing resumes by itself.

## Terms

| Term | Meaning |
| --- | --- |
| instance | One run of the app or the daemon: a random ID, its PID and a lock file in `run/instances` that the system frees when the process ends, however it ends. |
| interruption | One row in `interruptions` per cut-off reply: `interrupted`, then `resumed` or `dismissed`. |
| request | What the user first asked. A resumed turn that is cut off again keeps the first request. |

## Detection

- **Shutdown** (quit, SIGTERM, SIGINT): the runner refuses new turns, stores the text, the steps and the
  provider session, marks the reply, and only then ends the process tree.
- **Crash** (SIGKILL, power loss): a running reply is saved at most every 500 ms. The next app or daemon marks
  replies whose instance no longer holds its lock. A PID alone decides only for rows older than this table.
- **A live daemon** holds its lock, so its replies are never marked. The app shows them from the database
  and from the events the daemon forwards.
- **Queued turns** (mail for a chat that is still answering) are stored in `queued_turns` and become
  interruptions in the same way.
- An interrupted worker is `stopped`, not `failed`, so no completion mail wakes its coordinator. Mail that
  already started a turn is not delivered a second time.

## Resume and dismiss

- `interrupted -> resumed` happens in the transaction that stores the new turn. Of any number of clicks,
  windows and commands exactly one starts; the others get `started: false` and the present state. A start
  that fails before that transaction leaves the work interrupted.
- With a provider session the agent gets a note (it was cut off, look at the workspace first, do not repeat
  edits) and the request. Without one it also gets the chat so far and the saved part of the reply.
- `interrupted -> dismissed` is final, also after a restart. The chat keeps the partial reply.

| | List | Resume | Dismiss |
| --- | --- | --- | --- |
| Command line | `orca-lite interrupted list` | `... resume <id>` | `... dismiss <id>` |
| Daemon | `interrupted_list` | `interrupted_resume` | `interrupted_dismiss` |
| App | `interrupted_list` | `interrupted_resume` | `interrupted_dismiss` |

The event `interrupted://changed` tells every open window to read the list again.

## Limits

- Text from the last 500 ms before a crash can be missing, and the usage of a reply that crashed is unknown.
- An agent without a native approval mode still refuses to run in an `ask` chat. The work stays interrupted.
- Only the user resumes or dismisses. Every program the app or the daemon starts by itself (agents, scheduled
  commands, scripts, status lines, MCP servers) gets `ORCA_LITE_AGENT=1`, and the command line then refuses `resume`,
  `dismiss` and `statusline approve`. This stops mistakes; it is no sandbox for a program that clears its environment.
- On macOS and Linux a killed daemon (SIGKILL) cannot take its agent along. The agent lives on without an owner until
  it next writes to its closed output, or until its work is done if it writes nothing. On Windows the job object
  (`KILL_ON_JOB_CLOSE`) ends it together with the daemon. A resume right after such a crash can therefore overlap with
  the old agent, and in `edit` mode both may change the same files. Check that no old agent process is left first.
  A shutdown (quit, SIGTERM) ends the agents on every system.
