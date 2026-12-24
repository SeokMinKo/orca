import { call, type TerminalInfo, type Thread } from './ipc'

type Context = { workspace?: string; bot?: string }
type RecordData = Record<string, unknown>
export const local = {
  hooks: (repoId: number, approve?: string) => call<RecordData>('repo_hooks', { repoId, approve }),
  hookLog: (workspace: string) => call<RecordData>('hook_log', { workspace }),
  diff: (workspace: string, action: 'list' | 'create' | 'update' | 'resolve' | 'reopen' | 'delete' | 'prompt', input: RecordData = {}) =>
    call<unknown>('diff_comments', { workspace, action, input }),
  toTerminal: (threadId: number, cols: number, rows: number) => call<TerminalInfo>('chat_to_terminal', { threadId, cols, rows }),
  toChat: (id: number) => call<Thread>('terminal_to_chat', { id }),
  approve: (threadId: number, messageId: number, accept: boolean, message?: string) =>
    call<number>('chat_decide', { threadId, messageId, accept, message }),
  skills: (context: Context) => call<RecordData[]>('skill_catalog', context),
  asset: (context: Context, path: string, name: string) => call<string>('skill_asset', { ...context, path, name }),
  toggle: (context: Context, path: string, enabled: boolean) => call('skill_set_enabled', { ...context, path, enabled }),
  shared: (enabled: boolean) => call('shared_skills_toggle', { enabled }),
  projectMcp: (workspace: string, approve?: string) => call<RecordData>('project_mcp', { workspace, approve }),
  inspect: (name: string, workspace?: string) => call<RecordData>('inspect_mcp_server', { name, workspace }),
  orchestrate: (action: string, input: RecordData = {}) => call<unknown>('orchestration_action', { action, input }),
  answer: (id: number, answer: string) => call<unknown>('item_answer', { id, answer }),
  importBot: (from: string, agent: string) => call<RecordData>('bot_import', { from, agent })
}
