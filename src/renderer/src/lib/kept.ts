import { errorText, log } from './ipc'

export type KeptMap<T> = {
  get: (key: string) => T | undefined
  set: (key: string, value: T | undefined) => void
  all: () => [string, T][]
}

type Slot = { entries: Map<string, unknown> | undefined; limit: number }

const slots = new Map<string, Slot>()
const registry = new Map<string, KeptMap<unknown>>()

/** Reads everything from storage again. */
export const rereadKept = (): void => {
  for (const slot of slots.values()) slot.entries = undefined
}

/** Small values by key that outlive the page showing them and a restart, such as a text not sent yet. */
export function keptMap<T>(name: string, limit = 200): KeptMap<T> {
  const existing = registry.get(name)
  if (existing) {
    const slot = slots.get(name)!
    slot.limit = Math.max(slot.limit, limit)
    return existing as KeptMap<T>
  }
  const storageKey = `orca-lite:${name}`
  const slot: Slot = { entries: undefined, limit }
  slots.set(name, slot)
  const all = (): Map<string, T> => {
    if (slot.entries) return slot.entries as Map<string, T>
    const loaded = new Map<string, T>()
    try {
      const raw: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
      if (Array.isArray(raw)) {
        for (const [key, value] of raw as [string, T][]) loaded.set(key, value)
      }
    } catch (error) {
      log('warn', 'kept_unreadable', { name, reason: errorText(error) })
    }
    slot.entries = loaded as Map<string, unknown>
    return loaded
  }
  const save = (): void => {
    try {
      localStorage.setItem(storageKey, JSON.stringify([...all()]))
    } catch (error) {
      log('warn', 'kept_not_saved', { name, reason: errorText(error) })
    }
  }
  const instance: KeptMap<T> = {
    get: (key: string): T | undefined => all().get(key),
    set: (key: string, value: T | undefined): void => {
      const map = all()
      // Written last means used last, so the oldest go first.
      map.delete(key)
      if (value !== undefined) map.set(key, value)
      while (map.size > slot.limit) map.delete(map.keys().next().value!)
      save()
    },
    all: (): [string, T][] => [...all()]
  }
  registry.set(name, instance as KeptMap<unknown>)
  return instance
}
