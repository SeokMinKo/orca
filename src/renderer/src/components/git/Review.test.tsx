import { act } from 'react'
import { expect, it } from 'vitest'
import { fill, mount, press, workspace } from '@/test-fixture'
import { useApp } from '@/store/app-store'
import { useReview } from './Review'

function Review() {
  return useReview(workspace).panel
}

it.each([undefined, 'edit', 'read'] as const)('sends unresolved comments with the selected mode %s', async (mode) => {
  const calls: [string, unknown][] = []
  await mount(<Review />, (command, args) => {
    calls.push([command, args])
    if (command === 'diff_comments') return (args as { action: string }).action === 'prompt'
      ? 'Review the purchase' : [{ id: 1, path: 'price.ts', side: 'new', line_start: 1, status: 'open', body: 'Fix the total' }]
    if (command === 'thread_create') return { id: 7 }
  })
  const picker = document.querySelector<HTMLSelectElement>('[aria-label="Review chat mode"]')
  expect(picker?.value).toBe('ask')
  if (mode && picker) {
    await act(async () => {
      picker.value = mode
      picker.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }
  await press('Send open comments to Agent Chat')
  expect(calls).toContainEqual(['thread_create', { kind: 'worktree', scope: workspace, agentId: 'claude', mode: mode ?? 'ask' }])
  expect(calls).toContainEqual(['chat_submit', {
    threadId: 7,
    input: { requestId: expect.any(String), message: 'Review the purchase', steer: false }
  }])
  expect(calls.some(([name]) => name === 'chat_send')).toBe(false)
})

it('opens the confirmation flow for Ask with a CLI that has no native planning mode', async () => {
  const calls: string[] = []
  await mount(<Review />, (command, args) => {
    calls.push(command)
    if (command === 'diff_comments') return (args as { action: string }).action === 'prompt'
      ? 'Review this change' : [{ id: 1, path: 'price.ts', side: 'new', line_start: 1, status: 'open', body: 'Fix the total' }]
    if (command === 'thread_create') return { id: 9 }
  })
  const agent = useApp.getState().agents![0]
  await act(async () => useApp.setState({ agents: [{ ...agent, id: 'custom-1', custom: true }] }))
  await press('Send open comments to Agent Chat')
  expect(calls).not.toContain('chat_submit')
  expect(calls).not.toContain('chat_send')
  expect(useApp.getState()).toMatchObject({
    openChat: { workspace, id: 9 }, ask: { kind: 'worktree', scope: workspace, prompt: 'Review this change' }
  })
})

it('sends a review with full access only after the warning, and only once', async () => {
  const modes: string[] = []
  await mount(<Review />, (command, args) => {
    if (command === 'diff_comments') return (args as { action: string }).action === 'prompt'
      ? 'Review' : [{ id: 1, path: 'price.ts', side: 'new', line_start: 1, status: 'open', body: 'Fix' }]
    if (command === 'thread_create') {
      modes.push((args as { mode: string }).mode)
      return { id: 7 }
    }
  })
  const picker = () => document.querySelector<HTMLSelectElement>('[aria-label="Review chat mode"]')!.value
  await fill('Review chat mode', 'full')
  expect(picker()).toBe('ask')
  await press('Cancel')
  expect(picker()).toBe('ask')
  await fill('Review chat mode', 'full')
  await press('Allow full access')
  expect(picker()).toBe('full')
  await press('Send open comments to Agent Chat')
  await press('Send open comments to Agent Chat')
  expect(modes).toEqual(['full', 'ask'])
})
