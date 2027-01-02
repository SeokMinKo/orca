import { create } from 'zustand'
import { keptMap } from './kept'
import type { SidecarViewContext, ThreadKind, TurnOptions } from './ipc'

type Draft = {
  text: string
  view?: SidecarViewContext
  withView: boolean
  revision: number
  retry?: { revision: number; steer: boolean; requestId: string }
  sending: boolean
  confirm: { message: string; options?: TurnOptions; requestId: string; revision: number; own: boolean } | null
}

const empty: Draft = { text: '', withView: true, revision: 0, sending: false, confirm: null }
const textByChat = keptMap<string>('chat-drafts')
export const useDrafts = create<Map<string, Draft>>(() => new Map())

export function chatDraftKey(kind: ThreadKind, scope: string, id?: number): string {
  return `${kind}:${scope}:${id ?? 'new'}`
}

function storedDraft(key: string): Draft {
  return { ...empty, text: textByChat.get(key) ?? '' }
}

export const useChatDraft = (key: string): Draft => useDrafts((drafts) => drafts.get(key)) ?? storedDraft(key)
export const readChatDraft = (key: string): Draft => useDrafts.getState().get(key) ?? storedDraft(key)

export function updateChatDraft(key: string, patch: Partial<Draft>): void {
  if (patch.text !== undefined) textByChat.set(key, patch.text || undefined)
  useDrafts.setState((drafts) => new Map(drafts).set(key, { ...(drafts.get(key) ?? storedDraft(key)), ...patch }), true)
}

export function editChatDraft(key: string, patch: Partial<Pick<Draft, 'text' | 'view' | 'withView'>>): void {
  updateChatDraft(key, { ...patch, revision: readChatDraft(key).revision + 1, retry: undefined })
}

export function clearChatDraft(key: string): void {
  textByChat.set(key, undefined)
  useDrafts.setState((drafts) => {
    const next = new Map(drafts)
    next.delete(key)
    return next
  }, true)
}

export function assignChatDraft(from: string, to: string): void {
  useDrafts.setState((drafts) => {
    const draft = drafts.get(from)
    if (!draft) return drafts
    textByChat.set(to, draft.text || undefined)
    textByChat.set(from, undefined)
    const next = new Map(drafts)
    next.delete(from)
    return next.set(to, draft)
  }, true)
}
