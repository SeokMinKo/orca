import { mockIPC } from '@tauri-apps/api/mocks'
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { toast } from 'sonner'
import { afterEach } from 'vitest'
import { TooltipProvider } from './components/ui/tooltip'
import { DEFAULT_SETTINGS, useApp } from './store/app-store'

export const workspace = '/w/review'
export const repo = {
  id: 1, name: 'Shop', path: workspace, error: null,
  worktrees: [{ path: workspace, head: '1234abcd', branch: 'review', isMain: true, locked: false,
    prunable: false, changes: 1, ahead: 0, behind: 0, baseRef: null, error: null }]
}
const agent = { id: 'claude', name: 'Claude Code', path: '/bin/claude', command: 'claude', args: [], version: '1', custom: false,
  mcp: { stdio: true, http: true, sse: true, allowTools: true } }

export async function mount(node: ReactNode, answer: (command: string, args: unknown) => unknown) {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  useApp.setState({ settings: { ...DEFAULT_SETTINGS, workspace }, openChat: null, ask: null, skillsSection: 'skills', repos: [repo], agents: [agent],
    chat: null, usage: {}, limits: {}, statusLine: null, statusLineRun: null, activeBot: null, shownBot: null, showBot: null, interrupted: [], deciding: [] })
  mockIPC((command, args) => answer(command, args) ?? (command.startsWith('plugin:') ? 1 : null), { shouldMockEvents: true })
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  clean.push(() => act(() => root.unmount()))
  await act(async () => root.render(<TooltipProvider>{node}</TooltipProvider>))
}
const clean: (() => void)[] = []
afterEach(() => {
  clean.splice(0).forEach((dispose) => dispose())
  document.body.replaceChildren()
  // Toasts live outside React; the next page would show those of this one.
  toast.dismiss()
})

export function button(name: string, within: ParentNode = document): HTMLButtonElement {
  const found = [...within.querySelectorAll<HTMLButtonElement>('button')].find((node) =>
    (node.getAttribute('aria-label') ?? node.textContent)?.trim() === name)
  if (!found) throw new Error('Missing button ' + name)
  return found
}

export const press = (name: string, within?: ParentNode) => act(async () => button(name, within).click())

/** Sets the control with this label, as typing or choosing would. */
export async function fill(label: string, value: string): Promise<void> {
  const byName = (node: HTMLInputElement): boolean =>
    node.getAttribute('aria-label') === label || [...(node.labels ?? [])].some((l) => l.querySelector('span')?.textContent === label)
  const node = [...document.querySelectorAll<HTMLInputElement>('input, textarea, select')].find(byName)
  if (!node) throw new Error('Missing field ' + label)
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')!.set!.call(node, value)
    node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
}
