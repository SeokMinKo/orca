# Local model hints, accounts and fallback

All commands produce the usual JSON envelope and accept `--json`. Model discovery and capability checks run locally without starting an agent, MCP server or daemon.

```sh
orca-lite agent models [--agent codex] [--bot reviewer]
orca-lite agent capabilities --agent codex [--repo PATH] [--bot reviewer]
orca-lite agent settings get [--agent codex]
orca-lite agent settings set --agent codex [--model MODEL] [--effort high]
orca-lite agent settings clear --agent codex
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

## Default model and effort

Each agent, built in or your own, has a default `model` and `effort`. Every turn fills in each value on its own, in this order: chosen in the chat, the bot or fallback entry, the agent's default, the provider's default. The agents of a fallback chain use their own defaults; what a chat chose applies to the first agent only and is dropped when the chat changes its agent. The effort `default` stops the search and leaves the choice to the provider.

| Agent | Model | Effort | Efforts |
| --- | --- | --- | --- |
| `claude` | `--model M` | `--effort E` | low, medium, high, xhigh, max |
| `codex` | `-m M` | `-c model_reasoning_effort=E` | none, minimal, low, medium, high, xhigh, max |
| `antigravity` | `--model=M` | `--effort=E` | low, medium, high, xhigh, max |
| `opencode` | `--model provider/M` | `--variant E` | minimal, low, medium, high, xhigh, max, if the model has that variant |
| `gemini` | `-m M` | left out | none |
| your own | `{model}` and `ORCA_LITE_MODEL` | `{effort}` and `ORCA_LITE_EFFORT` | all, once its arguments contain `{effort}` |

An effort a CLI does not know is left out and logged as `agent_effort_left_out`. Model names take letters, digits and `._:/@-`, up to 128, without a leading `-` or a `..` part. Terminals opened for an agent use the CLI's own settings.

Settings → Agents sets the model and effort of each agent. A bot's form and the `Model and effort` button of a chat override them and show what they inherit. An agent without an effort setting shows `미지원 (기본값)`. The agent and access picked in a bot's chat last until the app closes; the model and effort stay with the chat.

In the app: `agent_settings_list({agent?})`, `agent_defaults_set({agent,model,effort})` and `thread_model_set({id,model,effort})` for one chat. Both setters replace both values; null clears one. `thread_create` also takes `model` and `effort`.

## Skills in a message

Typing `@` in a chat, or its Skills button, opens the list. Each picked skill is an `@name` in the message and a chip above it. Skills recorded in the browser can be renamed in the list and on the Skills page.

`skill_registry_list({workspace?|bot?,query?})` returns the `SKILL.md` files and the skills recorded in the app as one list. `readonly` is true for files. Ids never change: `md-…` comes from the path of a file, `ba-…` is given out once. `user_skill_save({skill})` adds a recorded skill, or replaces the one whose `id` it names. `user_skill_rename({id,displayName,name?})` changes the title and optionally the word after `@`. `user_skill_delete({id})` removes it. They live in `user-skills.json`, readable only by the user.

```json
{"name":"login-flow","displayName":"Sign in","description":"Signs in to the shop","scope":"global",
 "execution":{"kind":"browser_action","recordingId":"rec_1","stepsRef":"rec_1/steps.json",
              "allowedOrigins":["https://example.org"],"vaultRefs":["vault://demo_1"]}}
```

`scope` is `global`, `user`, `bot` or `workspace`; the last two need `scopeId`, a slug or a path. Unknown fields, logins that are not `vault://<id>` and text that looks like a secret are refused.

`chat_send({threadId,message,options?})`, `browser_chat_send` and `chat_decide` take `options.skills`, a list of ids. An unknown or switched-off id refuses the message. An `@name` at the start of a line or after a space picks the skill too; one that fits none stays a word. Names inside `untrusted_web_content` pick nothing. A file's text goes to the agent with the message, up to 16 KB each and 40 KB together, and a recorded skill as its `execution`. At most eight per message. `options.agentId` and `options.mode` choose the agent and access of a bot's chat for that message only.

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
