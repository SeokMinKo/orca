import { expect, it, vi } from 'vitest'
import { fill, mount, press, workspace } from '@/test-fixture'
import { until } from '@/test-setup'
import { TerminalPane } from './TerminalPane'

const rows = ['$ ./login', 'KEY=sk-live-012345', '6789']
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }))
vi.mock('@xterm/xterm', () => ({ Terminal: class {
  options = {}
  rows = 24
  buffer = { active: { length: rows.length, viewportY: 0, getLine: (y: number) => rows[y] === undefined ? undefined : { isWrapped: y === 2, translateToString: () => rows[y] } } }
  loadAddon() {} open() {} write() {} onData() {} onBinary() {} onResize() {} dispose() {} focus() {}
  attachCustomKeyEventHandler() {}
} }))

it('asks about the terminal on screen with its lines in one piece', async () => {
  const calls: [string, unknown][] = []
  await mount(<TerminalPane workspace={workspace} visible />, (command, args) => {
    calls.push([command, args])
    if (command === 'pty_list') return [{ id: 5, pid: 1, cwd: workspace, title: 'zsh', cols: 80, rows: 24, exit: null }]
    if (command === 'pty_attach') return { backlog: '', end: 0, exit: null }
    if (command === 'bots_list') return [{ slug: 'rev', name: 'Rev' }]
  })
  await until('the terminal', () => document.querySelector('[aria-label="Ask about what you see here"]'))
  await press('Ask about what you see here')
  await until('its chip', () => document.body.textContent?.includes('첨부 컨텍스트: zsh 5'))
  await fill('Question', 'Why?')
  await fill('Send to', 'rev')
  await press('Ask Bot')
  expect(calls.find(([name]) => name === 'sidecar_ask_bot')![1]).toEqual({ bot: 'rev', prompt: 'Why?', includeContext: true,
    context: { kind: 'terminal', label: 'zsh 5', title: 'zsh', terminalId: 5, cwd: workspace, content: '$ ./login\nKEY=sk-live-0123456789' } })
})
