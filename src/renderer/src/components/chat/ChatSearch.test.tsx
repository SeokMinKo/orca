import { act } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { ChatSearchHit } from '@/lib/chatSearch'
import { useApp } from '@/store/app-store'
import { fill, mount, press, type, workspace } from '@/test-fixture'
import { shows, until } from '@/test-setup'
import { ChatSearch, useChatSearch } from './ChatSearch'

const base: ChatSearchHit = { threadId: 7, chatTitle: 'Parser work', chatKind: 'bot', chatScope: 'rev', messageId: 70, messageSeq: 3, turnIndex: 1,
  role: 'assistant', matchField: 'tool', snippet: '👍 the <b>needle</b> here', matchStart: 10, matchEnd: 16, createdAt: 1000 }
const search = <ChatSearch><p>Own sidebar</p></ChatSearch>
const results = () => [...document.querySelectorAll<HTMLElement>('[aria-label="전체 대화 검색 결과"] li')]
const open = (n: number) => act(async () => results()[n].querySelector('button')!.click())

beforeEach(() => {
  useChatSearch.setState({ query: '', speaker: 'all', caseSensitive: false })
  useApp.setState({ chatJump: null, chatSearchFocus: false })
})

it('shows title, speaker and the marked snippet as text, in place of the sidebar until cleared', async () => {
  await mount(search, (command) => command === 'chat_search' ? [base, { ...base, messageId: 71, role: 'user', matchField: 'message' }] : null)
  await act(async () => useApp.setState({ chatSearchFocus: true }))
  expect(document.activeElement?.getAttribute('aria-label')).toBe('전체 대화에서 찾기')
  await fill('전체 대화에서 찾기', ' needle ')
  await until('results', () => results().length === 2)
  expect(results()[0].querySelector('mark')?.textContent).toBe('needle')
  expect(results()[0].textContent).toContain('👍 the <b>needle</b> here')
  expect(results()[0].querySelector('b')).toBeNull()
  expect(results()[0].textContent).toMatch(/Parser work.*에이전트 · 도구/)
  expect(results()[1].textContent).toContain('나')
  expect(results()[0].querySelector('time')?.dateTime).toBe('1970-01-01T00:00:01.000Z')
  const own = () => [...document.querySelectorAll('p')].find((node) => node.textContent === 'Own sidebar')!.closest('.hidden')
  expect(own()).toBeTruthy()
  await type('Escape')
  expect([own(), results().length]).toEqual([null, 0])
})

it('asks the core once per pause, with speaker and case', async () => {
  const asked = vi.fn((_query: unknown) => [])
  await mount(search, (command, args) => command === 'chat_search' ? asked((args as { query: unknown }).query) : null)
  for (const text of ['n', 'ne', 'needle']) await fill('전체 대화에서 찾기', text)
  await shows('맞는 대화가 없습니다')
  expect(asked.mock.calls).toEqual([[expect.objectContaining({ query: 'needle', speaker: 'all', caseSensitive: false })]])
  await fill('발화자', 'user')
  await press('대소문자 구분')
  await until('the filters', () => asked.mock.lastCall?.[0] && asked.mock.calls.some(([q]) => (q as { caseSensitive: boolean }).caseSensitive))
  expect(asked.mock.lastCall?.[0]).toMatchObject({ query: 'needle', speaker: 'user', caseSensitive: true })
})

it('opens the exact message of a bot or worktree chat', async () => {
  const hits: ChatSearchHit[] = [base, { ...base, chatKind: 'worktree', chatScope: workspace, threadId: 8, messageId: 80, matchField: 'message' },
    { ...base, role: 'title', matchField: 'title', messageId: null }, { ...base, chatKind: 'worktree', chatScope: '/gone', threadId: 9 }]
  await mount(search, (command) => command === 'chat_search' ? hits : null)
  await fill('전체 대화에서 찾기', 'needle')
  await until('results', () => results().length === 4)
  await open(0)
  expect(useApp.getState()).toMatchObject({ openChat: { workspace: 'rev', id: 7 }, showBot: { slug: 'rev', view: 'chat' }, settings: { page: 'bots' },
    chatJump: { threadId: 7, messageId: 70, query: 'needle', caseSensitive: false, tool: true } })
  await open(1)
  expect(useApp.getState()).toMatchObject({ openChat: { workspace, id: 8 }, settings: { page: 'workspaces', tab: 'chat', workspace },
    chatJump: { threadId: 8, messageId: 80, tool: false } })
  await open(2)
  expect(useApp.getState().chatJump).toBeNull()
  await act(async () => useApp.setState({ openChat: null }))
  await open(3)
  expect(useApp.getState().openChat).toBeNull()
})

it('says what went wrong and asks again', async () => {
  let broken = true
  await mount(search, (command) => {
    if (command !== 'chat_search') return null
    if (broken) throw new Error('index is locked')
    return [base]
  })
  await fill('전체 대화에서 찾기', 'needle')
  await shows('index is locked')
  broken = false
  await press('Retry')
  await until('results', () => results().length === 1)
})
