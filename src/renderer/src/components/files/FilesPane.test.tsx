import { act } from 'react'
import { emit } from '@tauri-apps/api/event'
import { EditorView } from '@codemirror/view'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from '@/App'
import type { Draft, FileRequest } from '@/lib/ipc'
import { goTo, useApp } from '@/store/app-store'
import { mount, press, repo, workspace } from '@/test-fixture'
import { shows, until } from '@/test-setup'

const other = '/w/other'
const both = { ...repo, worktrees: [repo.worktrees[0], { ...repo.worktrees[0], path: other, branch: 'other', isMain: false }] }
const request = (patch: Partial<FileRequest>): FileRequest =>
  ({ kind: 'open', workspace, path: 'a.ts', line: null, column: null, staged: false, ...patch })
const TEXT = 'one\ntwo\nthree'

/** The core, with drafts it keeps and answers the test can hold back. */
async function open(answers: Record<string, (args: Record<string, unknown>) => unknown> = {}) {
  const drafts = new Map<string, Draft>()
  const calls: [string, unknown][] = []
  await mount(<App />, (command, input) => {
    const args = input as Record<string, unknown>
    calls.push([command, args])
    if (answers[command]) return answers[command](args)
    if (command === 'repos_list') return [both]
    if (command === 'fs_read') return { path: args.path, content: TEXT, reason: null, version: 'v1' }
    if (command === 'draft_put') return void drafts.set((args.draft as Draft).path, args.draft as Draft)
    if (command === 'draft_delete') return void drafts.delete(args.path as string)
    if (command === 'drafts_list') return [...drafts.values()]
    if (['fs_list', 'pty_list', 'threads_list', 'thread_messages', 'git_log'].includes(command)) return []
  })
  await act(async () => useApp.setState({ repos: [both] }))
  return { drafts, calls }
}
const editor = (path = 'a.ts') => until(`editor for ${path}`, () => {
  const node = document.querySelector<HTMLElement>(`[aria-label="Editor for ${path}"]`)
  return node && EditorView.findFromDOM(node)
})
const type = async (text: string): Promise<void> => {
  const view = await editor()
  await act(async () => view.dispatch({ changes: { from: 0, insert: text } }))
}
const ask = (patch: Partial<FileRequest> = {}) => act(() => emit('file://request', request(patch)))

afterEach(() => vi.useRealTimers())

it('opens a file of another worktree at its line and column, and goes there again', async () => {
  await open()
  await ask({ workspace: other, path: 'src/b.ts', line: 2, column: 3 })
  expect(useApp.getState().settings).toMatchObject({ page: 'workspaces', tab: 'files', workspace: other })
  const view = await editor('src/b.ts')
  await until('the cursor', () => view.state.selection.main.head === 6)
  await act(async () => view.dispatch({ selection: { anchor: 0 } }))
  await ask({ workspace: other, path: 'src/b.ts', line: 2, column: 3 })
  await until('the cursor again', () => view.state.selection.main.head === 6)
  expect(await editor('src/b.ts')).toBe(view)
  await ask({ workspace: other, path: 'src/b.ts', line: 3, column: 99 })
  await until('the end of the line', () => view.state.selection.main.head === TEXT.length)
})

it('keeps unsaved text when the open file is asked for again', async () => {
  await open()
  await ask()
  await type('mine ')
  await ask({ line: 3 })
  expect((await editor()).state.sliceDoc()).toBe('mine ' + TEXT)
  await shows('Unsaved')
})

it('says so when the worktree of a request is not known', async () => {
  const { calls } = await open()
  await ask({ workspace: '/w/gone' })
  expect(calls.some(([command]) => command === 'repos_list')).toBe(true)
  expect(useApp.getState().settings.workspace).toBe(workspace)
  await shows('/w/gone is not in the list of worktrees')
})

it('shows text whose draft was still being written when the view came back', async () => {
  let finish: (() => void) | undefined
  const kept: Draft[] = []
  await open({
    draft_put: ({ draft }) => new Promise<void>((resolve) => { finish = () => { kept.push(draft as Draft); resolve() } }),
    drafts_list: () => [...kept]
  })
  await ask()
  await type('mine ')
  await act(async () => goTo({ tab: 'chat' }))
  await until('the draft to be sent', () => finish)
  await act(async () => goTo({ tab: 'files' }))
  await act(async () => finish!())
  expect((await editor()).state.sliceDoc()).toBe('mine ' + TEXT)
})

it('does not replace text typed while a change on disk was being read', async () => {
  let answer: ((file: unknown) => void) | undefined
  let reads = 0
  await open({ fs_read: () => reads++ === 0
    ? { path: 'a.ts', content: TEXT, reason: null, version: 'v1' }
    : new Promise((resolve) => { answer = resolve }) })
  await ask()
  await editor()
  await act(() => emit('fs://changed', { root: workspace, paths: ['a.ts'], git: false, overflow: false }))
  await until('the second read', () => answer)
  await type('mine ')
  await act(async () => answer!({ path: 'a.ts', content: 'theirs', reason: null, version: 'v2' }))
  expect((await editor()).state.sliceDoc()).toBe('mine ' + TEXT)
})

it('keeps a draft of what was typed while the file was being saved', async () => {
  let saved: ((version: string) => void) | undefined
  const { drafts } = await open({ fs_write: () => new Promise((resolve) => { saved = resolve }) })
  await ask()
  await type('mine ')
  await press('Save')
  await until('the save', () => saved)
  await type('more ')
  await act(async () => saved!('v2'))
  await act(async () => goTo({ tab: 'chat' }))
  await until('the draft', () => drafts.get('a.ts')?.content === 'more mine ' + TEXT)
  expect(drafts.get('a.ts')!.version).toBe('v2')
})
