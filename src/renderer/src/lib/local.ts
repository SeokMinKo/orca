import {
  call,
  type AccessMode,
  type AgentSettings,
  type BotMcp,
  type BotSkills,
  type Limit,
  type ModelTarget,
  type RevealResult,
  type SessionPerfSnapshot,
  type SidecarContextPreview,
  type SidecarViewContext,
  type Skill,
  type SkillInput,
  type StatusLineConfig,
  type StatusLineRun,
  type StatusLineState,
  type TerminalInfo,
  type Thread,
  type ThreadKind,
  type ThreadUsage,
  type TurnOptions,
  type UnifiedSkill
} from './ipc'

export type HookLog = { phase: string; status: string; output: string; workspace: string }
export type HookPlan = { trusted: boolean; sha256: string; setup?: string; archive?: string; shared: string[]; copy: string[] }
export type Context = { workspace?: string; bot?: undefined } | { bot: string; workspace?: undefined }
/** A bot's skills belong to its own workspace (`botWorkspace:<slug>`), which the core looks up, never to the open worktree. */
export const skillContext = (kind: ThreadKind, scope: string): Context => (kind === 'bot' ? { bot: scope } : { workspace: scope })
type RecordData = Record<string, unknown>
export type Account = { agentId: string; name: string; home: string; selected: boolean }
export type Cooldown = { agentId: string; model: string; account: string; reason: string; remainingMs: number }
export type Port = { port: number; address: string; pid: number; process: string; worktree: string | null; terminal: number | null }
export type Ports = {
  ports: Port[]
  /** Programs whose sockets may not be read. */
  unreadable: { pid: number; process: string }[]
  /** How many programs do not tell their folder. */
  hidden: number
  daemonError: string | null
  /** False where the system never tells the folder of a program. */
  byFolder: boolean
}
export type Reference = {
  id: number
  url: string
  kind: 'pull' | 'issues'
  number: number
  title: string | null
  state: string | null
  checks: string | null
  fetchedAt: number | null
  errorCode: string | null
  error: string | null
  attemptedAt: number | null
}
export type EventHook = {
  id: number
  event: string
  command: string[]
  state: 'trusted' | 'untrusted' | 'changed' | 'invalid'
  path?: string
  sha256?: string
  error?: string
}
export type HookRun = {
  eventId: number; event: string; title: string; hookId: number; status: string; exitCode: number | null; error: string | null
  startedAt: number; finishedAt: number | null
}
export type HookTest = { status: string; error: string | null; exitCode: number | null; stdout: string; stderr: string; durationMs: number }
export type Notice = { id: number; kind: string; title: string; bot: string | null; createdAt: number; notice: string | null }
type ProjectMcp = { sha256: string; names: string[]; trusted: boolean; allowed?: string[] }
export const local = {
  hooks: (repoId: number, approve?: string) => call<HookPlan>('repo_hooks', { repoId, approve }),
  hookLog: (workspace: string) => call<HookLog | null>('hook_log', { workspace }),
  diff: (workspace: string, action: 'list' | 'create' | 'update' | 'resolve' | 'reopen' | 'delete' | 'prompt', input: RecordData = {}) =>
    call<unknown>('diff_comments', { workspace, action, input }),
  toTerminal: (threadId: number, cols: number, rows: number, decisionId?: number) => call<TerminalInfo>('chat_to_terminal', { threadId, cols, rows, decisionId }),
  toChat: (id: number) => call<Thread>('terminal_to_chat', { id }),
  /** `options` as for the message that is approved, or its picks would be gone in the turn that acts. */
  approve: (threadId: number, messageId: number, accept: boolean, message?: string, options?: TurnOptions) =>
    call<number>('chat_decide', { threadId, messageId, accept, message, ...(options && { options }) }),
  skills: (context: Context) => call<Skill[]>('skill_catalog', context),
  asset: (context: Context, path: string, name: string) => call<string>('skill_asset', { ...context, path, name }),
  toggle: (context: Context, path: string, enabled: boolean) => call('skill_set_enabled', { ...context, path, enabled }),
  shared: (enabled: boolean) => call('shared_skills_toggle', { enabled }),
  projectMcp: (workspace: string, approve?: string) => call<ProjectMcp | null>('project_mcp', { workspace, approve }),
  mcpProjectAllow: (workspace: string, name: string, allow: boolean) =>
    call<ProjectMcp>('mcp_project_allow', { workspace, name, allow }),
  workspaceExtraBash: (commands?: string[]) => call<string[]>('workspace_extra_bash', { commands }),
  workspaceVerifyBash: (enabled?: boolean) => call<boolean>('workspace_verify_bash', { enabled }),
  inspect: (name: string, workspace?: string) => call<{ status: string; tools: { name: string; description?: string }[] }>('inspect_mcp_server', { name, workspace }),
  orchestrate: (action: string, input: RecordData = {}) => call<unknown>('orchestration_action', { action, input }),
  answer: (id: number, answer: string) => call<unknown>('item_answer', { id, answer }),
  usage: (threadId: number) => call<{ threadId: number; usage: ThreadUsage | null } | null>('chat_usage', { threadId }),
  perfMetrics: (query: { threadId?: number | null; workspace?: string | null }) =>
    call<SessionPerfSnapshot | null>('get_session_perf_metrics', {
      threadId: query.threadId ?? null,
      workspace: query.workspace ?? null
    }),
  revealPath: (candidateText: string | null | undefined, fallbackDir: string) =>
    call<RevealResult>('reveal_path_in_file_manager', {
      candidateText: candidateText ?? null,
      fallbackDir
    }),
  /** The commands of `orca-lite bot skill`. */
  botSkill: <T = BotSkills>(cmd: 'list' | 'show' | 'create' | 'save' | 'delete' | 'set' | 'policy', bot: string, input: RecordData = {}) =>
    call<T>('bot_skill', { cmd, input: { ...input, bot } }),
  /** The commands of `orca-lite bot mcp`. */
  botMcp: (cmd: 'list' | 'set' | 'policy', bot: string, input: RecordData = {}) =>
    call<BotMcp>('bot_mcp', { cmd, input: { ...input, bot } }),
  statusLine: {
    get: () => call<StatusLineState>('statusline_get'),
    save: (config: StatusLineConfig) => call<StatusLineState>('statusline_save', { config }),
    clear: () => call<StatusLineState>('statusline_clear'),
    approve: (sha256: string) => call<StatusLineState>('statusline_approve', { sha256 }),
    run: (place: { thread: number | null; bot: string | null; workspace: string | null }) =>
      call<StatusLineRun>('statusline_run', place)
  },
  accounts: (bot: string | null) => call<Account[]>('account_list', { bot }),
  changeAccount: (action: 'add' | 'select' | 'unselect' | 'remove', input: RecordData) => call<unknown>('account_change', { action, input }),
  cooldowns: () => call<Cooldown[]>('cooldown_list'),
  /** One of them, or all without one. */
  resetCooldown: (one?: Cooldown) =>
    call<number>('cooldown_reset', { agent: one?.agentId ?? null, model: one?.model ?? '', account: one?.account ?? '' }),
  models: (agent: string, bot: string | null) =>
    call<{ models: { model: string; source: string }[]; warnings: { reason: string }[] }>('models_list', { agent, bot }),
  agentSettings: (agent?: string) => call<AgentSettings[]>('agent_settings_list', { agent }),
  /** Replaces both; null leaves the choice to the provider. */
  saveAgentDefaults: (agent: string, model: string | null, effort: string | null) =>
    call<ModelTarget>('agent_defaults_set', { agent, model, effort }),
  /** Replaces both for one chat; null follows the bot and then the agent's default. */
  threadModel: (id: number, model: string | null, effort: string | null) => call<Thread>('thread_model_set', { id, model, effort }),
  /** Everything `@` and the Skills button can offer here. */
  pickSkills: (context: Context, query?: string) => call<UnifiedSkill[]>('skill_registry_list', { ...context, query }),
  userSkill: {
    save: (skill: SkillInput) => call<UnifiedSkill>('user_skill_save', { skill }),
    rename: (id: string, displayName: string, name?: string) => call<UnifiedSkill>('user_skill_rename', { id, displayName, name }),
    remove: (id: string) => call('user_skill_delete', { id })
  },
  /** Exactly the text that would go out with a question. */
  previewContext: (context: SidecarViewContext) => call<SidecarContextPreview>('sidecar_context_preview', { context }),
  capabilities: (agent: string, bot: string) => call<{ limits: Limit[] }>('capabilities_show', { agent, bot }),
  ports: (workspace: string) => call<Ports>('ports_list', { workspace }),
  references: {
    list: (workspace: string) => call<Reference[]>('reference_list', { workspace }),
    add: (workspace: string, url: string) => call<Reference>('reference_add', { workspace, url }),
    remove: (id: number) => call<unknown>('reference_remove', { id }),
    /** Runs `gh`. Only for a button. */
    refresh: (id: number) => call<Reference[]>('reference_refresh', { id })
  },
  notifications: () => call<{ enabled: boolean; recent: Notice[] }>('notifications_get'),
  notify: (enabled: boolean) => call('notifications_set', { enabled }),
  eventHooks: {
    list: () => call<{ events: string[]; hooks: EventHook[]; runs: HookRun[] }>('event_hook_list'),
    add: (event: string, command: string[]) => call<EventHook>('event_hook_add', { event, command }),
    remove: (id: number) => call<unknown>('event_hook_remove', { id }),
    trust: (id: number, sha256: string) => call<EventHook>('event_hook_trust', { id, sha256 }),
    test: (id: number) => call<HookTest>('event_hook_test', { id })
  },
  importBot: (from: string, agent?: string, mode?: AccessMode) => call<RecordData>('bot_import', { from, agent, mode })
}
