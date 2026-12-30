import { emit } from '@tauri-apps/api/event'
import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BrowserState } from '@/lib/browser'
import { button, fill, mount, press, type } from '@/test-fixture'
import { shows, until } from '@/test-setup'
import { bootstrap, goTo, setBrowserWidth, updateSettings, useApp } from '@/store/app-store'
import { Frame } from '../shell/Frame'

const url = 'https://example.com/'
const live: BrowserState = { open: true, visible: true, url, title: 'Demo', loading: false, canStop: false, canGoBack: true, canGoForward: true,
  pickerEnabled: false, blockedReason: null, annotationCount: 0, rpcReady: true, zoomFactor: 1 }
const slot = () => document.querySelector<HTMLElement>('[aria-label="Browser viewport"]')
const field = (label: string) => document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)
const alertdialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]')
const MAXIMIZE = 'Maximize or restore browser  Ctrl+Shift+M'

beforeEach(() => localStorage.clear())
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

async function setup(first: Partial<BrowserState> = {}, answers: Record<string, unknown> = {}) {
  let state: BrowserState = { ...live, ...first }
  const ipc = vi.fn((name: string, args: unknown): unknown => {
    if (name in answers) return typeof answers[name] === 'function' ? (answers[name] as (args: unknown) => unknown)(args) : answers[name]
    switch (name) {
      case 'sidecar_list': case 'fs_list': case 'bots_list': case 'agents_list': case 'browser_bookmarks_list': case 'browser_vault_match': case 'interrupted_list': return []
      case 'browser_status': case 'browser_reload': case 'browser_stop': case 'browser_back': case 'browser_forward': return state
      case 'browser_navigate': return state = { ...state, loadError: null }
      case 'browser_open': return state = { ...state, open: true }
      case 'browser_close': return state = { ...state, open: false }
      case 'browser_preferences': return { bookmarks_bar_visible: false, chat_panel_width: null, default_chat_agent: null, zoom_by_origin: {} }
      case 'browser_annotations_list': return { untrusted_web_content: { content: { annotations: [] } } }
      case 'browser_find': return { query: (args as { query: string }).query, total: 3, current: 1 }
    }
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(10, 20, 700, 400))
  await mount(<Frame sidebar={<p>Side</p>}><textarea aria-label="Main draft" /></Frame>, ipc)
  await act(async () => updateSettings({ sidecarOpen: true, sidecarTab: ':browser' }))
  await until('the browser', () => slot() && !button('Close browser').disabled && field('Browser address')?.value)
  const count = (name: string) => ipc.mock.calls.filter(([command]) => command === name).length
  const push = (next: Partial<BrowserState>) => act(async () => emit('browser:state', state = { ...state, ...next }))
  return { ipc, count, push }
}

it('hides the page on a tab, dock or page change and shows the same one again, but never closes it', async () => {
  const { ipc, count } = await setup({ activeRecording: true })
  const leave = [
    [() => updateSettings({ sidecarTab: ':files' }), () => updateSettings({ sidecarTab: ':browser' })],
    [() => updateSettings({ sidecarOpen: false }), () => updateSettings({ sidecarOpen: true })]
  ]
  for (const [i, [away, back]] of leave.entries()) {
    await act(async () => away())
    await until('hidden', () => !slot() && count('browser_hide') === i + 1)
    const shown = ipc.mock.calls.length
    await act(async () => back())
    const since = () => ipc.mock.calls.slice(shown)
    await until('shown again', () => since().some(([name, args]) => name === 'browser_set_visible' && (args as { visible: boolean }).visible))
    expect(since().find(([name]) => name === 'browser_set_bounds')?.[1]).toMatchObject({ width: 700, height: 400 })
  }
  expect([count('browser_close'), count('browser_open')]).toEqual([0, 0])
})

it.each(['activeRecording', 'activeReplay'])('asks before the close button ends what %s says is running', async (running) => {
  const { count } = await setup({ [running]: true })
  await press('Close browser')
  expect([!!alertdialog(), count('browser_close')]).toEqual([true, 0])
  await press('계속 사용', alertdialog()!)
  expect([alertdialog(), count('browser_close'), !!slot()]).toEqual([null, 0, true])
  await press('Close browser')
  await press('중단하고 닫기', alertdialog()!)
  await until('closed', () => !slot() && count('browser_close') === 1)
  expect(count('browser_hide')).toBe(0)
})

it('closes at once when nothing is running, and opens the last page again', async () => {
  const { ipc, count } = await setup()
  await press('Close browser')
  await until('closed', () => !slot() && count('browser_close') === 1)
  expect([alertdialog(), count('browser_hide')]).toEqual([null, 0])
  await act(async () => updateSettings({ sidecarOpen: true, sidecarTab: ':browser' }))
  await until('open again', () => count('browser_open') === 1)
  expect(ipc).toHaveBeenCalledWith('browser_open', { url: undefined })
})

it('asks also when only the recorder itself said that it records', async () => {
  const { count } = await setup()
  await act(async () => emit('browser:recorder-state', { status: 'paused', pickingExtract: false, steps: [], stepCount: 1, allowedOrigins: [], lastStepPreview: null, warnings: [] }))
  await press('Close browser')
  expect([!!alertdialog(), count('browser_close')]).toEqual([true, 0])
})

it('maximizes over the sidebar and the page and restores them without touching the native page', async () => {
  const { count } = await setup()
  await fill('Main draft', 'kept')
  const [view, main] = [slot(), document.querySelector('main')!]
  const side = document.querySelector('aside[aria-label="Workspaces"]')!
  const dock = document.querySelector<HTMLElement>('aside[aria-label="Sidecar"]')!
  const width = dock.style.width
  await press(MAXIMIZE)
  expect(button(MAXIMIZE).getAttribute('aria-pressed')).toBe('true')
  expect([main.hidden, !!side.closest('[hidden]'), dock.style.flex, field('Resize sidecar')]).toEqual([true, true, '1 1 0%', null])
  expect(slot()).toBe(view)
  await type('M', { ctrlKey: true, shiftKey: true }, document.body)
  expect([main.hidden, side.closest('[hidden]'), dock.style.width]).toEqual([false, null, width])
  expect([slot() === view, field('Main draft')?.value]).toEqual([true, 'kept'])
  expect(['browser_close', 'browser_hide', 'browser_open', 'browser_show'].map(count)).toEqual([0, 0, 0, 0])
  await act(async () => emit('browser:shortcut', { action: 'toggle_maximize', handled: false }))
  expect(main.hidden).toBe(true)
  // What opens a page wants it seen.
  await act(async () => goTo({ page: 'workspaces' }))
  expect(main.hidden).toBe(false)
})

it('lets the dock of the browser grow past 560px and keeps its width apart from the other tabs', async () => {
  vi.stubGlobal('innerWidth', 1600)
  const { ipc } = await setup()
  const handle = () => field('Resize sidecar')!
  expect([handle().getAttribute('aria-valuenow'), handle().getAttribute('aria-valuemax')]).toEqual(['640', '1280'])
  for (let i = 0; i < 5; i++) await type('ArrowLeft', {}, handle())
  expect(handle().getAttribute('aria-valuenow')).toBe('720')
  expect(useApp.getState().settings.sidecarWidth).toBe(340)
  await until('saved width', () => ipc.mock.calls.some(([name, args]) =>
    name === 'browser_preferences_save' && (args as { prefs: { browser_dock_width?: number } }).prefs.browser_dock_width === 720))
  await act(async () => updateSettings({ sidecarTab: ':files' }))
  expect([handle().getAttribute('aria-valuenow'), handle().getAttribute('aria-valuemax')]).toEqual(['340', '560'])
  setBrowserWidth(9999)
  expect(useApp.getState().browserWidth).toBe(1280)
  setBrowserWidth(1)
  expect(useApp.getState().browserWidth).toBe(320)
})

it('takes the width the core kept when this window has none', async () => {
  vi.stubGlobal('innerWidth', 1600)
  await setup({}, { browser_preferences: { bookmarks_bar_visible: false, chat_panel_width: null, default_chat_agent: null, zoom_by_origin: {}, browser_dock_width: 900 } })
  await until('kept width', () => field('Resize sidecar')?.getAttribute('aria-valuenow') === '900')
})

it('keeps the browser tab over a restart, so its last page comes back', async () => {
  await mount(<div />, (name) => name === 'bootstrap'
    ? { settings: { sidecarOpen: true, sidecarTab: ':browser' }, dataDir: '', version: '' } : null)
  await act(() => bootstrap(false))
  expect(useApp.getState().settings).toMatchObject({ sidecarOpen: true, sidecarTab: ':browser' })
})

it('runs the shortcuts of the page once and leaves handled ones and zoom alone', async () => {
  const { count } = await setup()
  const send = (action: string, handled = false) => act(async () => emit('browser:shortcut', { action, handled }))
  await send('focus_address')
  expect(document.activeElement).toBe(field('Browser address'))
  for (const action of ['reload', 'back', 'forward']) await send(action, true)
  for (const action of ['zoom_in', 'zoom_out', 'zoom_reset']) await send(action)
  expect(['browser_reload', 'browser_back', 'browser_forward', 'browser_set_zoom'].map(count)).toEqual([0, 0, 0, 0])
  for (const [key, command] of [['r', 'browser_reload'], ['[', 'browser_back'], [']', 'browser_forward']] as const) {
    await type(key, { ctrlKey: true }, field('Browser address')!)
    expect(count(command)).toBe(1)
    await type(key, { ctrlKey: true }, field('Main draft')!)
    expect(count(command)).toBe(1)
  }
})

it('opens the find bar of the page only for keys that belong to the page', async () => {
  const { ipc } = await setup()
  const bar = () => document.querySelector('[role="search"][aria-label="페이지 내 찾기"]')
  await type('f', { ctrlKey: true }, field('Main draft')!)
  await type('f', { ctrlKey: true }, document.body)
  expect(bar()).toBeNull()
  // WebKit focuses no button on a click, so the last click tells whose the key is.
  await act(async () => { button('Reload').dispatchEvent(new Event('pointerdown', { bubbles: true })) })
  await type('f', { ctrlKey: true }, document.body)
  expect(document.activeElement).toBe(field('페이지에서 찾기'))
  await fill('페이지에서 찾기', 'demo')
  await until('a count', () => bar()?.textContent?.includes('1 / 3'))
  expect(bar()!.querySelector('.tabular-nums')).toBeTruthy()
  await type('Enter')
  await type('Enter', { shiftKey: true })
  const finds = () => ipc.mock.calls.filter(([name]) => name === 'browser_find').map(([, args]) => args)
  expect(finds()).toEqual([
    { query: 'demo', direction: 'next', clear: false }, { query: 'demo', direction: 'next', clear: false }, { query: 'demo', direction: 'prev', clear: false }
  ])
  await type('Escape')
  expect([bar(), finds().at(-1)]).toEqual([null, { query: '', direction: 'next', clear: true }])
  await act(async () => emit('browser:shortcut', { action: 'find', handled: false }))
  expect(document.activeElement).toBe(field('페이지에서 찾기'))
})

it('leaves the find key to the chat beside the page', async () => {
  await setup()
  await press('Page chat')
  const chat = await until('page chat', () => document.querySelector('section[aria-label="Page chat"]'))
  await type('f', { ctrlKey: true }, chat)
  expect(document.querySelector('[aria-label="페이지 내 찾기"]')).toBeNull()
})

it('stops a loading page and offers another try over a page that failed', async () => {
  const { ipc, count, push } = await setup({ loading: true, canStop: true })
  expect(() => button('Reload')).toThrow()
  await press('Stop loading')
  expect(count('browser_stop')).toBe(1)
  const failed = 'https://example.com/down'
  await push({ loading: false, canStop: false, loadError: { code: -1004, domain: 'NSURLErrorDomain', message: 'Could not connect', url: failed } })
  await shows('Could not connect', slot()!)
  await shows(failed, slot()!)
  const visibility = () => ipc.mock.calls.filter(([name]) => name === 'browser_set_visible').at(-1)?.[1]
  expect(visibility()).toEqual({ visible: false })
  await press('다시 시도', slot()!)
  expect(ipc).toHaveBeenCalledWith('browser_navigate', { url: failed })
  await until('the page again', () => (visibility() as { visible: boolean }).visible && !slot()!.textContent)
})

it('says why a page was blocked or a permission denied until the notice is dismissed', async () => {
  const { count, push } = await setup()
  await push({ blockedReason: 'file: is not allowed' })
  await shows('file: is not allowed')
  await push({ blockedReason: null, permissionNotice: { kind: 'camera', origin: url, message: 'Camera is off' } })
  await shows('Camera is off')
  await press('권한 안내 닫기')
  expect(count('browser_notice_clear')).toBe(1)
  await push({ permissionNotice: null })
  await act(async () => emit('browser:permission-denied', { kind: 'microphone', origin: url, message: 'Microphone is off' }))
  await shows('Microphone is off')
})

it('warns about a session that is not kept until that is dismissed', async () => {
  await setup({ incognito: true })
  await shows('macOS 14 미만 환경에서는 세션·쿠키가 저장되지 않습니다')
  await press('세션 안내 닫기')
  expect(document.body.textContent).not.toContain('macOS 14 미만')
})

it('answers the dialogs of a page as the user does', async () => {
  const { ipc, push } = await setup()
  const dialog = { id: 'a', kind: 'prompt' as const, message: '<b>Name?</b>', defaultText: 'Kim', origin: 'https://example.com' }
  await act(async () => emit('browser:dialog-requested', dialog))
  expect(alertdialog()!.textContent).toContain('<b>Name?</b>')
  expect(alertdialog()!.textContent).toContain('https://example.com')
  await fill('응답 입력', 'Lee')
  await press('확인', alertdialog()!)
  await push({ pendingDialog: { ...dialog, id: 'b', kind: 'confirm' } })
  await press('취소', alertdialog()!)
  await push({ pendingDialog: { ...dialog, id: 'c', kind: 'alert' } })
  expect(() => button('취소', alertdialog()!)).toThrow()
  await press('확인', alertdialog()!)
  expect(alertdialog()).toBeNull()
  expect(ipc.mock.calls.filter(([name]) => name === 'browser_dialog_respond').map(([, args]) => args)).toEqual([
    { id: 'a', accepted: true, promptText: 'Lee' }, { id: 'b', accepted: false, promptText: undefined }, { id: 'c', accepted: true, promptText: undefined }
  ])
})

it('downloads only what the user confirms and tells how it ended', async () => {
  const { ipc, push } = await setup()
  const download = { id: 'd', filename: 'report.pdf', url: url + 'report.pdf', origin: 'https://example.com', totalBytes: 3 * 1024 * 1024 }
  await act(async () => emit('browser:download-requested', download))
  for (const text of ['report.pdf', 'https://example.com', '3.0 MB']) expect(alertdialog()!.textContent).toContain(text)
  await press('취소', alertdialog()!)
  await push({ pendingDownload: { ...download, id: 'e', totalBytes: null } })
  expect(alertdialog()!.textContent).toContain('크기 알 수 없음')
  await press('저장', alertdialog()!)
  expect(ipc.mock.calls.filter(([name]) => name === 'browser_download_respond').map(([, args]) => args)).toEqual([{ id: 'd', allow: false }, { id: 'e', allow: true }])
  await push({ pendingDownload: null })
  const finish = (status: string, more = {}) => act(async () => emit('browser:download-finished', { id: 'e', filename: 'report.pdf', status, path: null, error: null, ...more }))
  await finish('completed', { path: '/tmp/report.pdf' })
  await shows('/tmp/report.pdf')
  await finish('blocked', { error: 'Unsafe file type' })
  await shows('Unsafe file type')
  await press('다운로드 안내 닫기')
  expect(document.body.textContent).not.toContain('Unsafe file type')
})

it('copies the address and opens it in the browser of the system', async () => {
  const { count } = await setup()
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  await press('Copy page URL')
  expect(writeText).toHaveBeenCalledWith(url)
  await until('feedback', () => button('Page URL copied'))
  await press('Open in default browser')
  expect(count('browser_open_external')).toBe(1)
})

it('clears open state before closing and ignores close-race errors from in-flight viewport and annotation calls', async () => {
  type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void }
  const defer = <T,>(): Deferred<T> => {
    let resolve!: (value: T) => void
    let reject!: (error: Error) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }

  let boundsReq = defer<void>()
  let visibleReq = defer<void>()
  let annotationsReq = defer<unknown>()
  let closeReq = defer<BrowserState>()
  let resolveBoundsImmediately = false

  const { ipc, count, push } = await setup({}, {
    browser_set_bounds: () => (resolveBoundsImmediately ? Promise.resolve() : (boundsReq = defer<void>()).promise),
    browser_set_visible: () => (visibleReq = defer<void>()).promise,
    browser_annotations_list: () => (annotationsReq = defer<unknown>()).promise,
    browser_close: () => (closeReq = defer<BrowserState>()).promise
  })

  await until('in-flight viewport and comments calls', () => count('browser_set_bounds') === 1 && count('browser_annotations_list') === 1)
  expect(button('Reload').disabled).toBe(false)

  await press('Close browser')
  expect(count('browser_close')).toBe(1)
  // State becomes closed immediately before browser_close resolves so children stop issuing commands.
  expect(button('Reload').disabled).toBe(true)
  expect(button('Pick element').disabled).toBe(true)

  const beforeStaleEvent = {
    bounds: count('browser_set_bounds'),
    visible: count('browser_set_visible'),
    annotations: count('browser_annotations_list')
  }
  await push({ open: true })
  expect(button('Reload').disabled).toBe(true)
  expect({
    bounds: count('browser_set_bounds'),
    visible: count('browser_set_visible'),
    annotations: count('browser_annotations_list')
  }).toEqual(beforeStaleEvent)

  await act(async () => {
    boundsReq.reject(Error('Browser is closed'))
    annotationsReq.reject(Error('Browser is closed'))
    await Promise.resolve()
  })
  expect(document.body.textContent).not.toContain('Browser is closed')

  await act(async () => {
    closeReq.resolve({ ...live, open: false })
    await closeReq.promise
  })
  await until('closed cleanly', () => !slot())

  // Reopen with setBounds completing so setVisible is in flight when Close browser is clicked.
  resolveBoundsImmediately = true
  await act(async () => updateSettings({ sidecarOpen: true, sidecarTab: ':browser' }))
  await until('in-flight setVisible', () => slot() && count('browser_set_visible') >= 1 && !button('Reload').disabled)

  await press('Close browser')
  expect(button('Reload').disabled).toBe(true)
  await act(async () => {
    visibleReq.reject(Error('Browser is closed'))
    await Promise.resolve()
  })
  expect(document.body.textContent).not.toContain('Browser is closed')
  await act(async () => {
    closeReq.resolve({ ...live, open: false })
    await closeReq.promise
  })
  await until('closed second time cleanly', () => !slot())

  const uiFailedLogs = ipc.mock.calls.filter(
    ([name, args]) => name === 'log_event' && (args as { event?: string })?.event === 'browser_ui_failed'
  )
  expect(uiFailedLogs).toEqual([])
  expect(count('browser_hide')).toBe(0)
})
