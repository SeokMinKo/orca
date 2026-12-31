import { emit } from '@tauri-apps/api/event'
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { shows, until } from '@/test-setup'
import { updateSettings } from '@/store/app-store'
import { fill, mount, press } from '@/test-fixture'
import { SidecarContent } from './SidecarContent'
import { SidecarDock } from './SidecarDock'
import { panelSource } from './SidecarPanelFrame'
import { SidecarWindowApp } from './SidecarWindowApp'
import { SidecarPluginSettings } from '../settings/SidecarPluginSettings'
import { Frame } from '../shell/Frame'

const sha256 = 'a'.repeat(64)
const permissions = { exec: true, network: false, envAllow: ['STATUS_TOKEN'], askBot: true, openUrl: true, actions: ['reset', 'docs', 'ask'] }
const actions = [
  { id: 'reset', kind: 'run_action', label: 'Reset' },
  { id: 'docs', kind: 'open_url', label: 'Runbook' },
  { id: 'ask', kind: 'ask_bot', label: 'Explain' }
] as const
const panel = { id: 'clock', title: 'Clock', icon: 'layout-dashboard', mode: 'panel' as const, schemaVersion: 2, dataFile: 'data.json',
  enabled: true, order: 1, needsTrust: true, reason: 'approved', trusted: true, sha256, refresh: {}, botSlug: 'review', permissions, actions: [...actions] }
const cards = { ...panel, id: 'cards', title: 'Services', icon: 'gauge', mode: 'cards' as const, order: 2 }
const hidden = { ...panel, id: 'hidden', title: 'Hidden plugin', enabled: false, order: 0 }
const broken = { ...cards, id: 'broken', title: 'Broken', problem: 'Malformed manifest', enabled: false, version: '1.2.3', author: 'Ada' }
const changed = { ...panel, reason: 'changed', trusted: false }
const html = '<!doctype html><p>Local</p>'
const content = { mode: 'cards', cards: { search: true, filters: true, metrics: [{ label: 'Uptime', value: 99 }], actions: ['docs', 'ask'],
  sections: [{ title: 'Processes', items: [{ title: 'Apple', tags: ['Fruit'], fields: [{ label: 'P95', value: 4 }], actions: ['reset'] },
    { title: 'Tomato', tags: ['Vegetable'] }] }, { title: 'History', collapsed: true,
    table: { columns: ['Service'], rows: [['Past deploy']] }, items: [] }] } }
const windowState = { visible: true, edge: 'right', tab: 'clock' }
const frame = () => document.querySelector('iframe')
const panelReady = () => until('sidecar panel', frame)
const tabs = () => [...document.querySelectorAll('[role=tablist][aria-label=Sidecars] [role=tab]')].map((tab) => tab.textContent)
const body = () => document.body.textContent
const result = (id: string) => id === 'docs' ? { kind: 'open_url', url: 'https://example.com/' }
  : id === 'ask' ? { kind: 'ask_bot', bot: 'review', prompt: 'Explain this' } : { kind: 'run_action', output: 'Reset done' }

function backend(plugins: unknown[] = [cards, hidden, panel], override?: (name: string, args: Record<string, unknown>) => unknown) {
  return vi.fn((name: string, raw: unknown) => {
    const args = (raw ?? {}) as Record<string, unknown>
    return override?.(name, args) ?? ({
      sidecar_list: plugins, sidecar_window_state: windowState,
      sidecar_panel: { id: args.id, sha256, protocol: 'orca-sidecar-panel/v1', html },
      sidecar_read: args.id === 'cards' ? content : { mode: 'panel', data: { items: [] } },
      sidecar_run_action: result(String(args.actionId)), sidecar_trust: { ...changed, filesCount: 4, files: ['sidecar.json'] },
      sidecar_validate: { valid: true }, sidecar_context: { mode: 'panel', data: { items: [] } }
    } as Record<string, unknown>)[name]
  })
}

afterEach(() => vi.restoreAllMocks())

it('manages installed packages, reviews the tree and reports malformed packages', async () => {
  const ipc = backend([changed, cards, { ...hidden, order: 3 }, broken], (name, args) => name === 'sidecar_pick'
    ? (args.kind === 'folder' ? '/packages/clock' : '/packages/clock.zip') : undefined)
  await mount(<SidecarPluginSettings />, ipc)
  expect(body()).toContain('Ada')
  expect(body()).toContain('1.2.3')
  expect(body()).toContain('Malformed manifest')
  expect(document.querySelector('[data-sidecar-icon="layout-dashboard"] svg')).not.toBeNull()
  await press('Disable Clock')
  expect(ipc).toHaveBeenCalledWith('sidecar_set_enabled', { id: 'clock', enabled: false })
  await press('Enable Hidden plugin')
  expect(ipc).toHaveBeenCalledWith('sidecar_set_enabled', { id: 'hidden', enabled: true })
  await press('Move Services up')
  expect(ipc).toHaveBeenCalledWith('sidecar_reorder', { ids: ['cards', 'clock', 'hidden'] })
  await press('Import Folder')
  await press('Import ZIP')
  expect(ipc).toHaveBeenCalledWith('sidecar_install', { sourcePath: '/packages/clock' })
  expect(ipc).toHaveBeenCalledWith('sidecar_install', { sourcePath: '/packages/clock.zip' })
  await fill('Package path', '/packages/manual.zip')
  await press('Import Path')
  expect(ipc).toHaveBeenCalledWith('sidecar_install', { sourcePath: '/packages/manual.zip' })
  await press('Review Clock')
  expect(body()).toContain(sha256)
  expect(body()).toContain('STATUS_TOKEN')
  expect(body()).toContain('4 files')
  await press('Approve Package')
  expect(ipc).toHaveBeenCalledWith('sidecar_trust', { id: 'clock', approve: sha256 })
  await press('Remove Services')
  await press('Remove Package')
  expect(ipc).toHaveBeenCalledWith('sidecar_remove', { id: 'cards' })
})

it('sorts enabled Dock tabs and destroys the panel after switching or closing', async () => {
  await mount(<Frame sidebar={null}>Workspace</Frame>, backend())
  await act(async () => updateSettings({ sidecarOpen: true, statusBar: false }))
  await panelReady()
  expect(tabs().slice(0, 2)).toEqual(['Clock', 'Services'])
  expect(tabs()).not.toContain('Hidden plugin')
  expect(document.querySelectorAll('iframe')).toHaveLength(1)
  await press('Services')
  expect(frame()).toBeNull()
  await shows('Uptime')
  await press('Clock')
  await panelReady()
  expect(document.querySelectorAll('iframe')).toHaveLength(1)
  const hide = document.querySelector<HTMLButtonElement>('button[aria-label^="Hide sidecar"]')!
  await act(async () => hide.click())
  expect(document.querySelector('aside[aria-label="Sidecar"]')).toBeNull()
  expect(frame()).toBeNull()
})

it('uses a native label and reports a failed window action inline', async () => {
  const ipc = backend([panel], (name) => name === 'sidecar_window_set' ? Promise.reject('Window service unavailable') : undefined)
  await mount(<SidecarWindowApp />, ipc)
  await panelReady()
  const close = document.querySelector('button[aria-label="Close sidecar window"]')
  expect(close?.getAttribute('title')).toBe('Close sidecar window')
  await press('Close sidecar window')
  const alert = document.querySelector('[role="alert"]')
  expect(alert?.textContent).toContain('Window service unavailable')
  expect(frame()).not.toBeNull()
  await press('Dismiss sidecar error')
  expect(document.querySelector('[role="alert"]')).toBeNull()
})

it('destroys the panel when the independent window closes', async () => {
  const remove = vi.spyOn(window, 'removeEventListener')
  await mount(<SidecarWindowApp />, backend())
  await panelReady()
  expect(tabs()).toEqual(['Clock', 'Services'])
  expect(frame()).not.toBeNull()
  await press('Close sidecar window')
  expect(frame()).toBeNull()
  expect(remove).toHaveBeenCalledWith('message', expect.any(Function))
})

it('unmounts the previous panel on a disable event and removes its listener', async () => {
  let list = [panel, cards]
  const remove = vi.spyOn(window, 'removeEventListener')
  const ipc = backend([], (name) => name === 'sidecar_list' ? list : undefined)
  await mount(<SidecarDock />, ipc)
  await panelReady()
  expect(tabs()).toEqual(['Clock', 'Services'])
  expect([...document.querySelectorAll('[aria-label="Built-in sidecars"] [role=tab]')].map((tab) => tab.textContent)).toContain('Files')
  list = [{ ...panel, enabled: false }, cards]
  await act(() => emit('sidecar://changed', { ids: [], all: true, disabled: 'clock' }))
  expect(tabs()).not.toContain('Clock')
  expect(frame()).toBeNull()
  expect(remove).toHaveBeenCalledWith('message', expect.any(Function))
  await shows('Uptime')
})

it('withdraws an interactive frame on an asset event while the updated hash loads', async () => {
  let list: unknown = [panel, cards]
  const ipc = backend([], (name) => name === 'sidecar_list' ? list : undefined)
  await mount(<SidecarDock />, ipc)
  await panelReady()
  let finish!: (value: unknown) => void
  list = new Promise((resolve) => { finish = resolve })
  await act(() => emit('sidecar://changed', { ids: ['clock'], all: false, invalidated: ['clock'] }))
  expect(frame()).toBeNull()
  await act(async () => finish([changed, cards]))
  expect(frame()).toBeNull()
  await shows('Review Package')
})

it('binds only loader-produced script markers to the Tauri asset nonce', () => {
  const document = '<script data-orca-panel-script>allowed</script><script>other</script>'
  expect(panelSource(document, '12345')).toBe('<script nonce="12345" data-orca-panel-script>allowed</script><script>other</script>')
  expect(panelSource(document, 'unexpanded-token')).toBe(document)
})

it.each(['unapproved', 'changed'])('never mounts a %s panel', async (reason) => {
  const ipc = backend()
  await mount(<SidecarContent sidecar={{ ...changed, reason }} onChanged={() => {}} />, ipc)
  expect(frame()).toBeNull()
  await shows('Review Package')
  expect(ipc).not.toHaveBeenCalledWith('sidecar_panel', expect.anything())
})

it('renders cards v2, filters the visible data and dispatches declared actions', async () => {
  const ipc = backend()
  await mount(<SidecarContent sidecar={cards} onChanged={() => {}} />, ipc)
  await shows('Uptime')
  expect(body()).toContain('P95')
  expect(body()).not.toContain('Past deploy')
  await press('History')
  expect(body()).toContain('Past deploy')
  await fill('Search cards', 'toma')
  expect(body()).toContain('Tomato')
  expect(body()).not.toContain('Apple')
  await fill('Search cards', '')
  await press('Fruit')
  expect(body()).toContain('Apple')
  expect(body()).not.toContain('Tomato')
  await press('Reset')
  expect(body()).toContain('Reset done')
  await press('Runbook')
  expect(ipc).toHaveBeenCalledWith('open_external', { url: 'https://example.com/' })
  await press('Explain')
  expect(ipc).toHaveBeenCalledWith('sidecar_ask_bot', expect.objectContaining({ bot: 'review', prompt: 'Explain this' }))
})

describe('panel protocol', () => {
  async function setup(sidecar = panel) {
    const ipc = backend()
    await mount(<SidecarContent sidecar={sidecar} onChanged={() => {}} />, ipc)
    const node = await panelReady()
    expect(node.getAttribute('sandbox')).toBe('allow-scripts')
    expect(node.getAttribute('src')).toBeNull()
    expect(node.getAttribute('srcdoc')).toContain(html)
    expect(node.getAttribute('referrerpolicy')).toBe('no-referrer')
    const current = node.contentWindow!
    const reply = vi.spyOn(current, 'postMessage').mockImplementation(() => {})
    const send = async (method: string, params: object = {}, source: Window = current, protocol = 'orca-sidecar-panel/v1', extra = {}) => {
      reply.mockClear()
      await act(async () => window.dispatchEvent(new MessageEvent('message', {
        source, origin: 'null', data: { protocol, id: 7, method, params, ...extra }
      })))
      return reply.mock.calls[0]?.[0]
    }
    return { send, ipc }
  }

  it('implements all methods and ignores messages from another frame or protocol', async () => {
    const { send, ipc } = await setup()
    expect(await send('getContext', {}, window)).toBeUndefined()
    expect(await send('getContext', {}, undefined, 'unknown')).toBeUndefined()
    for (const method of ['getContext', 'getData', 'refresh', 'askBot', 'openExternal', 'invokeAction']) {
      const params = method === 'askBot' ? { prompt: 'Status?' } : method === 'openExternal' ? { url: 'https://example.com/' }
        : method === 'invokeAction' ? { id: 'reset' } : {}
      const response = await send(method, params)
      expect(response).toMatchObject({ id: 7, ok: true })
      if (method === 'getContext' || method === 'getData') {
        expect(response.result).toMatchObject({ sidecar: { id: 'clock', title: 'Clock' }, theme: expect.any(String),
          data: { items: [] }, permissions, actions })
      }
    }
    expect(ipc).toHaveBeenCalledWith('sidecar_refresh', { id: 'clock', sha256 })
    expect(ipc).toHaveBeenCalledWith('sidecar_panel_effect', { id: 'clock', sha256, effect: { kind: 'ask_bot', prompt: 'Status?' } })
    expect(ipc).toHaveBeenCalledWith('sidecar_panel_effect', { id: 'clock', sha256, effect: { kind: 'open_url', url: 'https://example.com/' } })
    expect(ipc).toHaveBeenCalledWith('sidecar_run_action', { id: 'clock', actionId: 'reset', sha256 })
  })

  it('refuses unsupported requests, missing permissions, extra arguments and oversized prompts', async () => {
    const { send } = await setup({ ...panel, permissions: { ...permissions, exec: false, askBot: false, openUrl: false } })
    for (const [method, params] of [
      ['exec', { command: 'anything' }], ['refresh', {}], ['openExternal', { url: 'https://example.com/' }],
      ['askBot', { prompt: 'Status?' }], ['invokeAction', { id: 'unknown' }],
      ['invokeAction', { id: 'reset', command: 'anything' }]
    ] as const) {
      expect(await send(method, params)).toMatchObject({ id: 7, ok: false, error: { code: expect.any(String) } })
    }
  })

  it('rejects oversized envelopes and non-record parameters', async () => {
    const { send } = await setup()
    expect(await send('getContext', new Map())).toMatchObject({ ok: false })
    expect(await send('getContext', {}, undefined, undefined, { excess: 'a'.repeat(17_000) })).toMatchObject({ ok: false })
  })

  it('refuses non-web URLs and prompts over 8 KiB', async () => {
    const { send } = await setup()
    for (const url of ['javascript:void(0)', 'file:///example', 'https:example.com']) {
      expect(await send('openExternal', { url })).toMatchObject({ ok: false })
    }
    expect(await send('askBot', { prompt: '가'.repeat(2731) })).toMatchObject({ ok: false })
  })
})
