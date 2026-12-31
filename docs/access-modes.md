# Access modes and built-in agents

Every chat, bot and worker runs in one of four modes. `AccessMode` in `crates/orca-lite-core/src/access.rs` names them; each reply records the one it ran with in `messages.permission_mode` before its agent starts.

| Mode | What the agent may do | Default of |
| --- | --- | --- |
| `read` | Read and answer | New chats, new and imported bots |
| `ask` | Plan; one approval lets one turn edit | Chats started from a review |
| `edit` | Change files of the workspace, within the limits of its CLI | Workers |
| `full` | Everything your account can, without a sandbox and without questions | Nothing, ever |

## Full access

- The app asks before it turns this on, and the access picker beside the message box turns red while it is on. A reply names its access when that differs from what the chat allows now. It is never saved as the mode of new chats.
- `orca-lite bot create|import|update --mode full` and `orchestration worker-start --mode full` work for you, not for an agent: with `ORCA_LITE_AGENT` or `ORCA_LITE_SENDER` set they are refused. This keeps agents from doing it by accident or on request of a page they read. It is no wall against an agent that already runs without limits.
- A bot with full access also has it when a schedule or another bot starts it.
- Approving a plan gives `edit` for one turn, never `full`.

| Agent | `full`, in a chat and in a resumed terminal |
| --- | --- |
| `claude` | `--permission-mode bypassPermissions`, no `--allowedTools` |
| `codex` | `--dangerously-bypass-approvals-and-sandbox`, never with `--sandbox` or `-a` |
| `antigravity` | `--dangerously-skip-permissions` |
| `gemini` | `--approval-mode yolo` (no resumed terminal) |
| `opencode` | `OPENCODE_PERMISSION={"*":"allow","external_directory":"allow"}` |
| your own | Its command line as it is; the chat says that Orca Lite cannot limit it |

These flags exist in one function, `full_access` in `agents.rs`, and `scripts/verify-lite-guardrails.mjs` refuses them anywhere else.

## OpenCode

Found as `opencode` on the path, in `~/.opencode/bin` and in `%USERPROFILE%\.opencode\bin`. A turn is `opencode run --format json [--agent plan] [--session <id>]` with the prompt on standard input, so no prompt can be taken for an option. Unknown or damaged events are skipped.

| Mode | `OPENCODE_PERMISSION` |
| --- | --- |
| `read`, `ask` in a chat | Reading and searching in the workspace, no `.env`; everything else denied. Also `--agent plan` |
| `ask` in a terminal | As above, but editing and commands ask |
| `edit` | Also editing in the workspace, except skill folders, the verification commands from Settings and allowed MCP servers |
| `full` | See above |

The skill folders of the app and of the bot, and the shared one (`~/.agents/skills`) while "User shared" is on, may be read in every mode. In `edit` its editing tools are refused there; `read` and `ask` change nothing without a question anyway. An `edit` rule sees a file by its path from the repository, or from `/` where there is none, so `SkillFolders::locked` names each folder that way too. A repository that lies inside a skill folder stays an ordinary workspace.

The MCP servers of a chat or bot travel in `OPENCODE_CONFIG_CONTENT`, for that one process. `bot.json` holds only their names. Local, HTTP and SSE servers and "allow tools" are supported.

Known limits:

- A shared skill that is a link to a folder elsewhere is listed, but OpenCode may not read it there.
- Without a repository, a workspace inside a skill folder cannot be edited by OpenCode.
- OpenCode adds the servers of its own settings to these. Outside full access their tools are denied, but the servers still start.
- Under full access a stricter rule in your own OpenCode settings may still apply.
- Written for the V1 settings format (`permission`, `mcp.<name>`). The public documentation has begun to describe a V2 format (`permissions`, `mcp.servers`); a release that drops V1 needs another look at `opencode_rules` and `opencode_server`.

## The folder of the shell that started the app

`PWD` and `OLDPWD` never reach a child, in any spelling. Git Bash exports them as `/c/...`, which a Windows program takes for a folder that does not exist. A program started with `ChildEnv` gets a filtered environment, the few others call `drop_stale_dirs`, and a terminal on macOS or Linux gets the `PWD` of its own folder. A shell in between may set `PWD` itself, to the folder it really runs in.
