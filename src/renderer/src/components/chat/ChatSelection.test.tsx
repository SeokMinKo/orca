import { act } from 'react'
import { toast } from 'sonner'
import { beforeEach, expect, it, vi } from 'vitest'
import type { Message, RevealResult } from '@/lib/ipc'
import { FILE_MANAGERS } from '@/lib/keyboard/shortcut-platform'
import { clearSideChatDrafts, readSideChatDraft } from '@/lib/sideChat'
import { useApp } from '@/store/app-store'
import { fill, message, mount, pickOption, press, type as pressKey, workspace } from '@/test-fixture'
import { until } from '@/test-setup'
import { SidecarDock } from '../sidecar/SidecarDock'
import { ChatPane } from './ChatPane'

const HOME = '/data/bots/rev'
const FOLDER = `폴더 열기 (${FILE_MANAGERS})`
const URL_TEXT = 'https://example.com/docs?q=1'
const messages: Message[] = [
  message(10, 'user', 'How are requests signed?'),
  message(11, 'assistant', [
    'HMAC signatures protect every request.', 'Second paragraph of the reply.', URL_TEXT, 'javascript:alert(1)', 'src/auth.ts;rm',
    '```\necho hello\n```'
  ].join('\n\n'))
]
const opened: RevealResult = { ok: true, blocked: false, reason: null, openedPath: workspace, revealedFile: false, fallbackUsed: true, dryRun: true }
const side = { mainThreadId: 1, exists: true, agentId: 'claude', mode: 'read', model: null, effort: null, sessionRef: null, running: false,
  runningMessageId: null, pendingApprovalMessageId: null, updatedAt: null, messages: [] }

let calls: [string, Record<string, unknown>][]
let reveal: RevealResult
let sideState: typeof side
const of = (name: string) => calls.filter(([command]) => command === name).map(([, args]) => args)

async function open(kind: 'worktree' | 'bot', dock = false) {
  calls = []
  const scope = kind === 'bot' ? 'rev' : workspace
  await mount(<><ChatPane kind={kind} scope={scope} placeholder="Ask" {...(kind === 'bot' && { defaults: { agentId: 'claude', mode: 'read' as const } })} />
    {dock ? <SidecarDock /> : null}</>, (command, args) => {
    calls.push([command, args as Record<string, unknown>])
    if (command === 'threads_list') return [{ id: 1, kind, scope, title: 'Chat', agentId: 'claude', mode: 'read', sessionRef: 's', updatedAt: 0 }]
    if (command === 'thread_messages') return (args as { id: number }).id === 1 ? messages : []
    if (command === 'reveal_path_in_file_manager') return reveal
    if (command === 'sidecar_cmd_paste') return { text: 'echo hello', stripped: false, truncated: false, writtenBytes: 10 }
    if (command === 'browser_open') return { open: true, url: URL_TEXT }
    if (command === 'side_chat_get') return sideState
    if (command === 'side_chat_send') return 5
    if (['list_turn_pins', 'bots_list', 'sidecar_list', 'skill_registry_list', 'agent_settings_list'].includes(command)) return []
  })
  await until('the formatted reply', () => document.querySelector('.markdown-body pre'))
}

const log = () => document.querySelector<HTMLElement>('[role=log][aria-label="Conversation"]')!
const bar = () => document.querySelector<HTMLElement>('[data-slot="popover-content"][role="menu"][aria-label="선택 텍스트 인용"]')
const menu = () => document.querySelector<HTMLElement>('[data-slot="popover-content"][role="menu"][aria-label="채팅 메뉴"]')
const labels = () => [...menu()!.querySelectorAll('[role=menuitem]')].map((node) => node.textContent)
const composer = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!

function range(text: string, root: Node = log()): Range {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const at = walker.currentNode.textContent!.indexOf(text)
    if (at < 0) continue
    const found = document.createRange()
    found.setStart(walker.currentNode, at)
    found.setEnd(walker.currentNode, at + text.length)
    return found
  }
  throw new Error('No text ' + text)
}
const drag = (selected: Range) => act(async () => {
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(selected)
  log().dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
})
const rightClick = async (target: Element, x = 40, y = 50): Promise<Event> => {
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 })
  await act(async () => void target.dispatchEvent(event))
  return event
}
const scrollBy = (distance: number) => act(async () => {
  log().scrollTop += distance
  log().dispatchEvent(new Event('scroll'))
})
/** Drags over the text and opens the menu there. */
async function menuOn(text: string) {
  await drag(range(text))
  await rightClick(range(text).startContainer.parentElement!)
  return menu()!
}

beforeEach(() => {
  clearSideChatDrafts()
  reveal = opened
  sideState = side
  window.getSelection()?.removeAllRanges()
  useApp.setState({ dataDir: '/data' })
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => undefined) } })
})

it.each(['worktree', 'bot'] as const)('quotes dragged text into the composer of a %s chat and keeps the draft', async (kind) => {
  await open(kind)
  await fill('Message', 'my draft')
  await drag(range('HMAC signatures'))
  expect([...bar()!.querySelectorAll('[role=menuitem]')].map((node) => node.textContent)).toEqual(['인용', '사이드 챗에서 물어보기', '복사'])
  await press('인용', bar()!)
  expect(composer().value).toBe('my draft\n\n> HMAC signatures\n\n')
  await until('the caret in the composer', () => document.activeElement === composer())
  expect(composer().selectionStart).toBe(composer().value.length)
  expect(bar()).toBeNull()
  expect(of('chat_submit')).toEqual([])
})

it('copies from the bar and hands the text to the side chat', async () => {
  await open('worktree')
  await drag(range('Second paragraph'))
  await press('복사', bar()!)
  expect(navigator.clipboard.writeText).toHaveBeenCalledWith('Second paragraph')
  await drag(range('HMAC signatures'))
  await press('사이드 챗에서 물어보기', bar()!)
  expect(useApp.getState().settings).toMatchObject({ sidecarOpen: true, sidecarTab: ':side-chat' })
  expect(useApp.getState().sideChatQuote).toMatchObject({ threadId: 1, quote: { messageId: 11, role: 'assistant', text: 'HMAC signatures' } })
})

it('shows no bar for blanks, a field or text outside of the messages, and closes it on Escape, a click and a scroll', async () => {
  await open('worktree')
  await drag(range(' '))
  expect(bar()).toBeNull()
  const field = Object.assign(document.createElement('div'), { textContent: 'typed here' })
  field.setAttribute('contenteditable', 'true')
  document.querySelector('[data-message-id="11"]')!.append(field)
  await drag(range('typed here'))
  expect(bar()).toBeNull()
  field.remove()
  const outside = document.body.appendChild(Object.assign(document.createElement('p'), { textContent: 'outside text' }))
  await drag(range('outside text', outside))
  expect(bar()).toBeNull()
  for (const close of [
    () => pressKey('Escape', {}, document.body),
    () => act(async () => void document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))),
    () => scrollBy(40),
    () => act(async () => { window.getSelection()!.removeAllRanges(); document.dispatchEvent(new Event('selectionchange')) })
  ]) {
    await drag(range('HMAC signatures'))
    expect(bar()).not.toBeNull()
    await close()
    expect(bar()).toBeNull()
  }
})

it('waits for the end of a drag before it shows the bar', async () => {
  await open('worktree')
  await act(async () => void log().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 })))
  await act(async () => {
    window.getSelection()!.addRange(range('HMAC'))
    document.dispatchEvent(new Event('selectionchange'))
  })
  expect(bar()).toBeNull()
  // Let go outside of the chat.
  await act(async () => {
    document.body.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
    document.body.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
  })
  expect(bar()).not.toBeNull()
})

it('opens its own menu over a selection in place of the bar, moves by keyboard and keeps on screen', async () => {
  await open('worktree')
  const size = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 240, 300))
  await drag(range('HMAC signatures'))
  const event = await rightClick(range('HMAC').startContainer.parentElement!, window.innerWidth - 5, window.innerHeight - 5)
  expect([event.defaultPrevented, bar()]).toEqual([true, null])
  expect(menu()!.style.left).toBe(`${window.innerWidth - 248}px`)
  expect(menu()!.style.top).toBe(`${window.innerHeight - 308}px`)
  size.mockRestore()
  expect(labels()).toEqual([
    '인용해서 답장 (Quote)', '사이드 챗에서 물어보기', '사이드 챗에 쉽게 설명 요청 (Explain)', '사이드 챗에 요약 요청',
    '복사', '현재 대화에서 찾기', FOLDER, '선택 내용으로 새 대화 시작'
  ])
  expect(menu()!.querySelectorAll('[role=separator]')).toHaveLength(2)
  expect(document.activeElement?.textContent).toBe('인용해서 답장 (Quote)')
  await pressKey('ArrowUp')
  expect(document.activeElement?.textContent).toBe('선택 내용으로 새 대화 시작')
  await pressKey('ArrowDown')
  await pressKey('ArrowDown')
  expect(document.activeElement?.textContent).toBe('사이드 챗에서 물어보기')
  // The selection stays marked while the menu has the focus.
  expect(window.getSelection()!.toString()).toBe('HMAC signatures')
  await pressKey('Escape')
  expect(menu()).toBeNull()
  await menuOn('HMAC signatures')
  await pressKey('Enter')
  expect(menu()).toBeNull()
  expect(composer().value).toContain('> HMAC signatures')
})

it('closes the menu on a click elsewhere and on a scroll', async () => {
  await open('worktree')
  await menuOn('HMAC')
  await act(async () => void document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })))
  expect(menu()).toBeNull()
  await menuOn('HMAC')
  // The event of a scroll that was over before the menu came may still arrive.
  await scrollBy(0)
  expect(menu()).not.toBeNull()
  await scrollBy(40)
  expect(menu()).toBeNull()
})

it('offers what needs no selection on a plain right click and leaves fields to the system', async () => {
  await open('bot')
  await rightClick(document.querySelector('[data-message-id="11"] p')!)
  expect(labels()).toEqual(['메시지 복사', '현재 대화에서 찾기', FOLDER])
  await press('메시지 복사', menu()!)
  expect(navigator.clipboard.writeText).toHaveBeenCalledWith(messages[1].content)
  await rightClick(log())
  await press(FOLDER, menu()!)
  expect(of('reveal_path_in_file_manager')).toEqual([{ candidateText: null, fallbackDir: HOME }])
  expect((await rightClick(composer())).defaultPrevented).toBe(false)
  expect(menu()).toBeNull()
})

it('fills the search of the chat with the selection', async () => {
  await open('worktree')
  await menuOn('Second paragraph')
  await press('현재 대화에서 찾기', menu()!)
  expect(document.querySelector<HTMLInputElement>('[aria-label="대화에서 찾기"]')!.value).toBe('Second paragraph')
  await until('the match', () => document.querySelector('mark[data-match="start"]')?.textContent === 'Second paragraph')
  // Another selection takes the place of the first, also while the bar is open.
  await menuOn('HMAC')
  await press('현재 대화에서 찾기', menu()!)
  expect(document.querySelector<HTMLInputElement>('[aria-label="대화에서 찾기"]')!.value).toBe('HMAC')
})

it('opens the folder of a path and says so when the core blocks one', async () => {
  const [failed, done] = [vi.spyOn(toast, 'error'), vi.spyOn(toast, 'success')]
  await open('worktree')
  await menuOn('HMAC')
  await press(FOLDER, menu()!)
  expect(of('reveal_path_in_file_manager')).toEqual([{ candidateText: 'HMAC', fallbackDir: workspace }])
  expect(done).toHaveBeenCalledTimes(1)
  reveal = { ...opened, ok: false, blocked: true, reason: 'Shell metacharacters in path are blocked', openedPath: null, fallbackUsed: false }
  await menuOn('src/auth.ts;rm')
  await press(FOLDER, menu()!)
  expect(failed).toHaveBeenCalledWith(expect.stringContaining('차단'), { description: 'Shell metacharacters in path are blocked' })
  expect(done).toHaveBeenCalledTimes(1)
})

it('opens only a safe address in the browser of the sidecar', async () => {
  await open('worktree')
  await menuOn('javascript:alert(1)')
  expect(labels()).not.toContain('내장 브라우저로 열기')
  await menuOn(URL_TEXT)
  expect(labels()).not.toContain('Sidecar CMD 창에 붙여넣기')
  await press('내장 브라우저로 열기', menu()!)
  expect(of('browser_open')).toEqual([{ url: URL_TEXT }])
  expect(useApp.getState().settings).toMatchObject({ sidecarOpen: true, sidecarTab: ':browser' })
})

it.each([['worktree', workspace], ['bot', HOME]] as const)('pastes a command of a %s chat into the CMD tab and never runs it', async (kind, cwd) => {
  await open(kind)
  await menuOn('echo hello')
  await press('Sidecar CMD 창에 붙여넣기', menu()!)
  expect(of('sidecar_cmd_paste')).toEqual([{ text: 'echo hello', cwd }])
  expect(of('sidecar_cmd_exec')).toEqual([])
  expect(of('sidecar_cmd_write')).toEqual([])
  expect(useApp.getState().settings).toMatchObject({ sidecarOpen: true, sidecarTab: ':cmd' })
})

it.each(['worktree', 'bot'] as const)('starts a new %s chat with the selection as a quoted draft', async (kind) => {
  await open(kind)
  await fill('Message', 'kept')
  await menuOn('HMAC signatures')
  await press('선택 내용으로 새 대화 시작', menu()!)
  await until('the new chat', () => !document.querySelector('[data-message-id]'))
  expect(composer().value).toBe('> HMAC signatures\n\n')
  expect(of('thread_create')).toEqual([])
  if (kind === 'bot') {
    await pickOption('Chat', 'Chat')
    expect(composer().value).toBe('kept')
  }
})

it.each([['사이드 챗에 쉽게 설명 요청 (Explain)', '쉽게 설명'], ['사이드 챗에 요약 요청', '요약']])('sends "%s" with the quote and leaves the draft of the side chat alone', async (label, words) => {
  await open('worktree', true)
  await act(async () => useApp.setState(({ settings }) => ({ settings: { ...settings, sidecarOpen: true, sidecarTab: ':side-chat' } })))
  await until('the side chat', () => document.querySelector('[aria-label="사이드 챗 메시지"]'))
  await fill('사이드 챗 메시지', 'half a question')
  await menuOn('HMAC signatures')
  await press(label, menu()!)
  const sent = await until('the request', () => of('side_chat_send')[0])
  expect(sent.input).toMatchObject({ mainThreadId: 1, message: expect.stringContaining(words), mode: 'read', quotes: [{ messageId: 11, role: 'assistant', text: 'HMAC signatures' }] })
  expect(readSideChatDraft(1)).toMatchObject({ draft: 'half a question', quotes: [] })
  expect(of('chat_submit')).toEqual([])
})

it('keeps a request as a draft while the side chat still answers', async () => {
  sideState = { ...side, running: true }
  await open('worktree', true)
  await menuOn('HMAC signatures')
  await press('사이드 챗에 요약 요청', menu()!)
  await until('the draft', () => readSideChatDraft(1).draft.includes('요약'))
  expect(readSideChatDraft(1).quotes).toMatchObject([{ text: 'HMAC signatures' }])
  expect(of('side_chat_send')).toEqual([])
})

it('asks before a CLI without access controls runs a request, and shows what it runs', async () => {
  sideState = { ...side, agentId: 'aider', mode: 'ask' }
  await open('worktree', true)
  await menuOn('HMAC signatures')
  await press('사이드 챗에 요약 요청', menu()!)
  const gate = await until('the question', () => document.querySelector<HTMLElement>('[aria-label="사이드 챗 승인"]'))
  expect(gate.textContent).toContain('요약')
  expect(of('side_chat_send')).toEqual([])
  await fill('사이드 챗 메시지', 'half a question')
  await press('Approve & Apply', gate)
  expect(of('side_chat_decide')).toMatchObject([{ accept: true, input: { quotes: [{ text: 'HMAC signatures' }] } }])
  expect(readSideChatDraft(1).draft).toBe('half a question')
})
