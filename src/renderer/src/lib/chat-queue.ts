import { create } from 'zustand'
import type { TurnOptions } from './ipc'
import { keptMap } from './kept'

type SavedWaiting = { id: string; text: string; options?: TurnOptions }

const savedWaiting = keptMap<SavedWaiting[]>('chat-queue')
const empty: SavedWaiting[] = []
const useSavedWaiting = create<Record<string, SavedWaiting[]>>(() => Object.fromEntries(savedWaiting.all()))

// These rows predate the backend dispatcher and may already have reached the agent.
export function usePreviousWaiting(thread: number | undefined): SavedWaiting[] {
  return useSavedWaiting((state) => thread === undefined ? empty : state[String(thread)] ?? empty)
}

export function dismissPreviousWaiting(thread: number, id: string): void {
  const key = String(thread)
  const list = (useSavedWaiting.getState()[key] ?? []).filter((entry) => entry.id !== id)
  savedWaiting.set(key, list.length === 0 ? undefined : list)
  useSavedWaiting.setState({ [key]: list })
}

export function clearPreviousWaiting(thread: number): void {
  const key = String(thread)
  savedWaiting.set(key, undefined)
  useSavedWaiting.setState({ [key]: empty })
}
