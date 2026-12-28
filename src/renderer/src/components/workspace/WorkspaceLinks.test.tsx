import { act } from 'react'
import { expect, it } from 'vitest'
import { App } from '@/App'
import type { Ports, Reference } from '@/lib/local'
import { goTo } from '@/store/app-store'
import { button, fill, mount, press, repo, workspace } from '@/test-fixture'
import { shows, until } from '@/test-setup'

const reference: Reference = {
  id: 4, url: 'https://github.com/a/b/pull/12', kind: 'pull', number: 12, title: 'Fix the lock', state: 'open', checks: 'failing',
  fetchedAt: 0, errorCode: null, error: null, attemptedAt: 0
}
const ports: Ports = {
  ports: [{ port: 5173, address: '127.0.0.1', pid: 77, process: 'node', worktree: workspace, terminal: 3 }],
  unreadable: [{ pid: 88, process: 'root-tool' }], hidden: 2, daemonError: 'no answer', byFolder: false
}

async function open(list: () => Reference[], look: () => unknown = () => ports) {
  const calls: [string, unknown][] = []
  await mount(<App />, (command, args) => {
    calls.push([command, args])
    if (command === 'pty_list' || command === 'threads_list' || command === 'thread_messages') return []
    if (command === 'repos_list') return [repo]
    if (command === 'reference_list') return list()
    if (command === 'reference_refresh') return []
    if (command === 'ports_list') return look()
  })
  return { calls, count: (name: string) => calls.filter(([command]) => command === name).length }
}

it('asks GitHub only after a click, whatever mounts, focuses or lists', async () => {
  let known = reference
  const { calls, count } = await open(() => [known, { ...reference, id: 5, number: 13, kind: 'issues', title: null, state: null, checks: null, fetchedAt: null }])
  await shows('Fix the lock')
  await shows('checks failed')
  await shows('never looked up')
  await act(async () => void window.dispatchEvent(new Event('focus')))
  await act(async () => goTo({ tab: 'files' }))
  await act(async () => goTo({ page: 'settings' }))
  await act(async () => goTo({ page: 'workspaces', tab: 'chat' }))
  await shows('Fix the lock')
  expect([count('reference_refresh'), count('ports_list')]).toEqual([0, 0])
  known = { ...reference, error: 'gh is not signed in. Run: gh auth login', errorCode: 'gh_signed_out' }
  await press('Refresh Pull request #12')
  expect(calls.filter(([command]) => command === 'reference_refresh')).toEqual([['reference_refresh', { id: 4 }]])
  await shows('gh is not signed in')
  await press('Open Pull request #12')
  expect(calls).toContainEqual(['open_external', { url: reference.url }])
  await press('Remove Issue #13')
  expect(calls).toContainEqual(['reference_remove', { id: 5 }])
})

it('links an address to the open worktree', async () => {
  const { calls } = await open(() => [])
  await press('Link an issue or pull request')
  await until('the dialog', () => document.querySelector('[role=dialog]'))
  await fill('Address', reference.url)
  await press('Link')
  expect(calls).toContainEqual(['reference_add', { workspace, url: reference.url }])
  await until('the dialog to close', () => !document.querySelector('[role=dialog]'))
})

it('looks for ports when opened and on the button, and says what it could not see', async () => {
  const { count } = await open(() => [])
  expect(count('ports_list')).toBe(0)
  await press('Ports of this worktree')
  await shows('5173')
  expect(count('ports_list')).toBe(1)
  for (const text of ['root-tool (88)', '2 other programs do not tell the folder', 'no answer', 'only programs started from OrcaLite']) {
    await shows(text)
  }
  await press('Look again')
  expect(count('ports_list')).toBe(2)
})

it('keeps the ports of the latest look when an older one answers last', async () => {
  const waiting: ((value: unknown) => void)[] = []
  await open(() => [], () => new Promise((resolve) => waiting.push(resolve)))
  await press('Ports of this worktree')
  await until('the first look', () => waiting.length === 1)
  await press('Cancel')
  await press('Ports of this worktree')
  await until('the second look', () => waiting.length === 2)
  await act(async () => waiting[1]({ ...ports, ports: [{ ...ports.ports[0], port: 4000 }] }))
  await act(async () => waiting[0](ports))
  await shows('4000')
  expect(document.body.textContent).not.toContain('5173')
  expect(button('Look again').disabled).toBe(false)
})
