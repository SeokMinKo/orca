import { act } from 'react'
import { expect, it } from 'vitest'
import { useApp } from '@/store/app-store'
import { button, mount, press, workspace } from '@/test-fixture'
import { ChatPane } from './ChatPane'

it('shows tool failures and actions, then opens and approves a linked Ask chat', async () => {
  const base = { kind: 'worktree', scope: workspace, agentId: 'claude', mode: 'ask', sessionRef: 'session', updatedAt: 0 }
  const calls: [string, unknown][] = []
  await mount(<ChatPane kind="worktree" scope={workspace} placeholder="Ask about Shop" />, (command, args) => {
    calls.push([command, args])
    if (command === 'threads_list') return [{ ...base, id: 1, title: 'First' }, { ...base, id: 2, title: 'Plan' }]
    if (command === 'thread_messages') {
      const id = (args as { id: number }).id
      return [{
        id: id + 2, role: 'assistant', status: 'done', permissionMode: id === 2 ? 'ask' : 'read', sessionId: 'session',
        content: id === 2 ? 'Plan is ready' : 'Tool could not run', tools: [], durationMs: null,
        toolCalls: id === 1 ? [
          { name: 'mcp__catalog__read', status: 'failed', output: 'Permission denied' },
          { name: 'Edit', status: 'failed', output: 'PreToolUse hook error' },
          { name: 'Bash', status: 'failed', output: 'exit 1' }
        ] : []
      }]
    }
    if (command === 'chat_to_terminal') return { id: 5 }
  })
  const warning = document.querySelector<HTMLElement>('article [role=status]')!
  expect(warning?.textContent).toMatch(/3 tool calls.*mcp__catalog__read.*Permission blocked.*Edit.*Hook blocked.*Bash.*Tool failed/i)
  expect(warning.closest('details')).toBeNull()
  await press('Manage MCP Permissions', warning)
  expect(useApp.getState()).toMatchObject({ skillsSection: 'mcp', settings: { page: 'skills' } })
  await press('Open in Terminal', warning)
  expect(calls).toContainEqual(['chat_to_terminal', { threadId: 1, cols: 100, rows: 30, decisionId: undefined }])
  await act(async () => useApp.setState({ openChat: { workspace, id: 2 } }))
  expect(document.body.textContent).toContain('Plan is ready')
  expect(button('Approve & Apply').disabled).toBe(false)
  await press('Approve & Apply')
  expect(calls).toContainEqual(['chat_decide', { threadId: 2, messageId: 4, accept: true, message: undefined }])
})
