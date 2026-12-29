import { act } from 'react'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, toggleRail, useApp } from '@/store/app-store'
import { button, chatOf, fill, message, mount, press, workspace } from '@/test-fixture'
import { shows, until } from '@/test-setup'
import { SidecarDock } from '../sidecar/SidecarDock'
import { ChatPane } from './ChatPane'

const chat = [
  message(1, 'user', 'Fix the parser\nwith details'), message(2, 'assistant', 'See\n\n```js\n1\n```'),
  message(3, 'user', 'Run the tests'), message(4, 'assistant', 'Ran', { tools: ['Bash'], status: 'failed', error: 'exit 1' }),
  message(5, 'user', 'Thanks'), message(6, 'assistant', 'Sure')
]
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-turn]')]
const active = () => document.querySelector('[data-turn]:has([aria-current=true])')?.getAttribute('data-turn')
const open = (turn: number) => act(async () => rows().find((row) => row.dataset.turn === String(turn))!.querySelector('button')!.click())
const page = <><ChatPane kind="worktree" scope={workspace} placeholder="Ask" /><SidecarDock /></>

beforeEach(() => { useApp.setState({ browserRail: null, chatJump: null }) })
afterEach(() => vi.restoreAllMocks())

async function setup(pins: number[] = [], toggle: (id: number) => unknown = () => null) {
  let kept = pins
  await mount(page, chatOf(chat, (command, args) => {
    const { messageId } = args as { messageId: number }
    if (command === 'list_turn_pins') return kept.map((id) => ({ threadId: 1, messageId: id, createdAt: 0 }))
    if (command !== 'toggle_turn_pin') return
    toggle(messageId)
    kept = kept.includes(messageId) ? kept.filter((id) => id !== messageId) : [...kept, messageId]
    return { threadId: 1, messageId, pinned: kept.includes(messageId), createdAt: 0 }
  }))
  await press('네비게이터  Ctrl+Shift+O')
  await until('the turns', () => rows().length === 3)
}

it('lists every question with what came of it', async () => {
  await setup()
  const badges = rows().map((row) => [...row.querySelectorAll('[role=img]')].map((node) => node.getAttribute('aria-label')))
  expect(badges).toEqual([['코드'], ['도구 실행', '오류'], []])
  expect(rows()[0].textContent).toContain('#1Fix the parser')
  expect(rows()[0].textContent).not.toContain('with details')
  expect(rows()[0].querySelector('time')?.textContent).toBeTruthy()
  expect(document.querySelector('[aria-label="Question"]')).toBeNull()
  await press('네비게이터  Ctrl+Shift+O')
  expect(useApp.getState().settings.sidecarOpen).toBe(false)
})

it('jumps to a question, steps from there, and goes to both ends', async () => {
  const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView')
  const moved = Element.prototype.scrollTo = vi.fn()
  await setup()
  await open(2)
  const target = () => (scrolled.mock.instances.filter((node) => (node as unknown as Element).hasAttribute('data-message-id')).at(-1) as unknown as HTMLElement).dataset.messageId
  expect([target(), active()]).toEqual(['3', '2'])
  await press('이전 질문')
  expect([target(), active()]).toEqual(['1', '1'])
  await press('다음 질문')
  expect(active()).toBe('2')
  await press('맨 위로')
  expect([moved.mock.lastCall, active()]).toMatchObject([[{ top: 0 }], '1'])
  await press('맨 아래로')
  expect(active()).toBe('3')
})

it('follows the scroll of the chat', async () => {
  await setup()
  const log = document.querySelector<HTMLElement>('[role=log]')!
  Object.defineProperties(log, { scrollHeight: { value: 3000 }, clientHeight: { value: 300 }, scrollTop: { value: 900, writable: true } })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, this === log ? 0 : (Number(this.dataset.messageId) - 1) * 450 - log.scrollTop, 100, 20)
  })
  await act(async () => log.dispatchEvent(new Event('scroll')))
  await until('the second question', () => active() === '2')
  log.scrollTop = 0
  await act(async () => log.dispatchEvent(new Event('scroll')))
  await until('the first question', () => active() === '1')
  log.scrollTop = 2700
  await act(async () => log.dispatchEvent(new Event('scroll')))
  await until('the last question', () => active() === '3')
})

it('filters by text at once', async () => {
  await setup()
  await fill('질문 필터', 'TESTS')
  expect(rows().map((row) => row.dataset.turn)).toEqual(['2'])
  await fill('질문 필터', 'details')
  expect(rows().map((row) => row.dataset.turn)).toEqual(['1'])
  await fill('질문 필터', 'no such')
  await shows('맞는 질문이 없습니다')
})

it('keeps stars in the core and lists only those when asked', async () => {
  await setup([5])
  await until('the saved star', () => button('질문 3 별표 해제').getAttribute('aria-pressed') === 'true')
  await press('질문 1 별표')
  await press('별표한 질문만')
  expect(rows().map((row) => row.dataset.turn)).toEqual(['1', '3'])
  await press('질문 3 별표 해제')
  expect(rows().map((row) => row.dataset.turn)).toEqual(['1'])
})

it('says when a star could not be saved', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  await setup([], () => { throw new Error('disk full') })
  await press('질문 1 별표')
  await until('the star to stay off', () => button('질문 1 별표').getAttribute('aria-pressed') === 'false')
})

it('is one rail: beside the page while the browser is open, else in the dock', async () => {
  await setup()
  await press('사이드 챗  Ctrl+Shift+S')
  await shows('메인 대화와 섞이지 않는')
  expect(rows()).toHaveLength(0)
  useApp.setState({ settings: { ...DEFAULT_SETTINGS, workspace, sidecarOpen: true, sidecarTab: ':browser' } })
  toggleRail(':navigator')
  expect(useApp.getState()).toMatchObject({ browserRail: ':navigator', settings: { sidecarTab: ':browser' } })
  toggleRail(':navigator')
  expect(useApp.getState().browserRail).toBeNull()
})
