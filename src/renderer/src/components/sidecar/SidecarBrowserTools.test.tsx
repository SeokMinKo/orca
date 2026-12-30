import { emit } from '@tauri-apps/api/event'
import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { button, fill, mount, press } from '@/test-fixture'
import { shows, until } from '@/test-setup'
import type { ActionRunResult, BookmarkInput, BrowserPrefs, PageContextSummary, VaultInput } from '@/lib/browser'
import { useApp } from '@/store/app-store'
import SidecarBrowser from './SidecarBrowser'
import BrowserSettings from '../settings/BrowserSettings'

const origin = 'https://example.com'
const page = { url: origin + '/', title: 'Demo', open: true, zoomFactor: 1 }
const field = (label: string) => document.querySelector<HTMLInputElement>('[aria-label="' + label + '"]')!
const full: PageContextSummary = { url: origin + '/', title: 'Long read', charCount: 12345, truncated: true, hasSelection: true, hasActivePin: true,
  annotationCount: 0, emptyBody: false, emptyReason: null }
let summary = full
beforeEach(() => { summary = full })
afterEach(() => vi.restoreAllMocks())

/** Gemini has no approval of its own, so its bot asks before it runs. */
async function setup(settings = false, agent: 'codex' | 'gemini' = 'codex') {
  let prefs: Partial<BrowserPrefs> = { bookmarks_bar_visible: false }
  let entries: VaultInput[] = settings ? [] : [{ name: 'Demo', username: 'me', origin }]
  let items: BookmarkInput[] = []
  const ipc = vi.fn((name: string, raw: unknown) => {
    const args = raw as { entry: VaultInput; prefs: BrowserPrefs; factor: number }
    switch (name) {
      case 'browser_status': return page
      case 'browser_preferences': return prefs
      case 'browser_preferences_save': prefs = args.prefs; return
      case 'browser_page_context_summary': return summary
      case 'browser_set_zoom': return { zoomFactor: args.factor }
      case 'browser_annotations_list': return { untrusted_web_content: { content: { annotations: [] } } }
      case 'browser_bookmarks_list': return items
      case 'browser_bookmark_save': items = [{ id: 'x', position: 0, ...raw as BookmarkInput }]; return items[0]
      case 'browser_bookmark_remove': items = []; return
      case 'browser_vault_list': case 'browser_vault_match': return entries.map(entry => ({ ...entry, id: 'v' }))
      case 'browser_vault_add': case 'browser_vault_update': entries = [args.entry]; return
      case 'browser_vault_remove': entries = []; return
      case 'browser_vault_fill_login': return { status: 'takeover_required', reason: 'two_factor_detected' }
      case 'agents_list': return [{ id: 'codex', name: 'Codex', path: '/bin/codex' }, { id: 'gemini', name: 'Gemini CLI', path: '/bin/gemini' }]
      case 'bots_list': return [{ slug: 'review', agentId: agent, name: 'Review', mode: agent === 'gemini' ? 'ask' : 'read' }]
      case 'thread_create': return { id: 7 }
      case 'thread_messages': return []
    }
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() =>
    new DOMRect(10, 20, 700 - Number(field('Resize page chat')?.getAttribute('aria-valuenow') ?? 0), 400))
  await mount(settings ? <BrowserSettings /> : <SidecarBrowser />, ipc)
  return ipc
}

it('captures active zoom shortcuts, reflects restored origins and resets', async () => {
  const ipc = await setup()
  await press('Zoom in')
  expect(button('Reset zoom').textContent).toBe('110%')
  await act(async () => emit('browser:state', { ...page, zoomFactor: 1.5 }))
  for (const [key, factor] of [['-', 1.25], ['0', 1], ['+', 1.1], ['=', 1.25]] as const) {
    const event = new KeyboardEvent('keydown', { key, ctrlKey: true, cancelable: true })
    await act(async () => { window.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(true)
    expect(ipc).toHaveBeenCalledWith('browser_set_zoom', { factor })
  }
  await act(async () => emit('browser:zoom-key', -1))
  expect(button('Reset zoom').textContent).toBe('110%')
  await press('Reset zoom')
  expect(button('Reset zoom').textContent).toBe('100%')
})

it('filters, edits and removes a bookmark and rejects unsafe edits before IPC', async () => {
  vi.spyOn(URL, 'canParse').mockImplementation(() => { throw Error('Static URL API unavailable') })
  const ipc = await setup()
  await press('Bookmark page')
  await press('Bookmarks bar')
  await press('Edit Demo')
  await fill('Bookmark URL', 'javascript:alert(1)')
  await press('Save bookmark')
  await shows('Only HTTP and HTTPS')
  expect(ipc.mock.calls.filter(([name]) => name === 'browser_bookmark_save')).toHaveLength(1)
  await fill('Bookmark URL', page.url)
  await fill('Bookmark title', 'Docs')
  await fill('Folder', 'Work')
  await fill('Position', '2')
  await press('Save bookmark')
  expect(ipc).toHaveBeenCalledWith('browser_bookmark_save', { id: 'x', title: 'Docs', folder: 'Work', url: page.url, position: 1 })
  await fill('Bookmark folder', 'Work')
  await press('Docs')
  expect(ipc).toHaveBeenCalledWith('browser_bookmark_open', { id: 'x' })
  await press('Remove bookmark')
  expect(ipc).toHaveBeenCalledWith('browser_bookmark_remove', { id: 'x' })
})

it('shrinks the measured native slot and sends only the question and context choice through the chat boundary', async () => {
  const ipc = await setup()
  await press('Page chat')
  const handle = field('Resize page chat')
  await act(async () => { handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })) })
  const width = Number(handle.getAttribute('aria-valuenow'))
  expect(width).toBe(336)
  expect(ipc).toHaveBeenCalledWith('browser_set_bounds', expect.objectContaining({ width: 700 - width }))
  await fill('Page agent', 'cli:codex')
  await fill('Question', 'Draft')
  await fill('Page agent', 'bot:review')
  expect(field('Question').value).toBe('')
  await press('Set default')
  expect(ipc).toHaveBeenCalledWith('browser_preferences_save', expect.objectContaining({
    prefs: expect.objectContaining({ default_chat_agent: { kind: 'bot', id: 'review' } })
  }))
  await fill('Question', 'Explain')
  await press('Send question')
  expect(ipc).toHaveBeenCalledWith('thread_create', { kind: 'bot', scope: 'review', agentId: 'codex', mode: 'read' })
  expect(ipc).toHaveBeenCalledWith('browser_chat_send', { threadId: 7, message: 'Explain', includeContext: true, maxChars: undefined, options: { agentId: 'codex', mode: 'read' } })
  await fill('Page agent', 'cli:codex')
  expect(field('Question').value).toBe('Draft')
  await press('Include page context')
  await press('Send question')
  expect(ipc).toHaveBeenCalledWith('thread_create', expect.objectContaining({ kind: 'worktree', agentId: 'codex', mode: 'read' }))
  expect(ipc).toHaveBeenCalledWith('browser_chat_send', expect.objectContaining({ message: 'Draft', includeContext: false }))
})

it('keeps the page attached from one question to the next until the user leaves it out', async () => {
  const ipc = await setup()
  await press('Page chat')
  await fill('Page agent', 'bot:review')
  const context = () => field('Include page context').getAttribute('aria-checked')
  const sent = () => ipc.mock.calls.filter(([name]) => name === 'browser_chat_send').map(([, args]) => (args as { includeContext: boolean }).includeContext)
  const send = async (text: string) => {
    await fill('Question', text)
    await press('Send question')
    await until('sent', () => field('Question').value === '')
  }
  expect(context()).toBe('true')
  await send('One')
  await send('Two')
  expect([context(), sent()]).toEqual(['true', [true, true]])
  await press('Include page context')
  await send('Three')
  await fill('Page agent', 'cli:codex')
  await send('Four')
  expect([context(), sent()]).toEqual(['false', [true, true, false, false]])
  await press('Page chat')
  await press('Page chat')
  expect(context()).toBe('false')
})

it('shows what of the page goes along and warns when that is nothing', async () => {
  const ipc = await setup()
  await press('Page chat')
  const badge = await until('summary', () => document.querySelector('[aria-label="첨부될 페이지"]'))
  await shows('12,345자')
  for (const text of ['Long read', 'example.com', '일부만 포함', '선택 텍스트', '활성 핀']) expect(badge.textContent).toContain(text)
  expect(badge.querySelector('.tabular-nums')?.textContent).toBe('12,345자')
  summary = { ...summary, charCount: 0, emptyBody: true, emptyReason: 'empty_body', truncated: false, hasSelection: false, hasActivePin: false }
  await act(async () => emit('browser:state', { ...page, url: origin + '/canvas' }))
  await shows('페이지 본문이 비어 있습니다')
  const asked = () => ipc.mock.calls.filter(([name]) => name === 'browser_page_context_summary').length
  const before = asked()
  await press('Include page context')
  await act(async () => emit('browser:state', { ...page, url: origin + '/next' }))
  expect([asked(), document.querySelector('[aria-label="첨부될 페이지"]')]).toEqual([before, null])
})

it('locks the choices of a page question while it waits for a yes', async () => {
  const ipc = await setup(false, 'gemini')
  await press('Page chat')
  await fill('Page agent', 'bot:review')
  const rail = field('Page chat').closest('section')!.querySelector('section[aria-label="Page chat"]')!
  const locks = () => [rail.querySelector<HTMLButtonElement>('[role=combobox][aria-label="Access"]')!, button('Model and effort', rail), button('Skills', rail)]
    .map((node) => node.disabled)
  expect(locks()).toEqual([false, false, false])
  await fill('Question', 'Edit it')
  await press('Send question')
  await shows('This CLI has no permission controls of its own')
  expect(locks()).toEqual([true, true, true])
  await press('Deny')
  await until('unlocked', () => locks().every((locked) => !locked))
  expect(ipc.mock.calls.filter(([name]) => name === 'browser_chat_send')).toEqual([])
})

it('matches the top origin and stops after one takeover', async () => {
  const ipc = await setup()
  await press('Vault')
  await press('Sign in with Demo')
  await shows('Sign in manually')
  expect(ipc).toHaveBeenCalledWith('browser_vault_match', { origin })
  expect(ipc.mock.calls.filter(([name]) => name === 'browser_vault_fill_login')).toEqual([
    ['browser_vault_fill_login', { credentialId: 'v', expectedOrigin: origin }]
  ])
})

it('clears masked input at submission and omits unchanged secrets during settings edits', async () => {
  const ipc = await setup(true)
  await press('Add credential')
  await fill('Name', 'Work')
  await fill('Origin', origin)
  await fill('Username', 'me')
  const input = field('Password')
  expect(input.type).toBe('password')
  await fill('Password', 'fixture')
  await press('Save credential')
  expect(input.value).toBe('')
  await until('saved', () => document.body.textContent?.includes('Work'))
  await press('Edit Work')
  expect(field('Password').value).toBe('')
  await fill('Name', 'New')
  await press('Save credential')
  expect(ipc).toHaveBeenCalledWith('browser_vault_update', expect.objectContaining({ id: 'v', password: undefined }))
  await press('Edit New')
  const cancelled = field('Password')
  await fill('Password', 'never-sent')
  await press('Cancel')
  expect(cancelled.value).toBe('')
  expect(ipc.mock.calls.filter(([name]) => name === 'browser_vault_update')).toHaveLength(1)
  await press('Remove New')
  await press('Delete credential')
  expect(ipc).toHaveBeenCalledWith('browser_vault_remove', { id: 'v' })
})

it('handles rapid consecutive browser:zoom-key events without dropping steps', async () => {
  const ipc = await setup()
  await act(async () => {
    await emit('browser:zoom-key', 1)
    await emit('browser:zoom-key', 1)
    await emit('browser:zoom-key', -1)
    await emit('browser:zoom-key', 0)
  })
  const zooms = ipc.mock.calls.filter(([name]) => name === 'browser_set_zoom').map(([, args]) => (args as { factor: number }).factor)
  expect(zooms).toEqual([1.1, 1.25, 1.1, 1])
})

it('shows how a stopped browser action ended in the page chat that started it', async () => {
  await setup()
  await press('Page chat')
  await fill('Page agent', 'bot:review')
  await fill('Question', '@mail')
  await press('Send question')
  const result = { status: 'completed', runId: 'r', actionName: 'mail', completedSteps: 1, stepCount: 1, outputs: { subject: '<b>Hi</b>' } } as unknown as ActionRunResult
  await act(async () => useApp.setState({ actionResults: { 7: [{ at: 1, result }] } }))
  expect(field('브라우저 액션 결과 mail').textContent).toContain('<b>Hi</b>')
})
