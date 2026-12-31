import { act } from 'react'
import { emit } from '@tauri-apps/api/event'
import { expect, it, vi } from 'vitest'
import { shows, until } from '@/test-setup'
import { App } from '@/App'
import type { Interruption } from '@/lib/ipc'
import { goTo, useApp } from '@/store/app-store'
import { button, mount, press, workspace } from '@/test-fixture'

const cut = (id: number, more: Partial<Interruption> = {}): Interruption => ({
  id, threadId: 7, kind: 'worktree', scope: workspace, title: 'Login', agentId: 'claude', reason: 'crash',
  request: 'Fix <b>the</b> login', partial: 'half', steps: 2, native: true, createdAt: 0, ...more
})
const chat = (id: number, kind: string, scope: string) => ({
  id, kind, scope, title: 'Login', agentId: 'claude', mode: 'edit', sessionRef: 's', updatedAt: 0
})
const reply = { id: 11, threadId: 7, role: 'assistant', content: 'half', tools: [], status: 'interrupted', error: null, durationMs: null, createdAt: 0 }

/** The app on a core that holds `open`; `hold` keeps its decisions waiting. */
async function app(open: Interruption[], answer: (command: string) => unknown = () => undefined) {
  const calls: [string, unknown][] = []
  let release = (): void => undefined
  const held: { wait: Promise<void> | null } = { wait: null }
  await mount(<App />, async (command, args) => {
    if (command.startsWith('interrupted_')) calls.push([command, args])
    if (command === 'interrupted_list') return [...open]
    if (command === 'interrupted_resume' || command === 'interrupted_dismiss') {
      await held.wait
      const special = answer(command)
      if (special !== undefined) return special
      const at = open.findIndex((work) => work.id === (args as { id: number }).id)
      if (at >= 0) open.splice(at, 1)
      return command === 'interrupted_resume' ? { started: at >= 0, state: 'resumed' } : { dismissed: at >= 0, state: 'dismissed' }
    }
    if (command === 'bot_sidebar_threads') return [8, 9].map((id) => ({
      ...chat(id, 'bot', 'rev'), createdAt: 0, lastReplyAt: null, running: false
    }))
    if (command === 'threads_list') {
      const { kind, scope } = args as { kind: string; scope: string }
      return [chat(6, kind, scope), chat(7, kind, scope)]
    }
    if (command === 'thread_messages') return [{ ...reply, threadId: (args as { id: number }).id }]
    if (command === 'bots_list') return [{ slug: 'rev', name: 'Reviewer', description: '', agentId: 'claude', mode: 'read', soul: '', memory: '' }]
    if (['pty_list', 'items_list', 'skill_catalog', 'repos_list'].includes(command)) return []
    return command.startsWith('plugin:') ? 1 : null
  })
  await act(async () => useApp.setState({ repos: useApp.getState().repos }))
  return {
    calls,
    asked: (command: string) => calls.filter(([name]) => name === command).map(([, args]) => args),
    hold: () => { held.wait = new Promise((resolve) => { release = resolve }) },
    release: () => act(async () => { held.wait = null; release() })
  }
}
const banner = () => document.querySelector<HTMLElement>('section[aria-label="중단된 작업"]')
const bar = () => document.querySelector<HTMLElement>('section[aria-label="중단된 작업 재개"]')

it('shows what was cut off on every page and starts nothing by itself', { timeout: 15000 }, async () => {
  const { calls } = await app([cut(11), cut(12, { kind: 'bot', scope: 'rev', threadId: 9 })])
  expect(banner()!.textContent).toContain('이전 실행에서 중단된 작업 2건')
  expect(banner()!.textContent).toContain('Fix <b>the</b> login')
  expect(banner()!.querySelector('b')).toBeNull()
  for (const page of ['bots', 'skills', 'settings', 'workspaces'] as const) {
    await act(async () => goTo({ page }))
    await until(page + ' banner', () => !document.body.textContent?.includes('Loading page…') && banner())
  }
  await act(async () => { await emit('interrupted://changed', null); window.dispatchEvent(new Event('focus')) })
  expect(new Set(calls.map(([command]) => command))).toEqual(new Set(['interrupted_list']))
})

it('goes to the chat, says there what is known, and resumes it once', async () => {
  const work = await app([cut(11)])
  expect(bar()).toBeNull()
  await press('대화로 이동', banner()!)
  expect(useApp.getState().settings).toMatchObject({ page: 'workspaces', tab: 'chat', workspace })
  const interrupted = await until('interrupted worktree chat', bar)
  expect(interrupted.textContent).toMatch(/Fix <b>the<\/b> login.*비정상 종료.*부분 진행 있음 \(2단계\)/)

  work.hold()
  const [inline, top] = [button('작업 재개(Resume)', bar()!), button('재개(Resume)', banner()!)]
  // Before React had a chance to disable anything.
  await act(async () => { inline.click(); inline.click(); top.click() })
  expect([inline.disabled, top.disabled, button('닫기/무시(Dismiss)', bar()!).disabled, button('무시(Dismiss)', banner()!).disabled])
    .toEqual([true, true, true, true])
  await act(async () => { inline.click(); top.click() })
  await work.release()
  expect(work.asked('interrupted_resume')).toEqual([{ id: 11 }])
  expect([banner(), bar()]).toEqual([null, null])
})

it('opens the chat of a bot and dismisses its work for good', async () => {
  const open = [cut(12, { kind: 'bot', scope: 'rev', threadId: 9, reason: 'shutdown', partial: '', steps: 0 }), cut(11)]
  const work = await app(open)
  await press('대화로 이동', banner()!)
  expect(useApp.getState().settings.page).toBe('bots')
  const interrupted = await until('interrupted bot chat', bar)
  expect(interrupted.textContent).toMatch(/종료되어 중단됨 · 부분 진행 없음/)
  await press('닫기/무시(Dismiss)', interrupted)
  expect(work.asked('interrupted_dismiss')).toEqual([{ id: 12 }])
  expect(work.asked('interrupted_resume')).toEqual([])
  expect(bar()).toBeNull()
  expect(banner()!.textContent).toContain('중단된 작업 1건')
  await press('무시(Dismiss)', banner()!)
  expect(banner()).toBeNull()
})

it('follows a decision made in another window', async () => {
  const open = [cut(11)]
  const work = await app(open, (command) => (command === 'interrupted_resume' ? { started: false, state: 'resumed' } : undefined))
  await press('재개(Resume)', banner()!)
  await shows('이미 처리된 작업입니다')
  open.length = 0
  await act(() => emit('interrupted://changed', null))
  expect(banner()).toBeNull()
  expect(work.asked('interrupted_resume')).toHaveLength(1)
})

it('keeps the work when it could not be resumed', async () => {
  await app([cut(11)], (command) => (command === 'interrupted_resume' ? Promise.reject(new Error('claude was not found')) : undefined))
  await press('재개(Resume)', banner()!)
  await shows('claude was not found')
  await vi.waitFor(() => expect(button('재개(Resume)', banner()!).disabled).toBe(false))
  expect(document.body.textContent, 'a toast of the test before').not.toContain('이미 처리된 작업입니다')
})
