# Local model hints, accounts and fallback

All commands produce the usual JSON envelope and accept `--json`. Model discovery and capability checks run locally without starting an agent, MCP server or daemon.

```sh
orca-lite agent models [--agent codex] [--bot reviewer]
orca-lite agent capabilities --agent codex [--repo PATH] [--bot reviewer]
orca-lite account add --agent codex --name work --home ABSOLUTE_PATH
orca-lite account select --agent codex --name work [--bot reviewer]
orca-lite account unselect --agent codex [--bot reviewer]
orca-lite account list [--agent codex] [--bot reviewer]
orca-lite account remove --agent codex --name work
orca-lite cooldown list
orca-lite cooldown reset --agent codex [--model MODEL] [--account work]
orca-lite cooldown reset --all
```

## Accounts and sessions

Register an existing private directory that the user owns. Account mutation and cooldown resets are user actions. An agent cannot perform them using the CLI. `remove` deletes the registration, choices and associated cooldowns. It leaves the directory intact.

The bot's choice for each agent takes precedence over its global choice. Without either choice the CLI uses its normal default home. The account list shows explicit selections in the requested scope. Selecting another account replaces that choice, and `unselect` takes it back. A dispatched worker uses the coordinator bot's policy when one is available.

Only Claude receives `CLAUDE_CONFIG_DIR` and only Codex receives `CODEX_HOME`. Agent launches remove both inherited overrides first. Turns capture their selected homes and validate them again before spawning. A missing, linked, shared-writable or conflicting home fails the launch. Use physical paths, including on macOS where some system paths are links. Windows requires local drive paths and an ACL that lets in nobody but the user, `SYSTEM` and `Administrators`, as in a user profile. A home made by an elevated program belongs to `Administrators` and works only while OrcaLite is elevated too. The CLI manages its own credentials. Shared Orca skills and stored usage remain workspace and chat data.

A session and its checkpoints carry a fingerprint of the home that created them. Switching homes starts a fresh session with the chat history. For a terminal resume after a switch, first send a chat message to establish the new session.

## Models and MCP

`models::list` returns `models` and `warnings`. Entries have `agentId`, `model`, `source` and `verified: false`. Sources are local config, cache or builtin suggestions. Account access remains unverified. Supported hints include a literal top-level model assignment in Codex config.toml, slugs in models_cache.json, Claude and Gemini settings.json and OpenCode opencode.json. Other TOML syntax may be skipped. Catalog reads are capped at 4 MiB and 1,024 cache entries. Missing or unreadable files produce warnings without file contents.

`skills::capabilities` reports session injection limits without exporting a session file. Codex accepts stdio and streamable HTTP. An optional `codexEnabledTools` array in its MCP definition further restricts names through Codex `enabled_tools`, and an empty list turns the server off. Codex can also load the servers of its own configuration. Registry reads omit environment values and headers. Use `clearEnv: true` to clear saved stdio environment values on an edit.

Unsupported session injection is reported as `session_mcp_unsupported` for Antigravity, Gemini and custom programs. Individual limitations include `no_sandbox`, `transport_unsupported`, `server_missing`, `tools_disabled` and `allow_tools_unsupported`. Read `fallback.limits` on assistant messages, including primary replies, and `fallback.attempts` for earlier candidates. Both are available through `agent read` and `agent wait`.

The tools of a server mean the same for Claude and Codex:

| Where | Access | `allowTools` off | `allowTools` on |
| --- | --- | --- | --- |
| Chat turn | Read, Plan | refused | refused |
| Chat turn | Workspace Edit | refused | run without asking |
| Chat turn | Full access | run | run |
| Terminal | Read, Plan, Workspace Edit or none given | ask for each tool | ask for each tool |
| Terminal | Full access | run | run |

Nobody can be asked during a chat turn. Claude refuses such a tool when it is called; Codex starts without the server, and `tools_disabled` says how to get it back: allow its tools and use Workspace Edit, or continue in a terminal. OrcaLite passes `default_tools_approval_mode` (`approve` in a chat turn that may run them, `prompt` in a terminal) to Codex. A Codex too old to know this setting refuses to start with it, so update Codex then. `skills::capabilities` answers for the access of the bot, or for Workspace Edit without one.

## Circuit breaker

`accounts::command`, `accounts::selected`, `cooldown::list` and `cooldown::reset` are shared with the desktop. The cooldown key consists of agent ID, requested model and account. Omitted model and account map to empty strings. Omit the reset key only to clear all circuits.

Rate limits open immediately for five minutes by default. Two consecutive provider failures open the circuit for one minute by default. A provider retry interval or reset time overrides those durations within one second to seven days. Clock times, with or without a date, are local time. A wait in an unknown unit leaves the default. Success clears the failure streak while preserving an unexpired concurrent cooldown. A single target always runs. With multiple candidates the runner skips cooling targets and records the reason and remaining milliseconds. When all are cooling, the stored error includes the earliest retry and reset command. The user's original message stays in the chat.

## In the app

**Settings > Accounts** lists, adds, chooses and removes accounts, for every bot or for one, and shows what is cooling down with a button to end it. Removing an account keeps its folder and the login in it. The model fields of a bot suggest the names of `agent models` once you use them and take any other name; OrcaLite does not check them with the provider. The tools page of a bot names the MCP servers its chats go without and how to get them back, and a reply says the same about the agent that answered.
