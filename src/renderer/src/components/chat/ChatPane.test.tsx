import { act } from 'react'
import { clock } from '@/lib/format'
import { emit } from '@tauri-apps/api/event'
import { expect, it } from 'vitest'
import type { Limit } from '@/lib/ipc'
import { useAgentReports } from '@/lib/status-line'
import { DEFAULT_SETTINGS, useApp } from '@/store/app-store'
import { useChatQueue } from '@/lib/chat-queue'
import { button, fill, mount, pickOption, press, type as pressKey, workspace } from '@/test-fixture'
import { until } from '@/test-setup'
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
    if (command === 'skill_registry_list') {
      asked.push(args)
      return [{ id: 'bot:triage', name: 'triage', displayName: 'triage', description: '', source: 'bot', enabled: true, readonly: true }]
    }
  })
  expect(asked).toEqual([{ bot: 'rev' }])
  await press('Skills')
  expect(document.querySelector('[aria-label="Skill list"]')!.textContent).toContain('triage')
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
  expect(notes()).toEqual(['Claude Code cannot use news (sse).', 'codex cannot use mail (sse).'])
  messages = [{ ...row, fallback: { fellBack: true, primary: { agentId: 'claude' }, actual: { agentId: 'codex' }, category: 'rate_limit', attempts: [], limits: [second] } }]
  await act(() => emit('agent://done', { threadId: 4, messageId: 9, status: 'done', error: null }))
  expect(notes()).toEqual(['Claude Code cannot use news (sse).', 'codex cannot use mail (sse).'])
  expect(document.querySelector('article [aria-label="Limits of this agent"]')!.textContent).toBe('codex cannot use mail (sse).')
  expect(useApp.getState().chat).toEqual({
    kind: 'bot', scope: 'rev', threadId: 4, agentId: 'claude', mode: 'read', fallback: { from: 'claude', to: { agentId: 'codex' }, category: 'rate_limit' }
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
    '12.3k in · 0 out · 900 cached · 25% context · <$0.01', '900 in', '', ''
  ].map((usage) => `Claude Code${clock(0)}· 1 s${usage}`))
  expect(useApp.getState().usage[4]).toEqual(total)
})

/** The access picker beside the message box is the one place that marks full access. */
const marked = (): boolean => document.querySelector('[aria-label="Access"]')!.className.includes('text-destructive')

it('gives a chat full access only after a warning, marks the picker, and forgets it for the next chat', async () => {
  const calls: [string, unknown][] = []
  let threads: object[] = []
  await mount(<ChatPane kind="worktree" scope={workspace} placeholder="Ask" />, (command, args) => {
    calls.push([command, args])
    if (command === 'threads_list') return threads
    if (command === 'thread_create') {
      const made = { ...thread, ...(args as object), id: 8, title: 'Full chat', scope: workspace }
      threads = [made]
      return made
    }
    if (command === 'thread_messages') return threads.length === 0 ? [] : [{ ...row, id: 1, permissionMode: 'full' }, { ...row, id: 2, permissionMode: 'edit' }]
  })
  const created = () => calls.filter(([command]) => command === 'thread_create').map(([, args]) => (args as { mode: string }).mode)
  expect(marked()).toBe(false)

  await pickOption('Access', 'Full access')
  const dialog = document.querySelector('[role=dialog]')!
  expect(dialog.textContent).toMatch(/without a sandbox and without asking.*any command.*every file/)
  await press('Cancel', dialog)
  expect(marked()).toBe(false)

  await pickOption('Access', 'Full access')
  await press('Allow full access')
  expect(marked()).toBe(true)
  expect(useApp.getState().chat?.mode).toBe('full')
  expect(useApp.getState().settings.mode).not.toBe('full')
  await act(async () => useApp.setState({ ask: { kind: 'worktree', scope: workspace, prompt: 'go' } }))
  expect(created()).toEqual(['full'])
  // A reply says what it ran with only where that is not what the chat is set to now.
  const ranWith = () => [...document.querySelectorAll('article footer')].map((node) => /Full access|Workspace Edit/.exec(node.textContent!)?.[0])
  expect(ranWith()).toEqual([undefined, 'Workspace Edit'])

  await press('New chat')
  expect(marked()).toBe(false)
  await act(async () => useApp.setState({ ask: { kind: 'worktree', scope: workspace, prompt: 'again' } }))
  expect(created()).toEqual(['full', DEFAULT_SETTINGS.mode])
  expect(ranWith()).toEqual(['Full access', 'Workspace Edit'])
})

it('gives OpenCode the approval and the terminal of an agent with modes of its own', async () => {
  await mount(<ChatPane kind="worktree" scope={workspace} placeholder="Ask" />, (command) => {
    if (command === 'threads_list') return [{ ...thread, kind: 'worktree', scope: workspace, agentId: 'opencode', mode: 'ask', sessionRef: 'ses_1' }]
    if (command === 'thread_messages') return [{
      ...row, content: 'Plan', permissionMode: 'ask', sessionId: 'ses_1',
      toolCalls: [{ name: 'bash', status: 'failed', output: 'The user has specified a rule which prevents you from using this specific tool call.' }]
    }]
  })
  expect(document.body.textContent).toContain('bash · Permission blocked')
  expect(document.body.textContent).not.toContain('no native access controls')
  expect(button('Approve & Apply').disabled).toBe(false)
  expect(button('Open in Terminal').disabled).toBe(false)
})

it.each([['worktree', workspace], ['bot', 'rev']] as const)('leads from a blocked MCP tool of OpenCode to its permissions in a %s chat, and from no other tool', async (kind, scope) => {
  const failed = (id: number, name: string, extra: object = {}) =>
    ({ ...row, id, toolCalls: [{ name, status: 'failed', output: 'The user has specified a rule which prevents you from using this specific tool call.' }], ...extra })
  const byClaude = { fallback: { fellBack: true, primary: { agentId: 'opencode' }, actual: { agentId: 'claude' }, category: 'rate_limit', attempts: [] } }
  const expected: [name: string, offered: boolean, extra?: object][] = [
    ['my-files_read_file', true], ['a_b_list', true], ['team_search', true], ['mcp__catalog__read', true],
    // Its own tools, those of others, and names that only begin like a server.
    ['read_file', false], ['write_file', false], ['run_command', false], ['bash', false], ['apply_patch', false], ['plan_exit', false],
    ['my-filesystem_read', false], ['team', false], ['team_', false], ['team_search', false, byClaude], ['mcp__catalog__read', true, byClaude]
  ]
  await mount(<ChatPane kind={kind} scope={scope} placeholder="Ask" />, (command) => {
    if (command === 'threads_list') return [{ ...thread, kind, scope, agentId: 'opencode', mode: 'edit' }]
    if (command === 'thread_messages') return expected.map(([name, , extra], id) => failed(id, name, extra))
    // Servers named like the start of a tool that OpenCode brings itself.
    if (command === 'mcp_list') return ['my-files', 'a_b', 'apply', 'plan'].map((name) => ({ name }))
    if (command === 'project_mcp') return { sha256: 'x', trusted: true, names: ['team'] }
    if (command === 'bot_mcp') return { servers: ['my-files', 'a_b', 'team', 'apply', 'plan'].map((name) => ({ name })), missing: [] }
  })
  const notes = [...document.querySelectorAll<HTMLElement>('article > [role=status]')]
  expect(notes.map((note) => note.textContent!.includes('Manage MCP Permissions'))).toEqual(expected.map(([, offered]) => offered))
  await press('Manage MCP Permissions', notes[0])
  expect(useApp.getState()).toMatchObject({ skillsSection: 'mcp', settings: { page: 'skills' } })
})

it('names the reason of a fallback and everyone who was asked', async () => {
  const attempts = [{ agentId: 'claude', model: 'opus', category: 'rate_limit', error: 'limit' }, { agentId: 'codex', category: 'overloaded', error: 'busy' }]
  await mount(<BotChat />, (command) => {
    if (command === 'threads_list') return [thread]
    if (command === 'thread_messages') return [{ ...row, fallback: { fellBack: true, primary: attempts[0], actual: { agentId: 'gemini' }, category: 'rate_limit', attempts } }]
  })
  const badge = document.querySelector('article details')!
  expect(badge.querySelector('summary')!.textContent).toContain('claude → gemini (usage limit reached)')
  expect([...badge.querySelectorAll('li')].map((node) => node.textContent)).toEqual([
    'claude (opus) · usage limit reached · limit', 'codex · provider overloaded · busy', 'gemini · answered'
  ])
  expect(document.querySelector('[aria-label="All agents are cooling down"]')).toBeNull()
})

it('offers to end the cooldowns of the candidates when all of them are waiting', async () => {
  const calls: [string, unknown][] = []
  const attempts = [
    { agentId: 'claude', category: 'cooldown', reason: 'rate_limit', error: 'x', remainingMs: 7_200_000 },
    { agentId: 'codex', model: 'gpt', category: 'cooldown', reason: 'overloaded', error: 'x', remainingMs: 300_000 }
  ]
  await mount(<BotChat />, (command, args) => {
    calls.push([command, args])
    if (command === 'threads_list') return [thread]
    if (command === 'thread_messages') return [{ ...row, status: 'failed', content: '', createdAt: Date.now(), fallback: { fellBack: false, primary: attempts[0], actual: null, category: 'cooldown', attempts } }]
    if (command === 'cooldown_list') return [
      { agentId: 'claude', model: '', account: 'work', reason: 'rate_limit', remainingMs: 1 },
      { agentId: 'codex', model: 'other', account: '', reason: 'rate_limit', remainingMs: 1 }
    ]
  })
  const note = document.querySelector<HTMLElement>('[aria-label="All agents are cooling down"]')!
  expect(note.textContent).toMatch(/free again in 5 min.*claude · usage limit reached.*codex \(gpt\) · provider overloaded/)
  expect(calls.some(([command]) => command.startsWith('cooldown_'))).toBe(false)
  await press('End these cooldowns', note)
  expect(calls.filter(([command]) => command === 'cooldown_reset')).toEqual([['cooldown_reset', { agent: 'claude', model: '', account: 'work' }]])
  expect(note.textContent).toContain('Send the message again')
})

it('keeps what is typed while a message is being sent', async () => {
  let sent: (() => void) | undefined
  await mount(<ChatPane kind="worktree" scope="/w/typing" placeholder="Ask" />, (command) => {
    if (command === 'threads_list') return [{ ...thread, kind: 'worktree', scope: '/w/typing' }]
    if (command === 'thread_messages') return []
    if (command === 'chat_submit') return new Promise<void>((resolve) => { sent = resolve })
  })
  await fill('Message', 'first')
  await press('Send')
  await fill('Message', 'first and second')
  await act(async () => sent!())
  expect(document.querySelector<HTMLTextAreaElement>('[aria-label="Message"]')!.value).toBe('first and second')
})

it('keeps what is typed while a decision is on its way', async () => {
  let decided: (() => void) | undefined
  const scope = '/w/deciding'
  await mount(<ChatPane kind="worktree" scope={scope} placeholder="Ask" />, (command) => {
    if (command === 'threads_list') return [{ ...thread, kind: 'worktree', scope, mode: 'ask' }]
    if (command === 'thread_messages') return [{ ...row, permissionMode: 'ask', sessionId: 's' }]
    if (command === 'chat_decide') return new Promise<void>((resolve) => { decided = resolve })
  })
  await press('Approve & Apply')
  await fill('Message', 'and then')
  await act(async () => decided!())
  expect(document.querySelector<HTMLTextAreaElement>('[aria-label="Message"]')!.value).toBe('and then')
})

function Queueing() {
  useChatQueue()
  return <ChatPane kind="worktree" scope="/w/queue" placeholder="Ask" />
}

/** A chat whose reply runs until it is stopped or `end` is called. */
async function busy(mode = 'edit') {
  const calls: [string, unknown][] = []
  let last = { ...row, status: 'running', permissionMode: mode, sessionId: 's' }
  const end = (status: string) => act(async () => {
    last = { ...last, status }
    await emit('agent://done', { threadId: 4, messageId: 9, status, error: null })
  })
  await mount(<Queueing />, (command, args) => {
    calls.push([command, args])
    if (command === 'threads_list') return [{ ...thread, kind: 'worktree', scope: '/w/queue', mode }]
    if (command === 'thread_messages') return [last]
    if (command === 'chat_send') last = { ...last, id: last.id + 2, status: 'running' }
  })
  const box = document.querySelector('[aria-label="Message"]')!
  const say = async (text: string, init: KeyboardEventInit = {}) => {
    await fill('Message', text)
    await pressKey('Enter', init, box)
  }
  return { end, say, sent: () => calls.filter(([name]) => name === 'chat_send').map(([, args]) => (args as { message: string }).message),
    stopped: () => calls.some(([name]) => name === 'chat_cancel') }
}
const waitingTexts = () => [...document.querySelectorAll('[aria-label="Waiting messages"] li')].map((node) => node.textContent)

it('lets messages wait for the reply and sends them one by one', async () => {
  const { end, say, sent, stopped } = await busy()
  await say('first')
  await say('second')
  expect(waitingTexts()).toHaveLength(2)
  expect([sent(), stopped()]).toEqual([[], false])
  await end('done')
  await until('the first', () => sent().length === 1)
  await end('done')
  await until('the second', () => sent().length === 2)
  expect(sent()).toEqual(['first', 'second'])
  expect(waitingTexts()).toEqual([])
})

it('steers with Ctrl+Enter: stops the reply and sends ahead of what waits', async () => {
  const { end, say, sent, stopped } = await busy()
  await say('later')
  await say('turn left', { ctrlKey: true })
  await until('the stop', stopped)
  expect(sent()).toEqual([])
  await end('cancelled')
  await until('the steering message', () => sent().length > 0)
  expect([stopped(), sent()]).toEqual([true, ['turn left']])
  expect(waitingTexts()).toHaveLength(1)
})

it('holds what waits after the user stopped the reply', async () => {
  const stoppedChat = await busy()
  await stoppedChat.say('later')
  await stoppedChat.end('cancelled')
  expect(stoppedChat.sent()).toEqual([])
  expect(waitingTexts()).toHaveLength(1)
  await press('Send now')
  await until('the message', () => stoppedChat.sent().length === 1)
})

it('does not pass over a plan that waits for approval', async () => {
  const { say, end, sent } = await busy('ask')
  await say('later')
  await end('done')
  expect(sent()).toEqual([])
  expect(button('Approve & Apply').disabled).toBe(false)
})
