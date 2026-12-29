import { create } from 'zustand'
import type { Message } from './ipc'

/** One question and what came of it. */
export type Turn = {
  /** Of the question's message. */
  id: number
  number: number
  summary: string
  text: string
  createdAt: number
  code: boolean
  tools: boolean
  failed: boolean
}

export function turnsOf(messages: Message[]): Turn[] {
  const turns: Turn[] = []
  for (const message of messages) {
    if (message.role === 'user') {
      const summary = message.content.trim().split('\n', 1)[0].trim().slice(0, 160)
      turns.push({ id: message.id, number: turns.length + 1, summary: summary || '(빈 질문)', text: message.content,
        createdAt: message.createdAt, code: false, tools: false, failed: false })
    }
    const turn = turns.at(-1)
    if (!turn) continue
    turn.code ||= message.content.includes('```')
    turn.tools ||= message.tools.length > 0 || !!message.toolCalls?.length
    turn.failed ||= message.status === 'failed' || !!message.error || !!message.toolCalls?.some((tool) => tool.status === 'failed')
  }
  return turns
}

/** The chat on screen, as the navigator beside it needs it. `box` is what scrolls. */
export const useOutline = create<{ threadId: number | null; messages: Message[]; box: HTMLElement | null }>(() =>
  ({ threadId: null, messages: [], box: null }))
