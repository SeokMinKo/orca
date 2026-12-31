import { act } from 'react'
import { emit } from '@tauri-apps/api/event'
import { beforeEach, expect, it, vi } from 'vitest'
import type { SidecarCmdPendingApproval, SidecarCmdStatus } from '@/lib/ipc'
import { decodeBase64, encodeBase64 } from '@/lib/terminal-feed'
import { useSidecarCmdEvents } from '@/lib/use-sidecar-cmd'
import { updateSettings, useApp } from '@/store/app-store'
import { button, mount, press, workspace } from '@/test-fixture'
import { until } from '@/test-setup'
import { Frame } from '../shell/Frame'

type Fake = { cols: number; rows: number; screen: string; key?: (text: string) => void; size?: (to: { cols: number; rows: number }) => void }
const terms = vi.hoisted(() => [] as Fake[])
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }))
vi.mock('@xterm/xterm', () => ({ Terminal: class implements Fake {
  options = {}
  cols = 80
  rows = 24
  screen = ''
  key?: (text: string) => void
  size?: (to: { cols: number; rows: number }) => void
  constructor() { terms.push(this) }
  write(data: string | Uint8Array, done?: () => void) {
    this.screen += typeof data === 'string' ? data : new TextDecoder().decode(data)
    done?.()
  }
  onData(handler: (text: string) => void) { this.key = handler }
  onResize(handler: (to: { cols: number; rows: number }) => void) { this.size = handler }
  reset() { this.screen = '' }
  loadAddon() {} open() {} onBinary() {} dispose() {} focus() {}
  attachCustomKeyEventHandler() {}
} }))

const base64 = (text: string): string => encodeBase64(new TextEncoder().encode(text))
const session: SidecarCmdStatus = { open: true, alive: true, sessionId: 3, pid: 9, cwd: '/w/review', shell: '/bin/zsh', shellKind: 'zsh', cols: 80, rows: 24, busy: false, pendingApprovals: [] }
const request: SidecarCmdPendingApproval = { requestId: 'r1', command: 'rm -rf build', cwd: '/tmp/elsewhere', shellKind: 'zsh', reason: 'clean the build', accessMode: 'ask',
  dangerous: true, dangerReasons: ['recursive forced delete'], outOfWorkspace: true, createdAt: 1 }

let calls: [string, unknown][]
let status: SidecarCmdStatus
let output: string
const of = (name: string) => calls.filter(([command]) => command === name).map(([, args]) => args)
const settings = () => useApp.getState().settings
const tab = (name: string) => [...document.querySelectorAll<HTMLElement>('[aria-label="Built-in sidecars"] [role=tab]')].find((node) => node.textContent === name)!
const pane = () => document.querySelector<HTMLElement>('section[aria-label="CMD"]')
const banner = () => document.querySelector<HTMLElement>('[aria-label="AI 명령 실행 승인"]')
const choose = (name: string) => act(async () => tab(name).click())
const tell = (name: string, payload: unknown) => act(() => emit(name, payload))

function Page() {
  useSidecarCmdEvents()
  return <Frame sidebar={null}>page</Frame>
}
async function open(openTab: string | null = ':cmd') {
  await mount(<Page />, (command, args) => {
    calls.push([command, args])
    if (command === 'sidecar_cmd_status' || command === 'sidecar_cmd_open') return status
    if (command === 'sidecar_cmd_close') return { ...status, open: false, alive: false, sessionId: null }
    if (command === 'sidecar_cmd_scrollback') return { sessionId: status.sessionId, alive: true, data: base64(output), seq: output.length, cols: 80, rows: 24 }
    if (command === 'sidecar_cmd_pending_approvals') return status.pendingApprovals
    if (command === 'sidecar_list' || command === 'bots_list' || command === 'items_list') return []
  })
  if (openTab) await act(async () => updateSettings({ sidecarOpen: true, sidecarTab: openTab }))
  if (openTab === ':cmd') await until('the terminal', () => terms.at(-1)?.screen === output)
}

beforeEach(() => {
  calls = []
  terms.length = 0
  status = session
  output = '$ history\r\n'
})

it('is a tab with an icon that joins the living session, and leaves it alone when another tab shows', async () => {
  await open()
  expect(tab('CMD').querySelector('svg')).not.toBeNull()
  expect(of('sidecar_cmd_open')).toEqual([{ cwd: workspace, cols: 80, rows: 24 }])
  expect(pane()!.textContent).toContain('zsh')
  expect(pane()!.textContent).toContain('/w/review')
  await choose('Bot Items')
  expect(pane()).toBeNull()
  output = '$ history\r\nmore\r\n'
  await choose('CMD')
  await until('the history', () => terms.at(-1)!.screen === output)
  await act(async () => updateSettings({ sidecarOpen: false }))
  expect(terms).toHaveLength(2)
  expect(of('sidecar_cmd_close')).toEqual([])
})

it('draws output once and in order, sends keys as base64, and tells the size', async () => {
  await open()
  const term = terms[0]
  const seq = output.length
  // Already in the history, then new, then of another session.
  await tell('sidecar_cmd:data', { sessionId: 3, data: base64('old'), seq })
  await tell('sidecar_cmd:data', { sessionId: 3, data: base64('new'), seq: seq + 3 })
  expect(term.screen).toBe('$ history\r\nnew')
  await act(async () => term.key!('ls 한\r'))
  expect(new TextDecoder().decode(decodeBase64((of('sidecar_cmd_write')[0] as { data: string }).data))).toBe('ls 한\r')
  await act(async () => term.size!({ cols: 60, rows: 20 }))
  expect(of('sidecar_cmd_resize')).toEqual([{ cols: 60, rows: 20 }])
})

it('goes over to the session that took the place of an ended one', async () => {
  await open()
  await tell('sidecar_cmd:exit', { sessionId: 3, exitCode: 0, signal: null })
  expect(terms[0].screen).toContain('0')
  await act(async () => terms[0].key!('x'))
  expect(of('sidecar_cmd_write')).toEqual([])
  status = { ...session, sessionId: 4 }
  output = '$ second\r\n'
  await tell('sidecar_cmd:state', status)
  await until('the new session', () => terms[0].screen === output)
  await tell('sidecar_cmd:data', { sessionId: 4, data: base64('ok'), seq: output.length + 2 })
  expect(terms[0].screen).toBe('$ second\r\nok')
  expect(of('sidecar_cmd_open')).toHaveLength(1)
})

it('closes and restarts only by its own buttons', async () => {
  await open()
  await press('세션 다시 시작', pane()!)
  expect(of('sidecar_cmd_close')).toHaveLength(1)
  await until('a new session', () => of('sidecar_cmd_open').length === 2)
  await press('세션 닫기', pane()!)
  expect(of('sidecar_cmd_close')).toHaveLength(2)
  expect(of('sidecar_cmd_open')).toHaveLength(2)
  expect(pane()!.textContent).toContain('세션 종료됨')
  expect(button('세션 닫기', pane()!).disabled).toBe(true)
})

it('opens itself when an agent runs something, and says what runs', async () => {
  await open(null)
  await act(async () => updateSettings({ sidecarOpen: false, sidecarTab: ':files' }))
  await tell('sidecar_cmd:reveal', { reason: 'exec', command: 'npm test', requestId: 'r0' })
  expect(settings()).toMatchObject({ sidecarOpen: true, sidecarTab: ':cmd' })
  await until('the pane', pane)
  await tell('sidecar_cmd:activity', { sessionId: 3, kind: 'exec_started', requestId: 'r0', command: 'npm test', cwd: workspace, shellKind: 'zsh', accessMode: 'edit' })
  expect(pane()!.textContent).toContain('AI 실행 중...')
  expect(pane()!.textContent).toContain('npm test')
  await tell('sidecar_cmd:activity', { sessionId: 3, kind: 'exec_completed', requestId: 'r0', command: 'npm test', cwd: workspace, shellKind: 'zsh', accessMode: 'edit', exitCode: 0 })
  expect(pane()!.textContent).not.toContain('AI 실행 중...')
})

it('opens itself for an approval, shows what would run and why it is dangerous, and approves with one press', async () => {
  await open(null)
  await tell('sidecar_cmd:approval-needed', request)
  expect(settings()).toMatchObject({ sidecarOpen: true, sidecarTab: ':cmd' })
  const shown = await until('the banner', banner)
  expect(shown.querySelector('pre')!.textContent).toBe('rm -rf build')
  for (const text of ['/tmp/elsewhere', 'clean the build', 'Ask', '위험 명령', 'recursive forced delete', '작업 폴더 밖']) expect(shown.textContent).toContain(text)
  // It neither takes the focus nor hides the page of the browser.
  expect(shown.contains(document.activeElement)).toBe(false)
  expect(shown.closest('[role=dialog], [role=alertdialog], [role=menu]')).toBeNull()
  expect(button('실행 승인', shown).className).toContain('focus-visible:')
  await press('실행 승인', shown)
  expect(of('sidecar_cmd_approve')).toEqual([{ requestId: 'r1' }])
  await tell('sidecar_cmd:approval-resolved', { requestId: 'r1', status: 'approved' })
  expect(banner()).toBeNull()
})

it('rejects with one press, and tells of a waiting request on the tab while another shows', async () => {
  await open(null)
  await tell('sidecar_cmd:approval-needed', { ...request, dangerous: false, dangerReasons: [], outOfWorkspace: false })
  const shown = await until('the banner', banner)
  expect(shown.textContent).not.toContain('위험 명령')
  await choose('Bot Items')
  expect(tab('CMD승인 대기')).toBeTruthy()
  await choose('CMD승인 대기')
  await press('거절', (await until('the banner', banner)))
  expect(of('sidecar_cmd_reject')).toEqual([{ requestId: 'r1' }])
  expect(of('sidecar_cmd_approve')).toEqual([])
})

it('finds a request that was waiting before the window was there', async () => {
  status = { ...session, pendingApprovals: [request] }
  await open(null)
  await until('the banner', banner)
  expect(settings()).toMatchObject({ sidecarOpen: true, sidecarTab: ':cmd' })
})
