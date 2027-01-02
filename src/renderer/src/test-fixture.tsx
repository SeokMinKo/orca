import { mockIPC } from '@tauri-apps/api/mocks'
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { toast } from 'sonner'
import { afterEach } from 'vitest'
import { TooltipProvider } from './components/ui/tooltip'
import { useDrafts } from './lib/chat-drafts'
import { useChatStates } from './lib/chat-states'
import type { Message } from './lib/ipc'
import { rereadKept } from './lib/kept'
import { DEFAULT_BROWSER_WIDTH, DEFAULT_SETTINGS, useApp } from './store/app-store'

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
  useApp.setState({ settings: { ...DEFAULT_SETTINGS, workspace }, openChat: null, ask: null, picks: {}, skillsSection: 'skills', repos: [repo], agents: [agent],
    chat: null, usage: {}, perfMetrics: {}, cmdApprovals: [], cmdRun: null, limits: {}, statusLine: null, statusLineRun: null, activeBot: null, shownBot: null, showBot: null, interrupted: [], deciding: [],
    sideChatQuote: null, mainComposerInsert: null, actionResults: {}, browserRail: null, browserMaximized: false, browserWidth: DEFAULT_BROWSER_WIDTH, browserPageContext: true })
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
  localStorage.clear()
  rereadKept()
  useDrafts.setState(new Map(), true)
  useChatStates.setState({ chats: [] })
})

export function button(name: string, within: ParentNode = document): HTMLButtonElement {
  const found = [...within.querySelectorAll<HTMLButtonElement>('button')].find((node) =>
    (node.getAttribute('aria-label') ?? node.textContent)?.trim() === name)
  if (!found) throw new Error('Missing button ' + name)
  return found
}

export const press = (name: string, within?: ParentNode) => act(async () => button(name, within).click())

const key = (node: Element, name: string) => act(async () => {
  node.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }))
})

/** Opens the list with this label by keyboard and returns what it offers. */
export async function options(label: string): Promise<HTMLElement[]> {
  await key(document.querySelector(`[role=combobox][aria-label="${label}"]`)!, 'Enter')
  return [...document.querySelectorAll<HTMLElement>('[role=option]')]
}

/** Chooses from such a list. */
export async function pickOption(label: string, name: string): Promise<void> {
  const option = (await options(label)).find((node) => node.textContent?.startsWith(name))
  if (!option) throw new Error('Missing option ' + name)
  await key(option, 'Enter')
}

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

/** A key as the browser sends it, on what has the focus unless told otherwise. */
export const type = (key: string, init: KeyboardEventInit = {}, target: Element = document.activeElement ?? document.body) => act(async () => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
})

/** A message of a chat; the rest is as it mostly is. */
export const message = (id: number, role: Message['role'], content: string, more: Partial<Message> = {}): Message =>
  ({ id, threadId: 1, role, content, tools: [], status: 'done', error: null, durationMs: null, createdAt: Date.UTC(2026, 0, 1, 0, id), ...more }) as Message

/** Answers for the chat of `workspace` with these messages. */
export const chatOf = (messages: Message[], more?: (command: string, args: unknown) => unknown) => (command: string, args: unknown): unknown => {
  const special = more?.(command, args)
  if (special !== undefined) return special
  if (command === 'threads_list') return [{ id: 1, kind: 'worktree', scope: workspace, title: 'Chat', agentId: 'claude', mode: 'read', sessionRef: 's', updatedAt: 0 }]
  if (command === 'thread_messages') return messages
  if (command === 'list_turn_pins' || command === 'bots_list' || command === 'sidecar_list') return []
}
