import { useEffect } from 'react'
import { useApp } from '@/store/app-store'
import type { ActionRunResult } from './browser'
import { log, on } from './ipc'

export type ActionResult = { at: number; result: ActionRunResult }
export const NO_RESULTS: ActionResult[] = []

/** Brings the end of a browser action that had stopped back to the chat that started it, also when that chat is not on screen. */
export function useActionResults(): void {
  useEffect(() => {
    // Whether a run has stopped on the way. One that did not is part of the turn that asked for it.
    const stopped = new Map<string, boolean>()
    const stops = [
      on('browser:playback-state', ({ runId, status }) => {
        if (!runId) return
        if (status === 'takeover_required' || status === 'failed') stopped.set(runId, true)
        else if (status === 'running' && !stopped.has(runId)) stopped.set(runId, false)
      }),
      on('browser:action-run-completed', (result) => {
        const { runId, status, resumable, chatContext } = result
        const thread = Number(chatContext?.sessionId)
        if (!thread || stopped.get(runId) === false || (status === 'failed' && resumable)) return
        useApp.setState(({ actionResults }) => {
          const known = actionResults[thread] ?? NO_RESULTS
          if (known.some((one) => one.result.runId === runId)) return {}
          log('info', 'browser_result_to_chat', { thread, run: runId, status })
          return { actionResults: { ...actionResults, [thread]: [...known, { at: Date.now(), result }] } }
        })
      })
    ]
    return () => stops.forEach((stop) => stop())
  }, [])
}
