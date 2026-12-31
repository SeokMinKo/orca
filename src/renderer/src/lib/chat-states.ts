import { useEffect } from 'react'
import { create } from 'zustand'
import { useApp } from '@/store/app-store'
import { call, errorText, log, on } from './ipc'
import { keptMap } from './kept'

export type ChatState = {
  threadId: number
  kind: 'worktree' | 'bot'
  scope: string
  title: string
  messageId: number
  status: 'running' | 'approval' | 'done' | 'failed' | 'cancelled' | 'interrupted'
}
export type Signal = 'running' | 'approval' | 'failed' | 'done'

// By chat, the last reply the user saw. `first` is where counting began, so old chats are not all news.
const seen = keptMap<number>('chat-seen', 1000)
export const useChatStates = create<{ chats: ChatState[]; revision: number }>(() => ({ chats: [], revision: 0 }))

const isNew = ({ threadId, messageId }: ChatState): boolean => messageId > (seen.get(String(threadId)) ?? seen.get('first') ?? 0)

const ORDER: Signal[] = ['approval', 'running', 'failed', 'done']

/** What matters most of all chats in one place, or null when there is nothing to tell. */
export function signalOf(chats: ChatState[], scope: string, kind: ChatState['kind'] = 'worktree'): Signal | null {
  const signals = chats.filter((chat) => chat.scope === scope && chat.kind === kind).flatMap((chat): Signal[] => {
    if (chat.status === 'running' || chat.status === 'approval') return [chat.status]
    return (chat.status === 'done' || chat.status === 'failed') && isNew(chat) ? [chat.status] : []
  })
  return ORDER.find((signal) => signals.includes(signal)) ?? null
}

export function markSeen(threadId: number, messageId: number): void {
  if (messageId <= (seen.get(String(threadId)) ?? 0)) return
  seen.set(String(threadId), messageId)
  useChatStates.setState(({ revision }) => ({ revision: revision + 1 }))
}

let run = 0
export async function loadChatStates(): Promise<void> {
  const own = ++run
  try {
    const chats = (await call<ChatState[] | null>('chat_states')) ?? []
    if (own !== run) return
    if (seen.get('first') === undefined) seen.set('first', Math.max(0, ...chats.map((chat) => chat.messageId)))
    useChatStates.setState({ chats })
  } catch (error) {
    log('warn', 'chat_states_unread', { reason: errorText(error) })
  }
}

/** Keeps the states current and tells the core which chat is on screen, so that one sends no notification. */
export function useChatStateEvents(): void {
  useEffect(() => {
    void loadChatStates()
    const stops = [
      on('agent://done', () => void loadChatStates()),
      on('interrupted://changed', () => void loadChatStates()),
      useApp.subscribe((state, old) => {
        if (state.chatRevision !== old.chatRevision) void loadChatStates()
      })
    ]
    // Turns begun by the command line, a bot or the daemon report no start.
    const timer = setInterval(() => void loadChatStates(), 5000)
    return () => {
      stops.forEach((stop) => stop())
      clearInterval(timer)
    }
  }, [])
  useEffect(() => {
    let told: number | null | undefined
    const tell = (): void => {
      const { settings, chat } = useApp.getState()
      const onScreen = settings.page === 'bots' ? chat?.kind === 'bot'
        : settings.page === 'workspaces' && settings.tab === 'chat' && chat?.kind === 'worktree' && chat.scope === settings.workspace
      const threadId = onScreen && document.hasFocus() ? (chat?.threadId ?? null) : null
      if (threadId === told) return
      told = threadId
      call('chat_watch', { threadId }).catch((error) => log('warn', 'chat_watch_failed', { reason: errorText(error) }))
    }
    tell()
    const stop = useApp.subscribe(tell)
    window.addEventListener('focus', tell)
    window.addEventListener('blur', tell)
    return () => {
      stop()
      window.removeEventListener('focus', tell)
      window.removeEventListener('blur', tell)
    }
  }, [])
}
