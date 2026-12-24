import { call, type AccessMode, type TerminalInfo, type Skill, type Thread } from './ipc'

export type HookLog = { phase: string; status: string; output: string; workspace: string }
export type HookPlan = { trusted: boolean; sha256: string; setup?: string; archive?: string; shared: string[]; copy: string[] }
export type Context = { workspace?: string; bot?: string }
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
  importBot: (from: string, agent?: string, mode?: AccessMode) => call<RecordData>('bot_import', { from, agent, mode })
}
