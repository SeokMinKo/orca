import { act } from 'react'
import { emit } from '@tauri-apps/api/event'
import { expect, it } from 'vitest'
import { App } from '@/App'
import { useApp } from '@/store/app-store'
import { button, mount, workspace } from '@/test-fixture'
import { shows, until } from '@/test-setup'

const patch = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n'

it('shows the staged or the other changes of a file the command line asks for', async () => {
  const diffs: unknown[] = []
  await mount(<App />, (command, args) => {
    if (command === 'git_status') return { branch: 'review', upstream: null, ahead: 0, behind: 0,
      files: [{ path: 'a.ts', originalPath: null, index: 'M', worktree: 'M' }, { path: 'b.ts', originalPath: null, index: 'M', worktree: '.' }] }
    if (command === 'git_diff') {
      diffs.push(args)
      return { patch, truncated: false }
    }
    if (['pty_list', 'threads_list', 'thread_messages', 'git_log', 'diff_comments'].includes(command)) return []
  })
  const ask = (path: string, staged: boolean) => act(() => emit('file://request', { kind: 'diff', workspace, path, line: null, column: null, staged }))
  await ask('a.ts', true)
  await shows('a.ts (staged)')
  await until('the staged diff', () => diffs.some((args) => JSON.stringify(args) === JSON.stringify({ workspace, scope: 'staged', file: 'a.ts' })))
  await ask('a.ts', false)
  await shows('a.ts (not staged)')
  expect(useApp.getState().openDiff).toBeNull()
  await ask('b.ts', false)
  await shows('b.ts has no unstaged changes')
  await act(async () => button('Log').click())
  await ask('b.ts', true)
  await shows('b.ts (staged)')
})
