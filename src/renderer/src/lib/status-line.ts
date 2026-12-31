import { useEffect } from 'react'
import { errorText, log, on, report, type StatusLineRun, type StatusLineState } from './ipc'
import { parseAnsi } from './ansi'
import { local } from './local'
import { t } from './i18n'
import { findWorktree, useApp } from '@/store/app-store'

const SETTLE_MS = 300

type AppState = ReturnType<typeof useApp.getState>

/** What the status bar is about: the bot or the worktree on screen, else the one last on screen. */
export function activePlace({ settings, repos, activeBot, shownBot, chat }: AppState) {
  const onBots = settings.page === 'bots'
  const slug = onBots ? activeBot : settings.page !== 'workspaces' && chat?.kind === 'bot' ? chat.scope : null
  const bot = slug !== null && shownBot?.slug === slug ? shownBot : null
  const open = findWorktree(repos, slug === null ? settings.workspace : (bot?.workspace ?? null))
  const scope = slug ?? open?.tree.path
  const kind = slug === null ? 'worktree' : 'bot'
  return { slug, bot, open, chat: chat && chat.kind === kind && chat.scope === scope ? chat : null }
}

const placeKey = (state: AppState): string => {
  const { slug, open, chat } = activePlace(state)
  const tree = open?.tree
  return JSON.stringify([slug, chat?.threadId, tree?.path, tree?.branch, tree?.head, tree?.changes, tree?.ahead, tree?.behind])
}

/** Whether the output may take the place of the default bar. */
export const isUsable = (run: StatusLineRun | null): run is StatusLineRun =>
  run !== null && run.approved && !run.error && !run.timedOut && run.exitCode === 0 && parseAnsi(run.stdout).length > 0

export const setStatusLine = (statusLine: StatusLineState): void =>
  // A run belongs to the command it ran, so another command starts without one.
  useApp.setState((old) => ({
    statusLine,
    statusLineRun: statusLine.approved && old.statusLine?.sha256 === statusLine.sha256 ? old.statusLineRun : null
  }))

export const loadStatusLine = (): Promise<void> =>
  local.statusLine.get().then((state) => state && setStatusLine(state), (error) => report(t('Could not read the status line'), error))

let latest = 0
let pending = 0

/** Runs the approved command once. A newer call ends this run, whose result then counts for nothing. */
export async function runStatusLine(): Promise<void> {
  const id = ++latest
  const { slug, open, chat } = activePlace(useApp.getState())
  const sha256 = useApp.getState().statusLine?.sha256
  let run: StatusLineRun
  pending++
  try {
    run = await local.statusLine.run({ thread: chat?.threadId ?? null, bot: slug, workspace: slug === null ? (open?.tree.path ?? null) : null })
  } catch (error) {
    log('warn', 'status_line_failed', { reason: errorText(error) })
    run = {
      approved: true, stdout: '', stderr: '', exitCode: null, timedOut: false, truncated: false, superseded: false, durationMs: 0,
      error: errorText(error)
    }
  } finally {
    pending--
  }
  if (id === latest && !run.superseded && useApp.getState().statusLine?.sha256 === sha256) {
    useApp.setState({ statusLineRun: run })
  }
}

/** Keeps the custom status line current while the bar shows: after events, and on a timer if the user wants one. */
export function useStatusLine(): void {
  useEffect(() => void loadStatusLine(), [])
  const command = useApp((state) => (state.settings.statusBar && state.statusLine?.approved ? state.statusLine.sha256 : null))
  const seconds = useApp((state) => state.settings.statusLinePoll)
  const place = useApp(placeKey)
  useEffect(() => {
    if (command === null) {
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    let away = false
    const soon = (): void => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        // Nobody sees a hidden window; coming back runs it again.
        if (!document.hidden) {
          void runStatusLine()
        }
      }, SETTLE_MS)
    }
    const back = (): void => {
      away = false
      if (!document.hidden) {
        soon()
      }
    }
    const leave = (): void => {
      away = true
    }
    soon()
    const stops = [on('agent://usage', soon), on('agent://done', soon), on('agent://fallback', soon)]
    document.addEventListener('visibilitychange', back)
    window.addEventListener('focus', back)
    window.addEventListener('blur', leave)
    // A tick never ends a run that is still going, or a slow command would never finish.
    const poll = seconds > 0 ? setInterval(() => {
      if (!document.hidden && !away && pending === 0) {
        void runStatusLine()
      }
    }, seconds * 1000) : undefined
    return () => {
      clearTimeout(timer)
      clearInterval(poll)
      stops.forEach((stop) => stop())
      document.removeEventListener('visibilitychange', back)
      window.removeEventListener('focus', back)
      window.removeEventListener('blur', leave)
    }
  }, [command, seconds, place])
}

/** Reads what the latest turn of this chat measured, so the numbers are there again after a restart. */
export function usePerfMetrics(threadId: number | null, workspace: string | null) {
  useEffect(() => {
    if (threadId === null) return
    let active = true
    local.perfMetrics({ threadId, workspace }).then((snapshot) => {
      if (!active || !snapshot || snapshot.threadId !== threadId) return
      // A turn that reported meanwhile knows better.
      useApp.setState(({ perfMetrics }) => (perfMetrics[threadId] && perfMetrics[threadId].updatedAt >= snapshot.updatedAt
        ? {} : { perfMetrics: { ...perfMetrics, [threadId]: snapshot } }))
    }, (error) => log('warn', 'perf_metrics_not_read', { thread: threadId, reason: errorText(error) }))
    return () => {
      active = false
    }
  }, [threadId, workspace])
  return useApp((state) => (threadId === null ? null : state.perfMetrics[threadId]?.metrics))
}

/** Keeps what the agents report in the store, also for chats that are not on screen. */
export function useAgentReports(): void {
  useEffect(() => {
    const stops = [
      on('agent://usage', ({ threadId }) => {
        local.usage(threadId).then(
          (chat) => chat && useApp.setState(({ usage }) => ({ usage: { ...usage, [threadId]: chat.usage } })),
          (error) => log('warn', 'usage_not_read', { thread: threadId, reason: errorText(error) })
        )
      }),
      on('turn:perf-metrics', (snapshot) =>
        useApp.setState(({ perfMetrics }) => ({
          perfMetrics: { ...perfMetrics, [snapshot.threadId]: snapshot }
        }))
      ),
      on('agent://limits', ({ thread, details, fallback }) =>
        useApp.setState(({ limits }) => ({
          limits: { ...limits, [thread]: fallback ? [...(limits[thread] ?? []), ...details] : details }
        }))
      )
    ]
    return () => stops.forEach((stop) => stop())
  }, [])
}
