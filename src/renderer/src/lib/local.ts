import {
  call,
  type AccessMode,
  type BotMcp,
  type BotSkills,
  type Skill,
  type StatusLineConfig,
  type StatusLineRun,
  type StatusLineState,
  type TerminalInfo,
  type Thread,
  type ThreadKind,
  type ThreadUsage
} from './ipc'

export type HookLog = { phase: string; status: string; output: string; workspace: string }
export type HookPlan = { trusted: boolean; sha256: string; setup?: string; archive?: string; shared: string[]; copy: string[] }
export type Context = { workspace?: string; bot?: undefined } | { bot: string; workspace?: undefined }
/** A bot's skills belong to its own workspace (`botWorkspace:<slug>`), which the core looks up, never to the open worktree. */
export const skillContext = (kind: ThreadKind, scope: string): Context => (kind === 'bot' ? { bot: scope } : { workspace: scope })
type RecordData = Record<string, unknown>
type ProjectMcp = { sha256: string; names: string[]; trusted: boolean; allowed?: string[] }
export const local = {
  hooks: (repoId: number, approve?: string) => call<HookPlan>('repo_hooks', { repoId, approve }),
  hookLog: (workspace: string) => call<HookLog | null>('hook_log', { workspace }),
  diff: (workspace: string, action: 'list' | 'create' | 'update' | 'resolve' | 'reopen' | 'delete' | 'prompt', input: RecordData = {}) =>
    call<unknown>('diff_comments', { workspace, action, input }),
  toTerminal: (threadId: number, cols: number, rows: number, decisionId?: number) => call<TerminalInfo>('chat_to_terminal', { threadId, cols, rows, decisionId }),
  toChat: (id: number) => call<Thread>('terminal_to_chat', { id }),
  approve: (threadId: number, messageId: number, accept: boolean, message?: string) =>
    call<number>('chat_decide', { threadId, messageId, accept, message }),
  skills: (context: Context) => call<Skill[]>('skill_catalog', context),
  asset: (context: Context, path: string, name: string) => call<string>('skill_asset', { ...context, path, name }),
  toggle: (context: Context, path: string, enabled: boolean) => call('skill_set_enabled', { ...context, path, enabled }),
  shared: (enabled: boolean) => call('shared_skills_toggle', { enabled }),
  projectMcp: (workspace: string, approve?: string) => call<ProjectMcp | null>('project_mcp', { workspace, approve }),
  mcpProjectAllow: (workspace: string, name: string, allow: boolean) =>
    call<ProjectMcp>('mcp_project_allow', { workspace, name, allow }),
  workspaceVerifyBash: (enabled?: boolean) => call<boolean>('workspace_verify_bash', { enabled }),
  inspect: (name: string, workspace?: string) => call<{ status: string; tools: { name: string; description?: string }[] }>('inspect_mcp_server', { name, workspace }),
  orchestrate: (action: string, input: RecordData = {}) => call<unknown>('orchestration_action', { action, input }),
  answer: (id: number, answer: string) => call<unknown>('item_answer', { id, answer }),
  usage: (threadId: number) => call<{ threadId: number; usage: ThreadUsage | null } | null>('chat_usage', { threadId }),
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
  importBot: (from: string, agent?: string, mode?: AccessMode) => call<RecordData>('bot_import', { from, agent, mode })
}
