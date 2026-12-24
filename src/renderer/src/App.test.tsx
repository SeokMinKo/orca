import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mockIPC } from '@tauri-apps/api/mocks'
import { App } from './App'
import { bootstrap, PAGES, TABS, updateSettings, useApp } from './store/app-store'

const tree = (name: string, isMain: boolean, changes: number) => ({
  path: `/w/${name}`, head: 'abc12345', branch: name, isMain, locked: false, prunable: false,
  changes, ahead: 0, behind: 0, baseRef: null, error: null
})
const change = { path: 'src/a.ts', originalPath: null, index: '.', worktree: 'M' }
const thread = {
  id: 7, kind: 'worktree', scope: '/w/feature', title: 'Hello', agentId: 'claude', mode: 'read', sessionRef: null, updatedAt: 0
}
const message = { id: 1, threadId: 7, role: 'user', content: 'Hi', tools: [], status: 'done', error: null, durationMs: null, createdAt: 0 }

const ANSWERS: Record<string, unknown> = {
  bootstrap: { settings: { workspace: '/w/feature' }, dataDir: '/data', version: '0.1.0' },
  repos_list: [{ id: 1, path: '/w/main', name: 'shop', worktrees: [tree('main', true, 0), tree('feature', false, 2)], error: null }],
  agents_list: [{ id: 'claude', name: 'Claude Code', command: 'claude', args: [], path: '/bin/claude', version: '1', custom: false }],
  threads_list: [thread],
  thread_messages: [message, { ...message, id: 2, role: 'assistant', content: 'Read `a.ts`', tools: ['Read /w/feature/a.ts'] }],
  pty_list: [],
  fs_list: [{ name: 'a.ts', path: 'a.ts', isDir: false }],
  fs_files: ['src/a.ts'],
  drafts_list: [],
  git_status: { branch: 'feature', upstream: null, ahead: 0, behind: 0, files: [change] },
  git_diff: { patch: '', truncated: false },
  git_log: [],
  bots_list: [{ slug: 'rev', name: 'Reviewer', description: '', agentId: 'claude', mode: 'read', soul: '', memory: '' }],
  items_list: [{ id: 3, bot: 'rev', title: 'Look', detail: '', status: 'planned', updatedAt: 0, comments: [] }],
  handoffs_list: [],
  skills_list: [{ name: 's', description: 'd', path: '/s', content: '', source: 'local', enabled: true }],
  mcp_list: [{ name: 'files', command: 'npx', args: [], env: {}, enabled: true, path: null }],
  diagnostics_read: { coldStartMs: 1, processes: [], log: [], logPath: '/data/runtime.jsonl' }
}

const before = { ...ANSWERS, worktree_remove: null }

let root: Root
let calls: [string, unknown][]
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)))

beforeEach(async () => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  calls = []
  mockIPC((command, args) => {
    calls.push([command, args])
    const answer = ANSWERS[command]
    if (typeof answer === 'function') {
      return answer(args)
    }
    return command.startsWith('plugin:') ? 1 : (answer ?? null)
  }, { shouldMockEvents: true })
  root = createRoot(document.body.appendChild(document.createElement('div')))
  await act(() => bootstrap())
  act(() => root.render(<App />))
  await settle()
})
afterEach(async () => {
  act(() => root.unmount())
  document.body.replaceChildren()
  useApp.setState({ dialog: null, repos: null, agents: null, paletteOpen: false })
  Object.assign(ANSWERS, before)
})

const nameOf = (element: Element): string =>
  (element.getAttribute('aria-label') ?? element.textContent ?? '').trim()

async function press(name: string, selector = 'button, [role=menuitem], [role=checkbox]'): Promise<void> {
  const target = [...document.querySelectorAll<HTMLElement>(selector)].filter((e) => nameOf(e) === name).at(-1)
  if (!target) {
    throw new Error(`Nothing named "${name}"`)
  }
  await act(async () => {
    target.focus()
    if (target.getAttribute('aria-haspopup') === 'menu') {
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    } else {
      target.click()
    }
  })
  await settle()
}

async function type(label: string, text: string): Promise<void> {
  const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"], input[placeholder="${label}"]`)!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
/** Waits for text that a delay or a debounce brings. */
async function shows(text: string): Promise<void> {
  // One long act() would hold back every render until it ended.
  for (let i = 0; i < 100 && !document.body.textContent!.includes(text); i++) {
    await settle()
  }
  expect(document.body.textContent).toContain(text)
}
const dialogText = (): string => document.querySelector('[role=dialog]')?.textContent ?? ''
const openPalette = (): Promise<void> =>
  act(async () => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true })))
const paletteItems = (): string[] => [...document.querySelectorAll('[cmdk-item]')].map(nameOf)

/** What React attached to an element. */
const handlers = (element: Element): Record<string, unknown> => {
  const key = Object.keys(element).find((k) => k.startsWith('__reactProps$'))
  return key ? (element as unknown as Record<string, Record<string, unknown>>)[key] : {}
}

it('gives every button on every page something to do', async () => {
  const seen = new Set<string>()
  for (const page of PAGES) {
    for (const tab of page === 'workspaces' ? TABS : ['chat' as const]) {
      await act(async () => updateSettings({ page, tab }))
      await settle()
      const buttons = [...document.querySelectorAll('button, [role=button]')]
      expect(buttons.length, `${page}/${tab}`).toBeGreaterThan(5)
      for (const button of buttons) {
        const props = handlers(button)
        const works = props.onClick || props.onMouseDown || props.onPointerDown || (props.type === 'submit' && button.closest('form'))
        expect(works, `${page}/${tab}: "${nameOf(button)}" does nothing`).toBeTruthy()
        expect(nameOf(button), `${page}/${tab}: a button without a name`).not.toBe('')
        seen.add(nameOf(button))
      }
    }
  }
  expect(seen).toContain('New worktree')
})

it('removes a worktree with changes only after the user agrees to discard them', async () => {
  await press('Actions for feature')
  await press('Remove worktree…')
  const submit = () => document.querySelector<HTMLButtonElement>('[role=dialog] button[type=submit]')!
  expect(submit().disabled).toBe(true)
  const [discard] = document.querySelectorAll<HTMLElement>('[role=dialog] [role=checkbox]')
  await act(async () => discard.click())
  expect(submit().disabled).toBe(false)
  await act(async () => submit().click())
  await settle()
  expect(calls).toContainEqual(['worktree_remove', { repoId: 1, path: '/w/feature', force: true, deleteBranch: false }])
  expect(document.querySelector('[role=dialog]')).toBeNull()
})

it('forgets a repository from its menu', async () => {
  await press('Actions for shop')
  await press('Remove from OrcaLite…')
  await press('Remove')
  expect(calls).toContainEqual(['repo_remove', { id: 1 }])
})

it('starts the chosen agent in a terminal', async () => {
  await act(async () => updateSettings({ tab: 'terminal' }))
  await settle()
  ANSWERS.pty_create = { id: 9, pid: 1, cwd: '/w/other', title: 'claude', cols: 80, rows: 24, exit: null }
  await press('New agent terminal')
  await press('Claude Code')
  expect(calls).toContainEqual(['pty_create', { workspace: '/w/feature', cols: 100, rows: 30, agentId: 'claude' }])
})

it('shows tool paths relative to the worktree', () => {
  expect(document.querySelector('[role=log]')!.textContent).toContain('Read a.ts')
  expect(document.querySelector('[role=log]')!.textContent).not.toContain('/w/feature')
})

it('names a field by its label alone', async () => {
  await press('Add repository')
  const input = document.querySelector<HTMLInputElement>('[role=dialog] input')!
  expect(input.labels![0].textContent).toBe('Folder')
})

it('overwrites a file that changed on disk once the user chooses to', async () => {
  ANSWERS.fs_read = { path: 'a.ts', content: 'theirs', reason: null, version: 'v2' }
  ANSWERS.drafts_list = [{ path: 'a.ts', content: 'mine', version: 'v1' }]
  ANSWERS.fs_write = ({ overwrite }: { overwrite: boolean }) => {
    if (!overwrite) {
      throw 'a.ts changed on disk since it was opened'
    }
    return 'v3'
  }
  await act(async () => updateSettings({ tab: 'files' }))
  await settle()
  await press('a.ts')
  await press('Save')
  expect(calls).toContainEqual(['fs_write', { workspace: '/w/feature', path: 'a.ts', content: 'mine', version: 'v1', overwrite: false }])
  expect(dialogText()).toContain('a.ts changed on disk')
  await press('Overwrite')
  expect(calls).toContainEqual(['fs_write', { workspace: '/w/feature', path: 'a.ts', content: 'mine', version: null, overwrite: true }])
  expect(document.querySelector('[role=dialog]')).toBeNull()
  expect([...document.querySelectorAll('button')].map(nameOf)).not.toContain('Save')
  expect(document.body.textContent).not.toContain('Unsaved')
  expect(calls.filter(([command]) => command.startsWith('draft_')).at(-1)?.[0]).toBe('draft_delete')
})

it.each([
  ['Quit and keep terminals running', 'detach_daemon'],
  ['Quit and stop all terminals', 'shutdown_daemon']
])('offers "%s"', async (label, command) => {
  await openPalette()
  await type('Search worktrees, files and actions', label)
  expect(paletteItems()).toEqual([label])
  await press(label, '[cmdk-item]')
  expect(calls.map(([name]) => name)).toContain(command)
})

it('removes the current worktree from the command palette and keeps an unmerged branch', async () => {
  const kept = 'The worktree was removed, but its branch was kept: not fully merged'
  ANSWERS.worktree_remove = () => {
    throw kept
  }
  await openPalette()
  await type('Search worktrees, files and actions', 'remove work')
  expect(paletteItems()).toEqual(['Remove worktreefeature'])
  await press('Remove worktreefeature', '[cmdk-item]')
  expect(dialogText()).toContain('Remove feature?')
  const submit = document.querySelector<HTMLButtonElement>('[role=dialog] button[type=submit]')!
  const [discard, deleteBranch] = document.querySelectorAll<HTMLElement>('[role=dialog] [role=checkbox]')
  await act(async () => deleteBranch.click())
  expect(submit.disabled).toBe(true)
  await act(async () => discard.click())
  expect(submit.disabled).toBe(false)
  await act(async () => submit.click())
  await settle()
  expect(calls).toContainEqual(['worktree_remove', { repoId: 1, path: '/w/feature', force: true, deleteBranch: true }])
  expect(dialogText()).toContain(kept)
})

it('does not offer to remove the main checkout', async () => {
  await act(async () => updateSettings({ workspace: '/w/main' }))
  await settle()
  await openPalette()
  expect(paletteItems()).toContain('Add repository')
  expect(paletteItems().join()).not.toContain('Remove worktree')
})

it('counts one match as one match', async () => {
  const match = { path: 'a.ts', line: 1, before: '', hit: 'a', after: '' }
  ANSWERS.fs_search = { matches: [match], truncated: false, filesSearched: 1, elapsedMs: 2 }
  await act(async () => updateSettings({ tab: 'files' }))
  await settle()
  await press('Search')
  await type('Search in files', 'a')
  await shows('1 match, 1 file in 2 ms')
  ANSWERS.fs_search = { matches: [match, { ...match, line: 2 }], truncated: false, filesSearched: 3, elapsedMs: 2 }
  await type('Search in files', 'ab')
  await shows('2 matches, 3 files in 2 ms')
})

it('greys out Commit until something is staged and described', async () => {
  await act(async () => updateSettings({ tab: 'changes' }))
  await settle()
  const commit = [...document.querySelectorAll('button')].find((button) => nameOf(button) === 'Commit')!
  expect(commit.disabled).toBe(true)
  expect(commit.className).toContain('disabled:bg-foreground/12')
})
