import { emit } from '@tauri-apps/api/event'
import { act, createRef, useImperativeHandle, useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { log } from '@/lib/ipc'
import { useApp } from '@/store/app-store'
import { chatOf, fill, message, mount, press, workspace } from '@/test-fixture'
import { until } from '@/test-setup'
import { ChatCodeBlock } from './ChatCodeBlock'
import { ChatPane } from './ChatPane'
import { DeferredMarkdown } from './DeferredMarkdown'
import { Markdown } from './Markdown'
import SideChatPanel from './SideChatPanel'

const delimiter = String.fromCharCode(96).repeat(4)
const unicode = String.fromCodePoint(0xd55c, 0x1f984)
const literal = String.fromCharCode(0x26, 0x3c, 0x3e, 0x5c, 0x30) + delimiter.slice(1)
const body = '\t  ' + unicode + '  \r\n\r\n' + '  ' + literal + '\t'
const payload = body + '\r\n'
const fence = (code: string, info = '', ending = '\r\n') => delimiter + info + ending + code + ending + delimiter
const transcript = () => document.querySelector<HTMLElement>('[role=log][aria-label="Conversation"]')!
const copyButtons = () => [...document.querySelectorAll<HTMLButtonElement>('button[data-copy-code]')]
const states = () => copyButtons().map((control) => control.dataset.copyCode)
const click = (control: HTMLButtonElement) => act(async () => control.click())
const compare = (actual: string | undefined, expected: string) => expect(actual === expected).toBe(true)
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
const setClipboard = (writeText?: (text: string) => Promise<void>) => Object.defineProperty(navigator, 'clipboard', {
  configurable: true, value: writeText ? { writeText } : undefined
})
afterEach(() => {
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
  else Reflect.deleteProperty(navigator, 'clipboard')
  window.getSelection()?.removeAllRanges()
})

async function open(kind: 'worktree' | 'bot', markdown: string) {
  const scope = kind === 'bot' ? 'copy-fixture' : workspace
  const answer = chatOf([message(1, 'assistant', markdown)])
  await mount(<ChatPane kind={kind} scope={scope} placeholder="Ask" />, (command, args) =>
    command === 'threads_list'
      ? [{ id: 1, kind, scope, title: 'Chat', agentId: 'claude', mode: 'read', updatedAt: 0 }]
      : answer(command, args))
  await until('formatted block', () => transcript()?.querySelector('pre'))
}

it.each(['worktree', 'bot'] as const)('copies exact block content and keeps selection and draft in %s chat', async (kind) => {
  const writes: string[] = []
  setClipboard(async (text) => { writes.push(text) })
  const same = fence(payload)
  await open(kind, [fence(body, 'sh'), same, same, String.fromCharCode(96) + unicode + String.fromCharCode(96)].join('\n\n'))
  expect(states()).toEqual(['idle', 'idle', 'idle'])
  await fill('Message', unicode)
  const third = copyButtons()[2]
  await act(async () => third.focus())
  expect(document.activeElement === third).toBe(true)
  await click(third)
  expect(states()).toEqual(['idle', 'idle', 'copied'])
  await click(copyButtons()[0])
  expect(writes.length).toBe(2)
  compare(writes[0], payload)
  compare(writes[1], body)
  const range = document.createRange()
  const [one, two] = transcript().querySelectorAll('pre code')
  range.setStart(one.firstChild!, 0)
  range.setEnd(two.firstChild!, 1)
  const selection = window.getSelection()!
  await act(async () => {
    selection.removeAllRanges()
    selection.addRange(range)
    transcript().dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
  })
  const selected = selection.toString().trim()
  expect(selected.includes('Copy')).toBe(false)
  expect(selected.includes('Retry')).toBe(false)
  expect(selected.includes('복사')).toBe(false)
  expect(selected.includes('다시 시도')).toBe(false)
  const menu = document.querySelector('[aria-label="선택 텍스트 인용"]')!
  await press('인용', menu)
  const composer = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')
  compare(composer?.value, unicode + '\n\n' + selected.split(/\r?\n/).map((line) => line ? '> ' + line : '>').join('\n') + '\n\n')
})

it('preserves source endings and literal characters in indented, quoted and unfinished blocks', async () => {
  const writes: string[] = []
  setClipboard(async (text) => { writes.push(text) })
  const embedded = unicode + String.fromCharCode(0) + literal
  const quoted = fence('\t' + embedded, '', '\r').split('\r').map((line) => '> ' + line).join('\r')
  await open('worktree', ['    ' + unicode + '\n    \t' + literal, quoted, delimiter + '\r\n' + embedded + '\r\n'].join('\n\n'))
  expect(copyButtons().length).toBe(3)
  for (const control of copyButtons()) await click(control)
  compare(writes[0], unicode + '\n\t' + literal + '\n')
  compare(writes[1], '\t' + embedded)
  compare(writes[2], embedded + '\r\n')
})

it('copies empty blocks and literal fence-like endings without creating a line break', async () => {
  const writes: string[] = []
  setClipboard(async (text) => { writes.push(text) })
  const mention = unicode + ' ' + delimiter
  const unclosed = delimiter + '\n' + mention
  await open('worktree', [delimiter + '\n' + delimiter, fence(mention), unclosed].join('\n\n'))
  expect(copyButtons().length).toBe(3)
  for (const control of copyButtons()) await click(control)
  expect(writes.length).toBe(3)
  compare(writes[0], '')
  compare(writes[1], mention)
  compare(writes[2], mention)
})

it.each([
  ['CR', '\r', 1],
  ['LF', '\n', 1],
  ['CRLF', '\r\n', 1],
  ['consecutive', '\r\n', 2]
] as const)('copies code offsets after an initial BOM with %s', async (_label, ending, prefixCount) => {
  const writes: string[] = []
  setClipboard(async (text) => { writes.push(text) })
  const bom = String.fromCharCode(0xfeff)
  const first = '\t  ' + bom + unicode + ' \t' + ending.repeat(2) + literal
  const second = bom.repeat(2) + literal + ending
  const last = '\t' + unicode + ' \t' + (prefixCount === 1 ? ending : '')
  const intro = bom.repeat(prefixCount) + (prefixCount === 2 ? unicode + ending.repeat(2) : '')
  // The separating paragraph has another BOM at the start of a non-initial line.
  const source = intro + [fence(first, 'sh', ending), bom + unicode, fence(second, '', ending), delimiter + ending + last].join(ending.repeat(2))
  await open('worktree', source)
  expect(copyButtons().length).toBe(3)
  expect([...transcript().querySelectorAll('p')].some((part) => part.textContent?.startsWith(bom + unicode))).toBe(true)
  if (prefixCount === 2) expect(transcript().querySelector('p')?.textContent === bom + unicode).toBe(true)
  for (const control of copyButtons()) await click(control)
  compare(writes[0], first)
  compare(writes[1], second)
  compare(writes[2], last)
})

if (process.env.ORCA_LITE_COPY_QA_DB) {
  it.each(['worktree', 'bot', 'side'] as const)('copies code from the reopened product database for %s', async (kind) => {
    const sqlite = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite') | undefined
    if (!sqlite) throw new Error('The fixture requires Node SQLite')
    const { DatabaseSync } = sqlite
    const db = new DatabaseSync(process.env.ORCA_LITE_COPY_QA_DB!, { readOnly: true })
    let stored: unknown
    try {
      if (kind === 'side') {
        stored = db.prepare(`
          SELECT side_chat_messages.content FROM side_chat_messages
          JOIN threads ON threads.id = side_chat_messages.main_thread_id
          WHERE threads.kind = 'worktree' AND threads.scope = '/worktree-copy-fixture'
            AND side_chat_messages.role = 'assistant' AND side_chat_messages.status = 'done'
        `).get()?.content
      } else {
        const scope = kind === 'bot' ? 'copy-fixture' : '/worktree-copy-fixture'
        stored = db.prepare(`
          SELECT messages.content FROM messages JOIN threads ON threads.id = messages.thread_id
          WHERE threads.kind = ? AND threads.scope = ? AND messages.role = 'assistant' AND messages.status = 'done'
        `).get(kind, scope)?.content
      }
    } finally {
      db.close()
    }
    if (typeof stored !== 'string') throw new Error('Expected reopened synthetic reply')
    const glyph = String.fromCodePoint(0x1f984)
    const special = String.fromCharCode(38, 60, 62, 92)
    const writes: string[] = []
    setClipboard(async (text) => { writes.push(text) })
    if (kind === 'side') {
      await mount(<SideChatPanel />, (command) => {
        if (command === 'side_chat_get') {
          return {
            mainThreadId: 1, exists: true, agentId: 'codex', mode: 'read', model: null, effort: null,
            sessionRef: null, running: false, runningMessageId: null, pendingApprovalMessageId: null, updatedAt: 0,
            messages: [{
              id: 2, mainThreadId: 1, role: 'assistant', content: stored, quotes: [], includeMainSnapshot: false,
              agentId: 'codex', model: null, effort: null, tools: [], toolCalls: [], sessionId: null,
              permissionMode: 'read', decided: false, status: 'done', error: null, durationMs: 10, usage: null, createdAt: 0
            }]
          }
        }
        if (command === 'agent_settings_list' || command === 'skill_registry_list') return []
      })
      await act(async () => {
        useApp.setState({ chat: { threadId: 1, kind: 'worktree', scope: workspace, agentId: 'codex', mode: 'read', fallback: null } })
      })
      await until('formatted side block', () => document.querySelector('pre'))
    } else {
      await open(kind, stored)
    }
    for (const control of copyButtons()) await click(control)
    const hasIndent = writes.length === 2 && writes[0] === glyph + special + '\n'
    const hasTail = writes.at(-1) === '\t' + glyph + '  \n\n  \t'
    expect([hasIndent, hasTail]).toEqual([true, true])
  })
}

it('copies exact code across Progress segments, syntax highlighting, and live streaming updates', async () => {
  const writes: { value: string; resolve: () => void }[] = []
  setClipboard((value) => new Promise<void>((resolve) => { writes.push({ value, resolve }) }))
  const firstCode = 'const count = 1\r\n'
  const partOne = fence(firstCode, 'ts')
  const partTwo = '\n\n' + fence(body, 'sh')
  const extra = '\n\nextra'
  let streamingMsg = {
    ...message(2, 'assistant', partOne + partTwo, { status: 'running' }),
    toolCalls: [{ id: 'c1', name: 'Read', target: 'a.ts', status: 'done' as const }],
    progress: [{ text: partOne.length }, { tool: 'c1' }, { text: partTwo.length }]
  }
  await mount(<ChatPane kind="worktree" scope={workspace} placeholder="Ask" />, (command, args) =>
    command === 'threads_list'
      ? [{ id: 1, kind: 'worktree', scope: workspace, title: 'Chat', agentId: 'claude', mode: 'read', updatedAt: 0 }]
      : chatOf([streamingMsg])(command, args))
  await until('syntax highlighted code block', () => transcript().querySelector('.tok-keyword'))
  expect(copyButtons().length).toBe(2)
  await click(copyButtons()[1])
  expect(states()).toEqual(['idle', 'pending'])
  streamingMsg = {
    ...streamingMsg,
    content: partOne + partTwo + extra,
    progress: [{ text: partOne.length }, { tool: 'c1' }, { text: partTwo.length + extra.length }]
  }
  await act(async () => {
    emit('agent://chunk', { threadId: 1, messageId: 2, text: extra })
  })
  await until('streaming chunk invalidates pending copy', () => states()[1] === 'idle')
  await act(async () => writes[0].resolve())
  expect(states()).toEqual(['idle', 'idle'])
  await click(copyButtons()[0])
  await act(async () => writes[1].resolve())
  await click(copyButtons()[1])
  await act(async () => writes[2].resolve())
  compare(writes[1].value, firstCode)
  compare(writes[2].value, body)
})

it('copies exact raw code in SideChatPanel without touching real clipboard', async () => {
  const writes: string[] = []
  setClipboard(async (text) => { writes.push(text) })
  await mount(<SideChatPanel />, (command) => {
    if (command === 'side_chat_get') {
      return {
        mainThreadId: 1, exists: true, agentId: 'codex', mode: 'read', model: null, effort: null,
        sessionRef: null, running: false, runningMessageId: null, pendingApprovalMessageId: null, updatedAt: 0,
        messages: [{
          id: 9, mainThreadId: 1, role: 'assistant', content: fence(body, 'sh') + '\n\n' + fence(payload), quotes: [], includeMainSnapshot: false,
          agentId: 'codex', model: null, effort: null, tools: [], toolCalls: [], sessionId: null,
          permissionMode: 'read', decided: false, status: 'done', error: null, durationMs: 10, usage: null, createdAt: 0
        }]
      }
    }
    if (command === 'agent_settings_list' || command === 'skill_registry_list') return []
  })
  await act(async () => {
    useApp.setState({ chat: { threadId: 1, kind: 'worktree', scope: workspace, agentId: 'codex', mode: 'read', fallback: null } })
  })
  await until('side chat code block', () => document.querySelector('pre'))
  expect(copyButtons().length).toBe(2)
  for (const control of copyButtons()) await click(control)
  compare(writes[0], body)
  compare(writes[1], payload)
})

it('keeps raw errors private and lets the failed block retry', async () => {
  const records: unknown[] = []
  vi.mocked(log).mockImplementation((level, event, data) => { records.push({ level, event, data }) })
  setClipboard()
  await open('worktree', fence(body))
  expect(copyButtons().length).toBe(1)
  const control = copyButtons()[0]
  await click(control)
  expect(states()).toEqual(['failed'])
  expect(control.getAttribute('aria-label')).toBe('Retry copying code')
  setClipboard(() => { throw new Error(body) })
  await click(control)
  expect(states()).toEqual(['failed'])
  setClipboard(async () => { throw new DOMException(body, 'NotAllowedError') })
  await click(control)
  expect(states()).toEqual(['failed'])
  const captured: string[] = []
  setClipboard(async (text) => { captured.push(text) })
  await click(control)
  expect(states()).toEqual(['copied'])
  compare(captured[0], body)
  const safe = records.filter((record) => (record as { event: string }).event === 'chat_code_copy')
  expect(safe.map((record) => (record as { data?: { outcome?: string } }).data?.outcome).filter(Boolean))
    .toEqual(['unavailable', 'failed', 'denied', 'copied'])
  expect(JSON.stringify(safe).includes(unicode)).toBe(false)
  expect(JSON.stringify(safe).includes(literal)).toBe(false)
})

it('ignores superseded writes and old source versions when they settle late', async () => {
  const change = createRef<{ render: (value: string) => void }>()
  const writes: { value: string; resolve: () => void; reject: () => void }[] = []
  setClipboard((value) => new Promise<void>((resolve, reject) => {
    writes.push({ value, resolve, reject: () => reject(new Error(value)) })
  }))
  function Fixture() {
    const [text, render] = useState(fence(body) + '\n\n' + fence(body))
    useImperativeHandle(change, () => ({ render }), [])
    return <DeferredMarkdown text={text} />
  }
  await mount(<Fixture />, () => undefined)
  await until('formatted block', () => document.querySelector('pre'))
  expect(copyButtons().length).toBe(2)
  await click(copyButtons()[0])
  await click(copyButtons()[0])
  expect(states()).toEqual(['pending', 'idle'])
  await act(async () => writes[1].resolve())
  await act(async () => writes[0].reject())
  expect(states()).toEqual(['copied', 'idle'])
  await click(copyButtons()[1])
  await act(async () => change.current!.render(fence(payload) + '\n\n' + fence(body)))
  expect(states()).toEqual(['idle', 'idle'])
  await act(async () => writes[2].resolve())
  expect(states()).toEqual(['idle', 'idle'])
  await click(copyButtons()[0])
  compare(writes[3].value, payload)
  await act(async () => change.current!.render(unicode))
  await act(async () => writes[3].resolve())
  expect(states()).toEqual([])
})

it('uses the single ChatCodeBlock copy path for default non-chat Markdown and safely falls back when source is missing', async () => {
  const writes: string[] = []
  setClipboard(async (text) => { writes.push(text) })
  await mount(<Markdown text={fence(body, 'ts')} />, () => undefined)
  await until('unified markdown code block', () => document.querySelector('section.chat-code-block pre'))
  expect(document.querySelectorAll('.code-block')).toHaveLength(0)
  expect(copyButtons()).toHaveLength(1)
  expect(copyButtons()[0].getAttribute('aria-label')).toBe('Copy code')
  await click(copyButtons()[0])
  compare(writes[0], body)

  await mount(<ChatCodeBlock><code>plain fallback</code></ChatCodeBlock>, () => undefined)
  expect(document.body.textContent).toContain('plain fallback')
  expect(copyButtons()).toHaveLength(1)
})

vi.mock('@/lib/ipc', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/ipc')>(),
  log: vi.fn()
}))
