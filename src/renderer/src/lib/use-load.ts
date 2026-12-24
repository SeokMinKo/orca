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
  const run = useRef(0)

  const reload = useCallback(async () => {
    const id = ++run.current
    try {
      const data = await latest.current()
      if (id === run.current) {
        setState({ key, data, error: null })
      }
    } catch (error) {
      if (id === run.current) {
        log('warn', 'load_failed', { key, reason: errorText(error) })
        setState((old) => ({ key, data: old.key === key ? old.data : null, error: errorText(error) }))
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
