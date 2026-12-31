import { useEffect } from 'react'
import { create } from 'zustand'
import { turnBegan } from '@/store/app-store'
import { call, on, report, type Message, type TurnOptions } from './ipc'
import { keptMap } from './kept'
import { t } from './i18n'

/** `steer`: the user wants it now, so the running reply ends for it. `confirm`: its CLI asks before every run. */
export type Waiting = { id: string; text: string; options?: TurnOptions; steer?: boolean; confirm?: boolean }

const kept = keptMap<Waiting[]>('chat-queue')
export const useQueue = create<Record<number, Waiting[]>>(() =>
  Object.fromEntries(kept.all().map(([thread, list]) => [Number(thread), list])))

function change(thread: number, edit: (list: Waiting[]) => Waiting[]): void {
  const list = edit(useQueue.getState()[thread] ?? [])
  useQueue.setState({ [thread]: list })
  kept.set(String(thread), list.length > 0 ? list : undefined)
}

export const waitingFor = (thread: number): Waiting[] => useQueue.getState()[thread] ?? []
export const unqueue = (thread: number, id: string): void => change(thread, (list) => list.filter((one) => one.id !== id))
export const forgetQueue = (thread: number): void => change(thread, () => [])

export function enqueue(thread: number, message: Omit<Waiting, 'id'>): void {
  const one = { ...message, id: crypto.randomUUID() }
  change(thread, (list) => (one.steer ? [one, ...list] : [...list, one]))
  if (one.steer) void interrupt(thread)
}

/** Sends a waiting message now: a reply that runs is stopped, and its session goes on with this one. */
export function steer(thread: number, id: string, running: boolean): void {
  change(thread, (list) => {
    const one = list.find((other) => other.id === id)
    return one ? [{ ...one, steer: true }, ...list.filter((other) => other.id !== id)] : list
  })
  void (running ? interrupt(thread) : flush(thread, 'done'))
}

async function interrupt(thread: number): Promise<void> {
  try {
    await call('chat_cancel', { threadId: thread })
  } catch (error) {
    // It may have ended in between; then nothing will report an end any more.
    if (!(await flush(thread, 'done'))) report(t('Could not stop the reply'), error)
  }
}

const sending = new Set<number>()

/** After a reply ended: the next message, unless the user has to look first. */
export async function flush(thread: number, status: string): Promise<boolean> {
  const next = waitingFor(thread)[0]
  if (!next || next.confirm || sending.has(thread) || (status !== 'done' && !next.steer)) return false
  sending.add(thread)
  try {
    const messages = (await call<Message[]>('thread_messages', { id: thread })) ?? []
    const last = messages.at(-1)
    if (last?.status === 'running') return false
    // A plan waits for a yes or a no; another message would pass over it.
    if (!next.steer && last?.permissionMode === 'ask' && last.sessionId && !last.decided) return false
    if (!waitingFor(thread).some((one) => one.id === next.id)) return false
    await call('chat_send', { threadId: thread, message: next.text, ...(next.options && { options: next.options }) })
    unqueue(thread, next.id)
    turnBegan()
    return true
  } catch (error) {
    change(thread, (list) => list.map((one) => ({ ...one, steer: undefined })))
    report(t('Could not send the waiting message'), error)
    return false
  } finally {
    sending.delete(thread)
  }
}

/** Runs for the whole app, so a queue goes on while another page shows. */
export function useChatQueue(): void {
  useEffect(() => on('agent://done', ({ threadId, status }) => void flush(threadId, status)), [])
}
