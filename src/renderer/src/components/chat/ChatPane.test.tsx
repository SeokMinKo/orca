import { act } from 'react'
import { emit } from '@tauri-apps/api/event'
import { expect, it } from 'vitest'
import type { Limit } from '@/lib/ipc'
import { useAgentReports } from '@/lib/status-line'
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

const limit = (agentId: string, server: string): Limit => ({
  code: 'transport_unsupported', agentId, server, transport: 'sse', message: `${agentId}: no session override for ${server} (sse)`
})
const row = { id: 9, threadId: 4, role: 'assistant', content: 'Done', tools: [], status: 'done', error: null, durationMs: 1200, createdAt: 0 }
const thread = { id: 4, kind: 'bot', scope: 'rev', title: 'Chat', agentId: 'claude', mode: 'read', sessionRef: 's', updatedAt: 0 }

function BotChat() {
  useAgentReports()
  return <ChatPane kind="bot" scope="rev" defaults={{ agentId: 'claude', mode: 'read' }} placeholder="Message" />
}
const notes = (): string[] => [...document.querySelectorAll('[aria-label="Limits of this agent"] li')].map((node) => node.textContent!)

it('offers a bot chat the skills of that bot, looked up in its own workspace', async () => {
  const asked: unknown[] = []
  await mount(<BotChat />, (command, args) => {
    if (command === 'threads_list') return [thread]
    if (command === 'thread_messages') return []
    if (command === 'skill_catalog') {
      asked.push(args)
      return [{ name: 'triage', path: '/b/triage/SKILL.md', source: 'bot', enabled: true }]
    }
  })
  expect(asked).toEqual([{ bot: 'rev' }])
  expect(document.querySelector('[aria-label="Reference a skill"]')).not.toBeNull()
})

it('says which tools an agent goes without, during the turn and afterwards', async () => {
  let messages: unknown[] = [{ ...row, status: 'running' }]
  await mount(<BotChat />, (command) => {
    if (command === 'threads_list') return [thread]
    if (command === 'thread_messages') return messages
  })
  expect(notes()).toEqual([])
  const [first, second] = [limit('claude', 'news'), limit('codex', 'mail')]
  await act(() => emit('agent://limits', { thread: 5, limits: ['x'], details: [limit('x', 'other chat')] }))
  await act(() => emit('agent://limits', { thread: 4, limits: [first.message], details: [first] }))
  await act(() => emit('agent://limits', { thread: 4, limits: [second.message], details: [second], messageId: 9, fallback: true }))
  expect(notes()).toEqual([first.message, second.message])
  messages = [{ ...row, fallback: { fellBack: true, primary: { agentId: 'claude' }, actual: { agentId: 'codex' }, category: 'rate_limit', attempts: [], limits: [second] } }]
  await act(() => emit('agent://done', { threadId: 4, messageId: 9, status: 'done', error: null }))
  expect(notes()).toEqual([first.message, second.message])
  expect(document.querySelector('article [aria-label="Limits of this agent"]')!.textContent).toBe(second.message)
  expect(useApp.getState().chat).toEqual({
    kind: 'bot', scope: 'rev', threadId: 4, agentId: 'claude', fallback: { from: 'claude', to: { agentId: 'codex' }, category: 'rate_limit' }
  })
})

it('shows only the numbers a reply came with', async () => {
  const empty = { agentId: 'codex', model: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null,
    contextTokens: null, contextWindow: null, contextPercent: null, costUsd: null }
  const total = { ...empty, last: empty, replies: 3, repliesWithCost: 0 }
  await mount(<BotChat />, (command) => {
    if (command === 'threads_list') return [{ ...thread, usage: total }]
    if (command === 'thread_messages') return [
      { ...row, id: 1, usage: { ...empty, inputTokens: 12_340, outputTokens: 0, cacheReadTokens: 900, contextPercent: 25, costUsd: 0.004 } },
      { ...row, id: 2, usage: { ...empty, inputTokens: 900 } }, { ...row, id: 3, usage: empty }, { ...row, id: 4, usage: null }
    ]
  })
  expect([...document.querySelectorAll('article footer')].map((node) => node.textContent)).toEqual([
    'Claude Code1.2s12.3k in · 0 out · 900 cached · 25% context · <$0.01', 'Claude Code1.2s900 in', 'Claude Code1.2s', 'Claude Code1.2s'
  ])
  expect(useApp.getState().usage[4]).toEqual(total)
})
