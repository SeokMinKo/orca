import { call, type ThreadKind } from './ipc'

export type ChatSearchSpeaker = 'all' | 'user' | 'assistant'

export type ChatSearchQuery = {
  query: string
  speaker?: ChatSearchSpeaker
  caseSensitive?: boolean
  chatKind?: ThreadKind
  scope?: string
  limit?: number
}

export type ChatSearchHit = {
  threadId: number
  chatTitle: string
  chatKind: ThreadKind
  chatScope: string
  messageId: number | null
  messageSeq: number | null
  turnIndex: number | null
  role: 'user' | 'assistant' | 'title'
  matchField: 'title' | 'message' | 'tool'
  /** Plain-text snippet only (never raw HTML). */
  snippet: string
  /** UTF-16 code-unit start offset into `snippet` (use `snippet.slice(matchStart, matchEnd)`). */
  matchStart: number
  /** UTF-16 code-unit end offset into `snippet`. */
  matchEnd: number
  createdAt: number
}

export type TurnPin = {
  threadId: number
  messageId: number
  createdAt: number
}

export type ToggleTurnPinResult = {
  threadId: number
  messageId: number
  pinned: boolean
  createdAt: number | null
}

export const chatSearch = {
  search: (query: ChatSearchQuery) => call<ChatSearchHit[]>('chat_search', { query }),
  listPins: (threadId: number) => call<TurnPin[]>('list_turn_pins', { threadId }),
  togglePin: (threadId: number, messageId: number) =>
    call<ToggleTurnPinResult>('toggle_turn_pin', { threadId, messageId })
}
