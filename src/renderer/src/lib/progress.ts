import type { Message } from './ipc'

type Call = NonNullable<Message['toolCalls']>[number]
export type Work = { call: Call } | { thinking: string; at: number; ms?: number }

/** A reply as it happened: its texts, and between them the work done until the next text. */
export function inOrder({ content, progress = [], toolCalls = [] }: Pick<Message, 'content' | 'progress' | 'toolCalls'>): (string | Work[])[] {
  const parts: (string | Work[])[] = []
  const calls = new Map(toolCalls.map((call) => [call.id, call]))
  let at = 0
  for (const step of progress) {
    if ('text' in step) {
      const text = content.slice(at, at + step.text)
      at += step.text
      if (text.trim()) parts.push(text)
      continue
    }
    const call = 'tool' in step ? calls.get(step.tool) : undefined
    const work = 'tool' in step ? call && { call } : step
    if (!work) continue
    const last = parts.at(-1)
    if (Array.isArray(last)) last.push(work)
    else parts.push([work])
  }
  // Nothing of the answer may be lost, whatever the steps say.
  if (content.slice(at).trim()) parts.push(content.slice(at))
  return parts
}
