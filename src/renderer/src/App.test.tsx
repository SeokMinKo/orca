import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { toast } from 'sonner'
import { emit } from '@tauri-apps/api/event'
import { mockIPC } from '@tauri-apps/api/mocks'
import { App } from './App'
import { SidecarWindowApp } from './components/sidecar/SidecarWindowApp'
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

const sidecar = {
  id: 'news', title: 'News', mode: 'cards', dataFile: 'data.json', botSlug: 'rev', refreshCommand: './collect', sample: true,
  sha256: 'command-hash', enabled: true, needsTrust: true, reason: 'unapproved', trusted: false
}
const cards = { mode: 'cards', cards: { summary: 'Two things', sections: [
  { title: 'Mail', items: [{ title: 'Review the draft', badge: 'Today', url: 'https://example.com/1', promptForBot: 'Draft a reply' }] }
] } }

const ANSWERS: Record<string, unknown> = {
  bootstrap: { settings: { workspace: '/w/feature' }, dataDir: '/data', version: '0.1.0' },
  repos_list: [{ id: 1, path: '/w/main', name: 'shop', worktrees: [tree('main', true, 0), tree('feature', false, 2)], error: null }],
  agents_list: [{ id: 'claude', name: 'Claude Code', command: 'claude', args: [], path: '/bin/claude', version: '1', custom: false, mcp: { stdio: true, http: true, sse: true, allowTools: true } }],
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
  skill_catalog: [{ name: 's', description: 'd', path: '/s', content: '', source: 'local', enabled: true }],
  skills_list: [{ name: 's', description: 'd', path: '/s', content: '', source: 'local', enabled: true }],
  mcp_list: [{ name: 'files', command: 'npx', args: [], env: {}, enabled: true, path: null }],
  sidecar_list: [sidecar],
  sidecar_read: cards,
  sidecar_trust: { sha256: 'command-hash', command: './collect', reason: 'unapproved', files: ['sidecar.json'],
    filesCount: 1, permissions: { exec: true, network: false, askBot: false, openUrl: false, actions: [], envAllow: [] } },
  sidecar_window_state: { visible: false, edge: 'right', alwaysOnTop: false, width: 380, tab: null, shortcut: 'CmdOrCtrl+Shift+Space', shortcutError: null },
  diagnostics_read: { coldStartMs: 1, processes: [], log: [], logPath: '/data/runtime.jsonl' }
}

const before = { ...ANSWERS, repo_hooks: null, diff_comments: null, worktree_remove: null }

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
  toast.dismiss()
  useApp.setState({ dialog: null, repos: null, agents: null, paletteOpen: false, ask: null, showBot: null })
  for (const key of Object.keys(ANSWERS)) if (!(key in before)) delete ANSWERS[key]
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
const openPalette = async (): Promise<void> => {
  await act(async () => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })))
  const selector = 'input[aria-label="Search worktrees, files and actions"]'
  for (let attempt = 0; attempt < 50 && !document.querySelector(selector); attempt++) {
    await settle()
  }
  expect(document.querySelector(selector)).not.toBeNull()
}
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
      await act(async () => updateSettings({ page, tab, sidecarOpen: true }))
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
  for (const name of ['New worktree', 'Review Package', 'Ask Bot', 'Open sidecar window', 'Change shortcut (Ctrl+Shift+Space)']) {
    expect(seen).toContain(name)
  }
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
  expect(calls.map(([name]) => name)).not.toContain(command)
  await press(command === 'detach_daemon' ? 'Keep sessions running' : 'Terminate all sessions')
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

it('only offers approval for the current undecided session', async () => {
  const plan = { ...message, id: 32, role: 'assistant', status: 'done', sessionId: 'plan1', permissionMode: 'ask' }
  ANSWERS.threads_list = [{ ...thread, mode: 'ask', sessionRef: 'plan1' }]
  ANSWERS.thread_messages = [plan]
  await act(async () => updateSettings({ page: 'settings' }))
  await act(async () => updateSettings({ page: 'workspaces' }))
  await settle()
  expect(document.body.textContent).toContain('Approve & Apply')
  ANSWERS.thread_messages = [{ ...plan, decided: true }]
  await act(async () => updateSettings({ page: 'settings' }))
  await act(async () => updateSettings({ page: 'workspaces' }))
  await settle()
  expect(document.body.textContent).not.toContain('Approve & Apply')
})

it('passes the reviewed message id only on explicit interactive approval', async () => {
  ANSWERS.threads_list = [{ ...thread, mode: 'ask', sessionRef: 'plan2' }]
  ANSWERS.thread_messages = [{ ...message, id: 33, role: 'assistant', sessionId: 'plan2', permissionMode: 'ask' }]
  ANSWERS.chat_to_terminal = { id: 17, cwd: thread.scope }
  await act(async () => updateSettings({ page: 'settings' }))
  await act(async () => updateSettings({ page: 'workspaces' }))
  await settle()
  expect(calls.some(([name]) => name === 'chat_to_terminal')).toBe(false)
  await press('Open Interactive PTY')
  expect(calls).toContainEqual(['chat_to_terminal', { threadId: 7, cols: 100, rows: 30, decisionId: 33 }])
  expect(calls.some(([name]) => name === 'chat_send')).toBe(false)
})

it('binds hook approval to the previewed hash before creating a worktree', async () => {
  ANSWERS.repo_hooks = ({ approve }: { approve?: string }) => ({
    sha256: 'reviewed', trusted: approve === 'reviewed', setup: 'echo setup', archive: '', shared: [], copy: []
  })
  await press('New worktree')
  expect(dialogText()).toContain('echo setup')
  await press('Trust Repo Hooks')
  expect(calls).toContainEqual(['repo_hooks', { repoId: 1, approve: 'reviewed' }])
})

it('retains old-side coordinates and the exact snippet on a deletion', async () => {
  ANSWERS.git_diff = { patch: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -5 +5 @@\n-before\n+after\n', truncated: false }
  ANSWERS.diff_comments = []
  await act(async () => updateSettings({ tab: 'changes' }))
  await settle()
  await press('Comment on old line 5')
  await type('Review comment', 'Keep this')
  await press('Add comment')
  expect(calls).toContainEqual(['diff_comments', { workspace: '/w/feature', action: 'create',
    input: { path: 'a.ts', side: 'old', lineStart: 5, snippet: 'before', body: 'Keep this' } }])
})

it('requires explicit inspection and current project trust', async () => {
  ANSWERS.project_mcp = { names: ['untrusted'], trusted: false, sha256: 'project-hash' }
  await act(async () => updateSettings({ page: 'skills' }))
  await settle()
  await press('MCP servers')
  expect(document.body.textContent).toContain('project-hash')
  expect(calls.some(([name]) => name === 'inspect_mcp_server')).toBe(false)
  expect(document.body.textContent?.match(/Test \/ Inspect Tools/g)).toHaveLength(1)
  ANSWERS.inspect_mcp_server = { status: 'connected', tools: [{ name: 'list_files', description: 'Read listings' }] }
  await press('Test / Inspect Tools')
  expect(calls.filter(([name]) => name === 'inspect_mcp_server')).toEqual([['inspect_mcp_server', { name: 'files' }]])
  expect(document.body.textContent).toContain('Read listings')
  await press('Trust Project MCP')
  expect(calls).toContainEqual(['project_mcp', { workspace: '/w/feature', approve: 'project-hash' }])
})

it('answers a needs-you item with the exact selected option', async () => {
  ANSWERS.items_list = [{ id: 55, bot: 'rev', title: 'Review', detail: '', status: 'needs_you', ask: 'Which change?', askOptions: ['First', 'Second'], updatedAt: 0, comments: [] }]
  await act(async () => updateSettings({ page: 'bots' }))
  await settle()
  await press('Items1', '[role=tab]')
  await press('Second')
  expect(calls).toContainEqual(['item_answer', { id: 55, answer: 'Second' }])
})

it('routes a gate choice to its run and id, even with another run present', async () => {
  ANSWERS.orchestration_action = ({action}: {action: string}) => {
    if (action === 'run-list') return [{id: 40, title: 'Newest'}, {id: 3, title: 'Old'}]
    if (action === 'gate-list') return [{id: 2, status: 'open', question: 'Proceed?', options: '["Go","Hold"]'}]
    return []
  }
  await act(async () => updateSettings({page: 'bots'}))
  await settle()
  await press('Orchestration')
  await press('Hold')
  expect(calls).toContainEqual(['orchestration_action', {action: 'gate-resolve', input: {run: 40, gate: 2, answer: 'Hold'}}])
})

it('reads computer permissions on demand without opening System Settings', async () => {
  ANSWERS.computer_preferences = true
  ANSWERS.computer_permissions = { accessibility: 'granted', screenshots: 'not-granted' }
  await act(async () => updateSettings({ page: 'settings' }))
  await settle()
  expect(calls.some(([name]) => name === 'computer_permissions')).toBe(false)
  await press('Computer Use')
  expect(document.body.textContent).toContain('Granted')
  expect(document.body.textContent).toContain('Not granted')
  await press('Refresh')
  expect(calls.filter(([name]) => name === 'computer_permissions')).toHaveLength(2)
  expect(calls.some(([name]) => name === 'open_privacy_settings')).toBe(false)
})

it('renders structured tool results in a collapsed card with elapsed time', async () => {
  ANSWERS.thread_messages = [{ ...message, role: 'assistant', toolCalls: [
    { id: 'a', name: 'Read file', target: 'lib.ts', output: 'first line', durationMs: 13, status: 'completed' }
  ] }]
  await act(async () => updateSettings({ page: 'settings' }))
  await act(async () => updateSettings({ page: 'workspaces' }))
  await settle()
  const tool = document.querySelector('article details') as HTMLDetailsElement
  expect(tool.open).toBe(false)
  expect(tool.querySelector('summary')?.textContent).toContain('13 ms')
  expect(tool.querySelector('pre')?.textContent).toContain('first line')
})

it('creates a one-shot automation for the selected bot in Unix milliseconds', async () => {
  ANSWERS.automation_action = []
  await act(async () => updateSettings({ page: 'bots' }))
  await settle()
  await press('Automations')
  const prompt = document.querySelector('form textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(prompt, 'Check changes')
    prompt.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const start = Date.now()
  await press('Create automation')
  const actions = calls.filter(([name]) => name === 'automation_action').map(([, args]) => args)
  const create = actions.find((args) => (args as { action: string }).action === 'create') as { input: { at: number } }
  expect(create.input).toMatchObject({ bot: 'rev', prompt: 'Check changes' })
  expect(create.input.at).toBeGreaterThanOrEqual(start + 60000)
  expect(create.input.at).toBeLessThanOrEqual(Date.now() + 60000)
})

it('opens the sidecar beside the chat without disturbing it, and remembers it', async () => {
  const chat = document.querySelector('[role=log]')
  await act(async () => void window.dispatchEvent(new KeyboardEvent('keydown', { key: '\\', code: 'Backslash', ctrlKey: true })))
  await settle()
  const dock = document.querySelector('aside[aria-label=Sidecar]')!
  expect(dock.textContent).toContain('Sample Data')
  expect(dock.textContent).toContain('Review the draft')
  expect(document.querySelector('[role=log]')).toBe(chat)
  await press('Files', '[role=tab]')
  expect(dock.textContent).toContain('a.ts')
  await press('Diff', '[role=tab]')
  expect(dock.textContent).toContain('No uncommitted changes')
  await press('Bot Items', '[role=tab]')
  expect(dock.textContent).toContain('Look')
  expect(document.querySelector('[role=log]')).toBe(chat)
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(calls.findLast(([name]) => name === 'settings_save')?.[1]).toMatchObject({ settings: { sidecarOpen: true, sidecarTab: ':items' } })
})

it('runs a refresh command only after the shown one is trusted', async () => {
  await act(async () => updateSettings({ sidecarOpen: true }))
  await settle()
  const dock = () => document.querySelector('aside[aria-label=Sidecar]')!
  expect(dock().textContent).toContain('Review Package')
  expect(document.querySelector('[aria-label="Refresh sidecar"]')).toBeNull()
  await press('Review Package')
  expect(document.body.textContent).toContain('./collect')
  ANSWERS.sidecar_list = [{ ...sidecar, trusted: true, reason: 'approved' }]
  await press('Approve Package')
  expect(calls).toContainEqual(['sidecar_trust', { id: 'news', approve: 'command-hash' }])
  await press('Refresh sidecar')
  expect(calls).toContainEqual(['sidecar_refresh', { id: 'news' }])
  await press('Open')
  expect(calls).toContainEqual(['open_external', { url: 'https://example.com/1' }])
})

it('shows new data when the core says it changed, and why a refresh failed', async () => {
  await act(async () => updateSettings({ sidecarOpen: true }))
  await settle()
  ANSWERS.sidecar_read = { mode: 'html', html: '<p>Table</p>' }
  await act(() => emit('sidecar://changed', { ids: ['news'], all: false, error: 'exit 3' }))
  await settle()
  const frame = document.querySelector('iframe')!
  expect([frame.getAttribute('sandbox'), frame.getAttribute('srcdoc'), frame.getAttribute('referrerpolicy')]).toEqual(['', '<p>Table</p>', 'no-referrer'])
  expect(document.body.textContent).toContain('exit 3')
})

it('sends a question from a sidecar through the chat of the bot it is for', async () => {
  ANSWERS.threads_list = ({ kind }: { kind: string }) => [{ ...thread, id: kind === 'bot' ? 8 : 7, kind, scope: kind === 'bot' ? 'rev' : '/w/feature' }]
  await act(() => emit('sidecar://ask-bot', { bot: 'rev', prompt: 'Draft a reply' }))
  await settle()
  await settle()
  expect(useApp.getState().settings.page).toBe('bots')
  expect(calls.filter(([name]) => name === 'chat_send')).toEqual([['chat_send', { threadId: 8, message: 'Draft a reply' }]])
  await act(() => emit('sidecar://ask-bot', { bot: null, prompt: 'Explain this' }))
  await settle()
  await settle()
  expect(calls.filter(([name]) => name === 'chat_send').at(-1)).toEqual(['chat_send', { threadId: 7, message: 'Explain this' }])
})

it('sends a question to the bot on screen when no worktree is open', async () => {
  const ask = async (prompt: string): Promise<void> => {
    await act(() => emit('sidecar://ask-bot', { bot: null, prompt }))
    await settle()
    await settle()
  }
  const sent = (): unknown[] => calls.filter(([name]) => name === 'chat_send').map(([, args]) => args)
  ANSWERS.bots_list = [...(ANSWERS.bots_list as object[]), { slug: 'ada', name: 'Ada', description: '', agentId: 'claude', mode: 'read', soul: '', memory: '' }]
  ANSWERS.threads_list = ({ scope }: { scope: string }) => [{ ...thread, id: scope === 'ada' ? 9 : 8, kind: 'bot', scope }]
  await act(async () => updateSettings({ page: 'bots', workspace: null }))
  await settle()
  await press('Adaada') // its name and its slug
  await press('Items1')
  await ask('Explain this')
  expect(sent()).toEqual([{ threadId: 9, message: 'Explain this' }])
  await press('Handoffs')
  await ask('To nobody')
  await press('Reviewerrev') // the page remembers this for the next test
  await act(async () => updateSettings({ page: 'settings' }))
  await ask('To nobody either')
  expect(sent()).toHaveLength(1)
  expect(useApp.getState().ask).toBeNull()
})

it('keeps a question as the draft while the chat is busy', async () => {
  ANSWERS.thread_messages = [{ ...message, role: 'assistant', status: 'running' }]
  await act(async () => updateSettings({ page: 'settings' }))
  await act(async () => updateSettings({ page: 'workspaces' }))
  await settle()
  await act(() => emit('sidecar://ask-bot', { bot: null, prompt: 'Later' }))
  await settle()
  expect(calls.some(([name]) => name === 'chat_send')).toBe(false)
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label=Message]')!.value).toBe('Later')
  await act(async () => {
    const box = document.querySelector('textarea[aria-label=Message]')!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, '')
    box.dispatchEvent(new Event('input', { bubbles: true }))
  })
})

it('gives the sidecar window its own controls and never saves settings from it', async () => {
  act(() => root.unmount())
  root = createRoot(document.body.appendChild(document.createElement('div')))
  act(() => root.render(<SidecarWindowApp />))
  await new Promise((resolve) => setTimeout(resolve, 200))
  await settle()
  calls.length = 0
  expect(document.body.textContent).toContain('Ctrl+Shift+Space')
  expect(document.body.textContent).toContain('Review the draft')
  await press('Move to the left edge')
  await press('Always on top')
  await press('Close sidecar window')
  expect(calls.filter(([name]) => name === 'sidecar_window_set').map(([, args]) => args)).toEqual([
    { change: { edge: 'left' } }, { change: { alwaysOnTop: true } }, { change: { visible: false } }
  ])
  const box = document.querySelector('textarea[aria-label=Question]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'What is next?')
    box.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await press('Ask Bot')
  expect(calls).toContainEqual(['sidecar_ask_bot', { bot: 'rev', prompt: 'What is next?' }])
  await act(() => emit('ui://changed', { theme: 'dark' }))
  expect(useApp.getState().settings.theme).toBe('dark')
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(calls.some(([name]) => name === 'settings_save')).toBe(false)
})

it('records a new shortcut for the sidecar window and can turn it off', async () => {
  await act(async () => updateSettings({ page: 'settings' }))
  await settle()
  await press('Appearance')
  await press('Change shortcut (Ctrl+Shift+Space)')
  const keys = document.querySelector('[aria-label="Change shortcut (Ctrl+Shift+Space)"]')!
  await act(async () => void keys.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', code: 'ShiftLeft', shiftKey: true, bubbles: true })))
  expect(calls.some(([name]) => name === 'sidecar_shortcut_set')).toBe(false)
  await act(async () => void keys.dispatchEvent(new KeyboardEvent('keydown', { key: 'B', code: 'KeyB', altKey: true, shiftKey: true, bubbles: true })))
  await press('Turn off')
  expect(calls.filter(([name]) => name === 'sidecar_shortcut_set').map(([, args]) => args)).toEqual([{ shortcut: 'Alt+Shift+KeyB' }, { shortcut: '' }])
})

it('edits the order of a bot\'s fallback models', async () => {
  const bot = (ANSWERS.bots_list as object[])[0]
  ANSWERS.bots_list = [{ ...bot, model: 'opus', fallbackModels: [{ agentId: 'codex', model: 'gpt', effort: 'high' }, { agentId: 'gemini' }] }]
  await act(async () => updateSettings({ page: 'bots' }))
  await settle()
  await press('Details', '[role=tab]')
  await press('Move fallback 2 up')
  await press('Add fallback')
  await press('Remove fallback 2')
  await type('Primary model', '')
  await type('Fallback 2 model', 'sonnet')
  await press('Save')
  expect(calls.find(([name]) => name === 'bot_update')?.[1]).toMatchObject({
    slug: 'rev',
    meta: { agentId: 'claude', model: null, fallbackModels: [{ agentId: 'gemini' }, { agentId: 'claude', model: 'sonnet', effort: null }] }
  })
  await press('Chat', '[role=tab]')
})

it('says which agent really answered, and starts over when the next one takes over', async () => {
  const reply = { ...message, id: 40, role: 'assistant', content: 'Half', status: 'running' }
  ANSWERS.thread_messages = [reply]
  await act(async () => updateSettings({ page: 'settings' }))
  await act(async () => updateSettings({ page: 'workspaces' }))
  await settle()
  expect(document.querySelector('[role=log]')!.textContent).toContain('Half')
  ANSWERS.thread_messages = [{ ...reply, content: '' }]
  await act(() => emit('agent://fallback', { threadId: 7, messageId: 40, from: { agentId: 'claude' }, to: { agentId: 'codex' }, category: 'rate_limit' }))
  await settle()
  expect(document.querySelector('[role=log]')!.textContent).not.toContain('Half')
  expect(document.querySelector('[role=log]')!.textContent).toContain('codex is working')
  ANSWERS.thread_messages = [{ ...reply, status: 'done', content: 'Whole', fallback: {
    fellBack: true, primary: { agentId: 'claude' }, actual: { agentId: 'codex', model: 'gpt' }, category: 'rate_limit',
    attempts: [{ agentId: 'claude', category: 'rate_limit', error: 'usage limit reached' }]
  } }]
  await act(() => emit('agent://done', { threadId: 7, messageId: 40, status: 'done', error: null }))
  await settle()
  expect(document.querySelector('article summary')!.textContent).toBe('Fallback: claude → codex (rate_limit)')
  expect(document.querySelector('article details')!.textContent).toContain('usage limit reached')
})

it('imports an absolute Windows folder with automatic agent selection and chosen access', async () => {
  ANSWERS.bot_import = { slug: 'rev' }
  await press('Local Bots')
  await press('Import bot')
  await type('Absolute folder path', 'C:\\Bots\\reviewer')
  const select = document.querySelector<HTMLSelectElement>('[aria-label="Import access mode"]')!
  await act(async () => {
    select.value = 'edit'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await press('Import copy')
  expect(calls).toContainEqual(['bot_import', { from: 'C:\\Bots\\reviewer', agent: undefined, mode: 'edit' }])
})
