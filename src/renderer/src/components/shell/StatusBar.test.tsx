import { act } from 'react'
import { emit } from '@tauri-apps/api/event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { StatusLineRun, ThreadUsage, Usage } from '@/lib/ipc'
import { useAgentReports, useStatusLine } from '@/lib/status-line'
import { updateSettings, useApp } from '@/store/app-store'
import { mount, workspace } from '@/test-fixture'
import { Frame } from './Frame'

const usage = (last: Partial<Usage>, sum: Partial<ThreadUsage> = {}): ThreadUsage => ({
  inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null, replies: 1, repliesWithCost: 0, ...sum,
  last: { agentId: 'claude', model: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null,
    contextTokens: null, contextWindow: null, contextPercent: null, costUsd: null, ...last }
})
const chat = { kind: 'worktree' as const, scope: workspace, threadId: 7, agentId: 'claude', mode: 'read' as const, fallback: null }
const ran: StatusLineRun = {
  approved: true, stdout: '\x1b[32mmine\x1b[0m', stderr: '', exitCode: 0, timedOut: false, truncated: false, superseded: false, durationMs: 5, error: null
}
const approved = { config: { command: './line', shell: 'system', args: [], timeoutMs: 3000 }, sha256: 'hash', approved: true }

let runs: unknown[]
let line: unknown
let answer: () => unknown

function Page() {
  useAgentReports()
  useStatusLine()
  return <Frame sidebar={null}>page</Frame>
}
const show = () => mount(<Page />, (command, args) => {
  if (command === 'statusline_get') return line
  if (command === 'statusline_run') {
    runs.push(args)
    return answer()
  }
  if (command === 'chat_usage') return { threadId: 7, usage: usage({ contextPercent: 61 }) }
})
const bar = (): string => document.querySelector('footer[aria-label="Status bar"]')?.textContent ?? ''
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

beforeEach(() => {
  runs = []
  line = null
  answer = () => ran
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
})
afterEach(() => vi.useRealTimers())

it('shows by default what is known, and nothing that is not', async () => {
  await show()
  expect(bar()).toBe('Claude CodeShop / review')
  expect(document.querySelector('[data-shell-card]')!.hasAttribute('data-shell-card-no-status-bar')).toBe(false)
  await act(async () => useApp.setState({
    chat, usage: { 7: usage({ model: 'opus', contextTokens: 50_000, contextWindow: 200_000, contextPercent: 25 }, { costUsd: 0.5, replies: 2, repliesWithCost: 1 }) }
  }))
  expect(bar()).toBe('Claude Code · opusContext 25% · 50k / 200k$0.50+Pre —Dec —Cache —Shop / review')
  // Codex tells tokens but neither its window nor a cost.
  await act(async () => useApp.setState({ usage: { 7: usage({}, { inputTokens: 900, outputTokens: 40 }) } }))
  expect(bar()).toBe('Claude Code900 in · 40 outPre —Dec —Cache —Shop / review')
  await act(async () => useApp.setState({ chat: { ...chat, fallback: { from: 'claude', to: { agentId: 'codex', model: 'gpt' }, category: 'rate_limit' } } }))
  expect(bar()).toContain('Fallback: claude → codex (gpt)')
  await act(() => emit('agent://usage', { threadId: 7, messageId: 1, usage: {} }))
  expect(bar()).toContain('Context 61%')
  expect(runs).toEqual([])
})

it('names the bot on screen and leaves when it is turned off', async () => {
  await show()
  const bot = { slug: 'rev', name: 'Reviewer', description: '', agentId: 'claude', model: 'opus', mode: 'read' as const, soul: '', memory: '', workspace }
  await act(async () => useApp.setState(({ settings }) => ({ settings: { ...settings, page: 'bots', workspace: null }, activeBot: 'rev', shownBot: bot })))
  expect(bar()).toBe('Claude Code · opusReviewerShop / review')
  await act(async () => updateSettings({ statusBar: false }))
  expect(document.querySelector('footer')).toBeNull()
  expect(document.querySelector('[data-shell-card]')!.hasAttribute('data-shell-card-no-status-bar')).toBe(true)
})

it('shows an approved status line, runs it again after events, and ignores a superseded run', async () => {
  line = approved
  await show()
  expect(bar()).toContain('Claude Code')
  await pass(400)
  expect(runs).toEqual([{ thread: null, bot: null, workspace }])
  expect(bar()).toBe('mine')
  answer = () => ({ ...ran, stdout: 'stale', superseded: true })
  await act(async () => useApp.setState({ chat }))
  await pass(400)
  expect(runs.at(-1)).toMatchObject({ thread: 7 })
  expect(bar()).toBe('mine')
  answer = () => ({ ...ran, stdout: 'newer' })
  // What comes in quick succession is one change.
  await act(() => emit('agent://usage', { threadId: 7, messageId: 1, usage: {} }))
  await pass(200)
  await act(() => emit('agent://done', { threadId: 7, messageId: 1, status: 'done', error: null }))
  await pass(200)
  expect(runs).toHaveLength(2)
  await pass(200)
  expect(runs).toHaveLength(3)
  expect(bar()).toBe('newer')
})

it('drops the answer of a run that a newer one overtook', async () => {
  line = approved
  const waiting: ((run: StatusLineRun) => void)[] = []
  answer = () => new Promise((resolve) => waiting.push(resolve))
  await show()
  await pass(400)
  await act(async () => useApp.setState({ chat }))
  await pass(400)
  await act(async () => waiting[1]({ ...ran, stdout: 'second' }))
  await act(async () => waiting[0]({ ...ran, stdout: 'first' }))
  expect(bar()).toBe('second')
})

it.each([
  ['a failure', { exitCode: 3, stderr: 'secret trace' }],
  ['a timeout', { timedOut: true }],
  ['a refusal', { approved: false }],
  ['no output', { stdout: '\x1b[0m\n' }],
  ['an error', { error: 'did not start' }]
])('falls back to the default after %s, without its diagnostics', async (_what, change) => {
  line = approved
  answer = () => ({ ...ran, ...change })
  await show()
  await pass(400)
  expect(bar()).toBe('Claude CodeShop / reviewStatus line failed')
})

it('never runs a command that is not approved', async () => {
  line = { ...approved, approved: false }
  await show()
  await act(async () => updateSettings({ statusLinePoll: 5 }))
  await pass(20_000)
  expect(runs).toEqual([])
  // Not even what it printed while it was approved.
  await act(async () => useApp.setState({ statusLineRun: ran }))
  expect(bar()).toBe('Claude CodeShop / reviewStatus line not approved')
})

it('polls no faster than the limit, and rests while the window is hidden or in the background', async () => {
  line = approved
  await show()
  await pass(30_000)
  expect(runs).toHaveLength(1)
  await act(async () => updateSettings({ statusLinePoll: 1 }))
  await pass(400)
  expect(runs).toHaveLength(2)
  await pass(10_000)
  expect(runs).toHaveLength(4)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  await act(async () => void document.dispatchEvent(new Event('visibilitychange')))
  await act(() => emit('agent://done', { threadId: 7, messageId: 1, status: 'done', error: null }))
  await pass(60_000)
  expect(runs).toHaveLength(4)
  hidden.mockReturnValue(false)
  await act(async () => void document.dispatchEvent(new Event('visibilitychange')))
  await pass(400)
  expect(runs).toHaveLength(5)
  await act(async () => void window.dispatchEvent(new Event('blur')))
  await pass(60_000)
  expect(runs).toHaveLength(5)
  await act(async () => void window.dispatchEvent(new Event('focus')))
  await pass(400)
  expect(runs).toHaveLength(6)
})

it('lets a slow command finish instead of starting it over at every tick', async () => {
  line = approved
  let finish: (run: StatusLineRun) => void = () => undefined
  answer = () => new Promise((resolve) => (finish = resolve))
  await show()
  await act(async () => updateSettings({ statusLinePoll: 5 }))
  await pass(9_000)
  expect(runs).toHaveLength(1)
  await act(async () => finish(ran))
  expect(bar()).toBe('mine')
})

it('marks full access next to any status line, and only there', async () => {
  line = approved
  await show()
  await pass(400)
  await act(async () => useApp.setState({ chat: { ...chat, mode: 'full' } }))
  await pass(400)
  expect(bar()).toBe('mineFull access')
  for (const mode of ['read', 'ask', 'edit'] as const) {
    await act(async () => useApp.setState({ chat: { ...chat, mode } }))
    expect(bar()).not.toContain('Full access')
  }
})

const metrics = {
  inputTokens: 3117, outputTokens: 147, cacheReadTokens: 14_200, cacheCreationTokens: 0, totalPromptTokens: 17_317, cacheHitPct: 82, ttftMs: 692, prefillMs: null,
  prefillTps: 1800, prefillTpsSource: 'ttft_estimate' as const, decodeMs: 2150, decodeTps: 68.4, totalDurationMs: 2842, streaming: false
}
const snapshot = { threadId: 7, messageId: 1, agentId: 'claude', model: null, status: 'done', updatedAt: 100, metrics }
const speed = () => document.querySelector<HTMLElement>('[data-testid="perf-metrics"]')

it('has the speed of the last turn again after a restart, and what a turn reports now over it', async () => {
  let give = (_: unknown): void => undefined
  const asked: unknown[] = []
  await mount(<Page />, (command, args) => {
    if (command !== 'get_session_perf_metrics') return undefined
    asked.push(args)
    return new Promise((resolve) => { give = resolve })
  })
  expect(speed()).toBeNull()
  await act(async () => useApp.setState({ chat }))
  expect(asked).toEqual([{ threadId: 7, workspace }])
  expect(speed()!.textContent).toBe('Pre —Dec —Cache —')
  await act(async () => give(snapshot))
  expect(speed()!.textContent).toBe('Pre ~1.8k t/sDec 68.4 t/sCache 14.2k (82%)')
  expect(speed()!.title).toContain('TTFT 기준 실효 추정치·네트워크 지연 포함')
  expect(speed()!.className).toMatch(/\bmin-w-0\b.*\btruncate tabular-nums\b/)
  // Another chat has numbers of its own, and an old answer never replaces a newer report.
  await act(async () => useApp.setState({ chat: { ...chat, threadId: 8 } }))
  expect(speed()!.textContent).toBe('Pre —Dec —Cache —')
  await act(() => emit('turn:perf-metrics', { ...snapshot, threadId: 8, updatedAt: 200, metrics: { ...metrics, prefillTps: 950, prefillTpsSource: 'exact' } }))
  await act(async () => give({ ...snapshot, threadId: 8 }))
  expect(speed()!.textContent).toContain('Pre 950.0 t/s')
  // What JSON or a failed turn leaves behind never becomes a number.
  await act(() => emit('turn:perf-metrics', { ...snapshot, threadId: 8, updatedAt: 300, status: 'failed', metrics: { ...metrics, prefillTps: NaN, decodeTps: Infinity, cacheHitPct: null } }))
  expect(speed()!.textContent).toBe('Pre —Dec —Cache —')
})

it('leaves out each number that is turned off', async () => {
  await show()
  await act(async () => useApp.setState({ chat, perfMetrics: { 7: snapshot } }))
  await act(async () => updateSettings({ showPrefillTps: false }))
  expect(speed()!.textContent).toBe('Dec 68.4 t/sCache 14.2k (82%)')
  await act(async () => updateSettings({ showDecodeTps: false }))
  expect(speed()!.textContent).toBe('Cache 14.2k (82%)')
  await act(async () => updateSettings({ showCacheHit: false }))
  expect(speed()).toBeNull()
})
