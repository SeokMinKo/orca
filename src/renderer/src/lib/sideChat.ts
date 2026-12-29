import { call, on, type AccessMode, type Limit, type Thread, type Usage } from './ipc'

export type SideChatQuote = {
  messageId?: number | null
  role?: 'user' | 'assistant' | null
  sourceUrl?: string | null
  text: string
}

export type SideChatSendInput = {
  mainThreadId: number
  message: string
  agentId?: string | null
  mode?: AccessMode | null
  model?: string | null
  effort?: string | null
  skills?: string[]
  quotes?: SideChatQuote[]
  includeMainSnapshot?: boolean
}

export type SideChatMessage = {
  id: number
  mainThreadId: number
  role: 'user' | 'assistant'
  content: string
  quotes: SideChatQuote[]
  includeMainSnapshot: boolean
  agentId: string | null
  model: string | null
  effort: string | null
  tools: string[]
  toolCalls: { id: string; name: string; target: string; output?: string; durationMs?: number; status: string }[]
  sessionId: string | null
  permissionMode: AccessMode | null
  decided: boolean
  status: 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted'
  error: string | null
  durationMs: number | null
  usage: Usage | null
  createdAt: number
}

export type SideChatState = {
  mainThreadId: number
  exists: boolean
  agentId: string
  mode: AccessMode
  model: string | null
  effort: string | null
  sessionRef: string | null
  running: boolean
  runningMessageId: number | null
  pendingApprovalMessageId: number | null
  updatedAt: number | null
  messages: SideChatMessage[]
}

export type SideChatChunkEvent = { mainThreadId: number; messageId: number; text?: string; tool?: string }
export type SideChatStateEvent = {
  mainThreadId: number
  messageId?: number | null
  state: 'idle' | 'running' | 'confirm' | 'done' | 'failed' | 'cancelled' | 'interrupted'
  error?: string | null
  toolIssues?: { kind: string; id: string; name: string }[]
}
export type SideChatDoneEvent = {
  mainThreadId: number
  messageId: number
  status: string
  error: string | null
  toolIssues?: { kind: string; id: string; name: string }[]
}
export type SideChatUsageEvent = { mainThreadId: number; messageId: number; usage: Usage }
export type SideChatLimitsEvent = { mainThreadId: number; limits: string[]; details: Limit[] }

export const sideChat = {
  get: (mainThreadId: number) => call<SideChatState>('side_chat_get', { mainThreadId }),
  send: (input: SideChatSendInput) => call<number>('side_chat_send', { input }),
  cancel: (mainThreadId: number) => call('side_chat_cancel', { mainThreadId }),
  decide: (mainThreadId: number, messageId: number, accept: boolean, input?: SideChatSendInput) =>
    call<number>('side_chat_decide', { mainThreadId, messageId, accept, ...(input && { input }) }),
  reset: (mainThreadId: number) => call('side_chat_reset', { mainThreadId }),
  promote: (mainThreadId: number, messageId?: number) =>
    call<Thread>('side_chat_promote', { mainThreadId, ...(messageId !== undefined && { messageId }) }),
  onChunk: (handler: (event: SideChatChunkEvent) => void) => on('side-chat:chunk', handler),
  onState: (handler: (event: SideChatStateEvent) => void) => on('side-chat:state', handler),
  onDone: (handler: (event: SideChatDoneEvent) => void) => on('side-chat:done', handler),
  onUsage: (handler: (event: SideChatUsageEvent) => void) => on('side-chat:usage', handler),
  onLimits: (handler: (event: SideChatLimitsEvent) => void) => on('side-chat:limits', handler)
}

export type SideChatDraft = {
  draft: string
  quotes: SideChatQuote[]
  includeMainSnapshot: boolean
  snapshotTouched: boolean
  agentId?: string
  mode?: AccessMode
  model?: string | null
  effort?: string | null
}

/** By main chat, and here so that deleting a chat can forget its draft without loading the panel. */
const drafts = new Map<number, SideChatDraft>()
export const emptySideChatDraft = (): SideChatDraft => ({ draft: '', quotes: [], includeMainSnapshot: true, snapshotTouched: false })
export const readSideChatDraft = (mainThreadId: number): SideChatDraft => drafts.get(mainThreadId) ?? emptySideChatDraft()
export const writeSideChatDraft = (mainThreadId: number, next: SideChatDraft): void => void drafts.set(mainThreadId, next)
export const clearSideChatDraft = (mainThreadId: number): void => void drafts.delete(mainThreadId)
export const clearSideChatDrafts = (): void => drafts.clear()
