import { errorText, log } from './ipc'

const resets: (() => void)[] = []
/** Reads everything from storage again. */
export const rereadKept = (): void => resets.forEach((reset) => reset())

/** Small values by key that outlive the page showing them and a restart, such as a text not sent yet. */
export function keptMap<T>(name: string, limit = 200) {
  const storageKey = `orca-lite:${name}`
  let entries: Map<string, T> | undefined
  resets.push(() => { entries = undefined })
  const all = (): Map<string, T> => {
    if (entries) return entries
    entries = new Map()
    try {
      const raw: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
      if (Array.isArray(raw)) entries = new Map(raw as [string, T][])
    } catch (error) {
      log('warn', 'kept_unreadable', { name, reason: errorText(error) })
    }
    return entries
  }
  const save = (): void => {
    try {
      localStorage.setItem(storageKey, JSON.stringify([...all()]))
    } catch (error) {
      log('warn', 'kept_not_saved', { name, reason: errorText(error) })
    }
  }
  return {
    get: (key: string): T | undefined => all().get(key),
    set: (key: string, value: T | undefined): void => {
      const map = all()
      // Written last means used last, so the oldest go first.
      map.delete(key)
      if (value !== undefined) map.set(key, value)
      while (map.size > limit) map.delete(map.keys().next().value!)
      save()
    },
    all: (): [string, T][] => [...all()]
  }
}
