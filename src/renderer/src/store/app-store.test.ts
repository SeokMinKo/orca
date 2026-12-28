import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mockIPC } from '@tauri-apps/api/mocks'
import type { Agent } from '@/lib/ipc'
import {
  DEFAULT_SETTINGS,
  preferredAgent,
  readSettings,
  refreshAgents,
  refreshRepos,
  updateSettings,
  useApp
} from './app-store'

beforeEach(() => useApp.setState({ settings: DEFAULT_SETTINGS, repos: null }))

describe('settings', () => {
  it('preserves the two-stage ask mode across restart', () => expect(readSettings({ mode: 'ask' }).mode).toBe('ask'))
  it('never starts new chats with full access', () => {
    expect(readSettings({ mode: 'full' }).mode).toBe('read')
    expect(readSettings({}).mode).toBe('read')
  })
  it('replaces unknown and out-of-range values', () => {
    expect(
      readSettings({ theme: 'neon', page: 'phone', tab: 'files', terminalFontSize: 900, sidebarWidth: 'x' })
    ).toEqual({ ...DEFAULT_SETTINGS, tab: 'files', terminalFontSize: 24 })
  })

  it('saves once after a burst of changes', async () => {
    vi.useFakeTimers()
    const saved: unknown[] = []
    mockIPC((command, args) => {
      if (command === 'settings_save') {
        saved.push(args)
      }
    })
    updateSettings({ theme: 'dark' })
    updateSettings({ terminalFontSize: 15 })
    await vi.runAllTimersAsync()
    vi.useRealTimers()
    expect(saved).toEqual([{ settings: { ...DEFAULT_SETTINGS, theme: 'dark', terminalFontSize: 15 } }])
  })
})

it('runs once more when a refresh is asked for during another', async () => {
  let calls = 0
  mockIPC((command) => (command === 'repos_list' ? (calls++, []) : null))
  await Promise.all([refreshRepos(), refreshRepos(), refreshRepos()])
  expect(calls).toBe(2)
})

it('prefers the chosen agent only while it is installed', () => {
  const agent = (id: string, path: string | null): Agent => ({
    id, path, name: id, command: id, args: [], version: null, custom: false, mcp: { stdio: false, http: false, sse: false, allowTools: false }
  })
  const agents = [agent('claude', null), agent('codex', '/bin/codex'), agent('gemini', '/bin/gemini')]
  expect(preferredAgent(agents, 'gemini')?.id).toBe('gemini')
  expect(preferredAgent(agents, 'claude')?.id).toBe('codex')
  expect(preferredAgent([], 'claude')).toBeUndefined()
})

it('keeps the agents of the latest look when an older one answers last', async () => {
  const waiting: ((agents: unknown) => void)[] = []
  mockIPC((command) => (command === 'agents_list' ? new Promise((resolve) => waiting.push(resolve)) : null))
  const looks = [refreshAgents(), refreshAgents()]
  await vi.waitFor(() => expect(waiting).toHaveLength(2))
  waiting[1]([{ id: 'new' }])
  waiting[0]([{ id: 'old' }])
  await Promise.all(looks)
  expect(useApp.getState().agents).toEqual([{ id: 'new' }])
})
