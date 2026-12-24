import { expect, it } from 'vitest'
import { button, mount, press, repo, workspace } from '@/test-fixture'
import { HookHistory, HooksBadge } from './HookReview'

it('keeps hook trust in the dialog footer and the latest setup output under one disclosure', async () => {
  await mount(<><HooksBadge repo={repo} /><HookHistory workspace={workspace} /></>, (command) => {
    if (command === 'repo_hooks') return { sha256: 'a'.repeat(64), trusted: false, setup: 'echo ready', shared: [], copy: [] }
    if (command === 'hook_log') return { phase: 'setup', status: 'done', output: 'ready', workspace }
  })
  const history = document.querySelector('details')!
  expect(history.querySelector('details')).toBeNull()
  expect(history.querySelector('pre')?.textContent).toBe('ready')
  await press('Review hooks')
  const modal = document.querySelector('[role=dialog]')!
  const trust = button('Trust Repo Hooks', modal)
  expect(trust.closest('[data-slot=dialog-footer]')).not.toBeNull()
  expect([...modal.querySelectorAll('button[type=submit]')]).toEqual([trust])
  expect(modal.querySelector('pre')?.closest('.overflow-auto')).not.toBeNull()
})
