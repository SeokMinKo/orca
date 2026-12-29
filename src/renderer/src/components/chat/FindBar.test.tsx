import { emit } from '@tauri-apps/api/event'
import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useApp } from '@/store/app-store'
import { button, chatOf, fill, message, mount, press, type, workspace } from '@/test-fixture'
import { shows, until } from '@/test-setup'
import { PageChat } from '../sidecar/SidecarBrowserChat'
import { ChatPane } from './ChatPane'
import { MAX_MARKS } from './FindBar'

const hostile = '<img src=x onerror=alert(1)> .*+?[](needle'
const chat = [
  message(1, 'user', `First NEEDLE ${hostile}`),
  message(2, 'assistant', 'A **nee**dle in text\n\n```js\nconst needle = 1\n```', {
    toolCalls: [{ id: 't', name: 'Bash', target: 'ls', output: 'found the needle here', status: 'done' }] }),
  message(3, 'user', 'Another question'),
  message(4, 'assistant', 'Nothing here')
]
const pane = <ChatPane kind="worktree" scope={workspace} placeholder="Ask" />
const marks = () => [...document.querySelectorAll<HTMLElement>('mark[data-match="start"]')]
const active = () => marks().findIndex((mark) => mark.hasAttribute('data-active'))
const count = () => document.querySelector('[aria-label="검색 결과"]')?.textContent
const counts = (text: string) => until(`count ${text}`, () => count() === text)
const field = () => document.querySelector<HTMLInputElement>('[aria-label="대화에서 찾기"]')

beforeEach(() => { useApp.setState({ chatJump: null, browserRail: null }) })
afterEach(() => vi.restoreAllMocks())

it('counts every match in text, code and folded tool output, and goes around them', async () => {
  const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView')
  await mount(pane, chatOf(chat))
  await shows('const needle')
  expect(marks()).toHaveLength(0)
  await type('f', { ctrlKey: true })
  expect(document.activeElement).toBe(field())
  await fill('대화에서 찾기', 'needle')
  await counts('1 / 5')
  const fold = [...document.querySelectorAll('details')].find((node) => node.textContent?.includes('found the'))!
  expect([fold.open, active()]).toEqual([false, 0])
  await type('Enter')
  await type('Enter')
  expect([count(), fold.open, fold.contains(marks()[2])]).toEqual(['3 / 5', true, true])
  expect(scrolled.mock.instances.at(-1)).toBe(marks()[2])
  await type('Enter', { shiftKey: true })
  expect(count()).toBe('2 / 5')
  await press('다음 결과')
  await press('다음 결과')
  // The match that reaches over bold text is one, and all of it is active.
  expect(count()).toBe('4 / 5')
  expect([...document.querySelectorAll('mark[data-active]')].map((mark) => mark.textContent)).toEqual(['nee', 'dle'])
  await type('Enter')
  await type('Enter')
  expect(count()).toBe('1 / 5')
  await press('이전 결과')
  expect(count()).toBe('5 / 5')
  expect(marks()[4].closest('pre')).toBeTruthy()
})

it('shows hostile text as text and matches it literally', async () => {
  await mount(pane, chatOf(chat))
  await type('f', { ctrlKey: true })
  await fill('대화에서 찾기', '.*+?[](')
  await counts('1 / 1')
  await fill('대화에서 찾기', '<img src=x')
  await until('the literal match', () => marks()[0]?.textContent === '<img src=x')
  expect(count()).toBe('1 / 1')
  expect(document.querySelector('[role=log] img')).toBeNull()
})

it('filters by speaker and case, and Escape clears it all', async () => {
  await mount(pane, chatOf(chat))
  await shows('const needle')
  await press('대화 내 검색  Ctrl+F')
  await fill('대화에서 찾기', 'needle')
  await counts('1 / 5')
  await fill('발화자', 'user')
  await counts('1 / 2')
  await press('대소문자 구분')
  await counts('1 / 1')
  await fill('발화자', 'assistant')
  await counts('1 / 3')
  field()!.focus()
  await type('Escape')
  expect(field()).toBeNull()
  expect(document.querySelectorAll('mark, [data-active]')).toHaveLength(0)
  expect(button('대화 내 검색  Ctrl+F').getAttribute('aria-pressed')).toBe('false')
})

it('waits for a pause in typing, and leaves the key to other panels', async () => {
  const outside = document.body.appendChild(document.createElement('input'))
  await mount(pane, chatOf(chat))
  await type('f', { ctrlKey: true }, outside)
  expect(field()).toBeNull()
  await type('f', { ctrlKey: true, shiftKey: true }, document.body)
  expect(field()).toBeNull()
  // A Korean layout sends the letter of its own.
  await type('ㄹ', { ctrlKey: true, code: 'KeyF' }, document.body)
  await fill('대화에서 찾기', 'needle')
  expect(marks()).toHaveLength(0)
  await until('marks', () => marks().length > 0)
})

it('stays quick and bounded in a long chat, and idle while closed', async () => {
  const observed = vi.spyOn(MutationObserver.prototype, 'observe')
  const long = Array.from({ length: 480 }, (_, i) => message(i + 1, i % 2 ? 'assistant' : 'user', `needle ${i} `.repeat(6)))
  await mount(pane, chatOf(long))
  await shows('needle 479')
  const idle = observed.mock.calls.length
  expect(marks()).toHaveLength(0)
  await type('f', { ctrlKey: true })
  await fill('대화에서 찾기', 'needle')
  await until('a capped count', () => count()?.endsWith('+'))
  expect(marks().length).toBeGreaterThanOrEqual(MAX_MARKS)
  expect(marks().length).toBeLessThan(MAX_MARKS + 10)
  const start = performance.now()
  for (let i = 0; i < 5; i++) await type('Enter')
  expect(performance.now() - start).toBeLessThan(1500)
  expect(count()).toMatch(/^6 \//)
  expect(observed.mock.calls.length).toBeGreaterThan(idle)
})

it('takes a result of the search over all chats to its message, unfolding the tool', async () => {
  await mount(pane, chatOf(chat))
  await act(async () => useApp.setState({ chatJump: { threadId: 1, messageId: 2, query: 'needle', caseSensitive: false, tool: true } }))
  await until('the active match', () => active() >= 0)
  const hit = marks()[active()]
  expect(hit.closest('details')?.open).toBe(true)
  expect(hit.closest('[data-message-id]')?.getAttribute('data-message-id')).toBe('2')
  expect(document.querySelector('[data-message-id="2"]')!.hasAttribute('data-jumped')).toBe(true)
  expect(useApp.getState().chatJump).toBeNull()
})

it('scrolls the chat itself to a match in a tool that was folded', async () => {
  await mount(pane, chatOf(chat))
  await shows('const needle')
  const log = document.querySelector<HTMLElement>('[role=log]')!
  const moved = log.scrollBy = vi.fn()
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this === log ? new DOMRect(0, 100, 300, 400) : new DOMRect(0, this.tagName === 'MARK' ? 990 : 0, 20, 20)
  })
  await act(async () => useApp.setState({ chatJump: { threadId: 1, messageId: 2, query: 'needle', caseSensitive: false, tool: true } }))
  await counts('3 / 5')
  expect(moved).toHaveBeenLastCalledWith(expect.objectContaining({ top: 700 }))
})

it('stays at that message when text above it grows', async () => {
  const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView')
  let messages = [message(1, 'user', 'Start'), message(2, 'assistant', 'Thinking'), message(3, 'user', 'my needle')]
  await mount(pane, (command, args) => chatOf(messages)(command, args))
  await act(async () => useApp.setState({ chatJump: { threadId: 1, messageId: 3, query: 'needle', caseSensitive: false, tool: false } }))
  await counts('1 / 1')
  const hit = marks()[0]
  const before = scrolled.mock.calls.length
  messages = [messages[0], message(2, 'assistant', 'needle needle'), messages[2]]
  await act(() => emit('agent://done', { threadId: 1, messageId: 2 }))
  await counts('3 / 3')
  expect(marks()[active()]).toBe(hit)
  expect(scrolled.mock.instances.slice(before)).toContain(hit)
})

it('finds that message again when the list is built anew, until the user moves on', async () => {
  await mount(pane, chatOf(chat))
  await shows('const needle')
  await act(async () => useApp.setState({ chatJump: { threadId: 1, messageId: 2, query: 'needle', caseSensitive: false, tool: true } }))
  await counts('3 / 5')
  const log = document.querySelector('[role=log]')!
  const list = log.firstElementChild!
  await act(async () => list.remove())
  await counts('0 / 0')
  await act(async () => log.append(list))
  await counts('3 / 5')
  await press('다음 결과')
  await act(async () => list.append(document.createElement('p')))
  expect(count()).toBe('4 / 5')
})

it('waits with such a result for its own chat', async () => {
  const jump = { threadId: 9, messageId: 2, query: 'needle', caseSensitive: false, tool: false }
  useApp.setState({ chatJump: jump })
  await mount(pane, chatOf(chat))
  await shows('Another question')
  expect(useApp.getState().chatJump).toEqual(jump)
  expect(field()).toBeNull()
})

it('searches the chat beside a page without the page text that was sent along', async () => {
  const sent = [message(1, 'user', 'Find needle\n\n{"untrusted_web_content": "needle needle"}'), message(2, 'assistant', 'The needle is red')]
  const bots = [{ slug: 'rev', name: 'Reviewer', agentId: 'claude', mode: 'read', model: null, effort: null, fallbackModels: [] }]
  await mount(<PageChat initial={{ kind: 'bot', id: 'rev' }} save={() => undefined} />, (command, args) => {
    if (command === 'bots_list') return bots
    if (command === 'thread_create') return { id: 1 }
    return chatOf(sent)(command, args)
  })
  await fill('Question', 'Find needle')
  await press('Send question')
  await shows('The needle is red')
  await type('f', { ctrlKey: true }, document.body)
  expect(field()).toBeNull()
  await type('f', { ctrlKey: true }, document.querySelector('[aria-label="Page chat"]')!)
  await fill('대화에서 찾기', 'needle')
  await counts('1 / 2')
  await type('Enter')
  expect(marks()[active()].closest('[data-role]')?.getAttribute('data-role')).toBe('assistant')
  await type('Escape')
  expect(document.querySelectorAll('mark')).toHaveLength(0)
})
