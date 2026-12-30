import { useCallback, useEffect, useRef, useState } from 'react'
import { errorText, log } from './ipc'

/** Loads on mount and on `key` changes. A slower, older answer never replaces a newer one. */
export function useLoad<T>(
  key: string,
  load: () => Promise<T>
): { data: T | null; error: string | null; reload: () => Promise<void> } {
  const [state, setState] = useState<{ key: string; data: T | null; error: string | null }>({
    key,
    data: null,
    error: null
  })
  const latest = useRef(load)
  latest.current = load
  const currentKey = useRef(key)
  currentKey.current = key
  const run = useRef(0)

  const reload = useCallback(async () => {
    const targetKey = currentKey.current
    const id = ++run.current
    try {
      const data = await latest.current()
      if (id === run.current && targetKey === currentKey.current) {
        setState({ key: targetKey, data, error: null })
      }
    } catch (error) {
      if (id === run.current && targetKey === currentKey.current) {
        log('warn', 'load_failed', { key: targetKey, reason: errorText(error) })
        setState((old) => ({ key: targetKey, data: old.key === targetKey ? old.data : null, error: errorText(error) }))
      }
    }
  }, [key])

  useEffect(() => {
    void reload()
    return () => {
      run.current++
    }
  }, [reload])

  const current = state.key === key
  return { data: current ? state.data : null, error: current ? state.error : null, reload }
}
