import { create } from 'zustand'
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
const useDrafts = create<Map<string, Draft>>(() => new Map())

export function chatDraftKey(kind: ThreadKind, scope: string, id?: number): string {
  return JSON.stringify([kind, scope, id ?? null])
}

export const useChatDraft = (key: string): Draft => useDrafts((drafts) => drafts.get(key) ?? empty)
export const readChatDraft = (key: string): Draft => useDrafts.getState().get(key) ?? empty

export function updateChatDraft(key: string, patch: Partial<Draft>): void {
  useDrafts.setState((drafts) => new Map(drafts).set(key, { ...(drafts.get(key) ?? empty), ...patch }), true)
}

export function editChatDraft(key: string, patch: Partial<Pick<Draft, 'text' | 'view' | 'withView'>>): void {
  updateChatDraft(key, { ...patch, revision: readChatDraft(key).revision + 1, retry: undefined })
}

export function clearChatDraft(key: string): void {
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
    const next = new Map(drafts)
    next.delete(from)
    return next.set(to, draft)
  }, true)
}
