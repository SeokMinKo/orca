import { emit } from '@tauri-apps/api/event'
import { act } from 'react'
import { expect, it } from 'vitest'
import type { UnifiedSkill } from '@/lib/ipc'
import { useApp } from '@/store/app-store'
import { button, fill, mount, pickOption, press, workspace } from '@/test-fixture'
import { until } from '@/test-setup'
import { PageChat } from '../sidecar/SidecarBrowserChat'
import { ChatPane } from './ChatPane'

const skill = (id: string, name: string, extra: Partial<UnifiedSkill>): UnifiedSkill => ({
  id, name, displayName: name, description: '', source: 'skill_md', scope: 'global', scopeId: null, readonly: true, enabled: true,
  path: null, execution: { kind: 'prompt_markdown', path: '/s' }, createdAt: null, updatedAt: null, ...extra
})
const recorded = skill('user:login', 'login-flow', { displayName: '로그인', description: 'Signs in', source: 'browser_action', readonly: false,
  execution: { kind: 'browser_action', recordingId: 'r', stepsRef: 'r/s', allowedOrigins: [], vaultRefs: ['vault://work'] } })
const all = [recorded, skill('md:review', 'review', { description: 'Checks a diff' }), skill('bot:triage', 'triage', { source: 'bot' }),
  skill('ws:deploy', 'deploy', { source: 'workspace' }), skill('md:off', 'off', { enabled: false })]
const efforts = ['low', 'high'].map((value) => ({ value, description: value }))
const settings = [
  { agentId: 'claude', name: 'Claude Code', custom: false, supportsEffort: true, supportedEfforts: efforts, modelArgument: '--model', effortArgument: '--effort', model: 'opus', effort: 'high' },
  { agentId: 'gemini', name: 'Gemini CLI', custom: false, supportsEffort: false, supportedEfforts: [], modelArgument: '--model', effortArgument: null, model: null, effort: null }
]
const bot = { slug: 'rev', name: 'Rev', agentId: 'claude', mode: 'read', model: null, effort: null, fallbackModels: [] }
const agents = [{ id: 'claude', name: 'Claude Code' }, { id: 'gemini', name: 'Gemini CLI' }].map((a) => ({ ...a, path: '/bin/x', command: 'x', args: [], version: '1', custom: false,
  mcp: { stdio: true, http: true, sse: true, allowTools: true } }))

type Case = { name: string; bot: boolean; page: boolean }
const cases: Case[] = [
  { name: 'worktree chat', bot: false, page: false }, { name: 'bot chat', bot: true, page: false },
  { name: 'page chat with a CLI', bot: false, page: true }, { name: 'page chat with a bot', bot: true, page: true }
]

async function open(at: Case, { thread = false, running = false, skills = all }: { thread?: boolean; running?: boolean; skills?: UnifiedSkill[] } = {}) {
  const calls: [string, Record<string, unknown>][] = []
  let list = skills
  let threads = thread ? [{ id: 4, kind: at.bot ? 'bot' : 'worktree', scope: at.bot ? 'rev' : workspace, title: 'T', agentId: 'claude', mode: 'read', model: null, effort: null, sessionRef: 's', updatedAt: 0 }] : []
  let busy = running
  const answer = (command: string, raw: unknown): unknown => {
    const args = raw as Record<string, unknown>
    calls.push([command, args])
    switch (command) {
      case 'agents_list': return agents
      case 'bots_list': return [bot]
      case 'agent_settings_list': return settings
      case 'models_list': return { models: [{ model: 'sonnet', source: 'builtin' }], warnings: [] }
      case 'skill_registry_list': return list
      case 'threads_list': return threads
      case 'thread_messages': return busy ? [{ id: 9, threadId: 4, role: 'assistant', content: '', tools: [], status: 'running', error: null, durationMs: null, createdAt: 0 }] : []
      case 'thread_create': threads = [{ id: 4, title: 'T', model: null, effort: null, sessionRef: null, updatedAt: 0, ...args } as never]; return threads[0]
      case 'thread_update': case 'thread_model_set': threads = threads.map((t) => ({ ...t, ...args })); return threads[0]
      case 'user_skill_rename': {
        const next = { ...recorded, displayName: args.displayName as string, name: args.name as string }
        list = list.map((s) => (s.id === next.id ? next : s))
        return next
      }
    }
  }
  const initial = at.bot ? { kind: 'bot' as const, id: 'rev' } : { kind: 'cli' as const, id: 'claude' }
  await mount(at.page ? <PageChat initial={initial} save={() => undefined} />
    : at.bot ? <ChatPane kind="bot" scope="rev" defaults={{ agentId: 'claude', mode: 'read' }} placeholder="Ask" />
      : <ChatPane kind="worktree" scope={workspace} placeholder="Ask" />, answer)
  await act(async () => useApp.setState({ agents }))
  return { calls, of: (name: string) => calls.filter(([n]) => n === name).map(([, args]) => args), finish: () => { busy = false } }
}
const box = (at: Case) => document.querySelector<HTMLTextAreaElement>(`textarea[aria-label=${at.page ? 'Question' : 'Message'}]`)!
const control = (label: string) => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!
const rows = () => [...document.querySelectorAll('[aria-label="Skill list"] [role=option]')]
const list = () => document.querySelector('[aria-label="Skill list"]')

/** Types at the end, as a person does: the caret goes along. */
async function type(at: Case, text: string): Promise<void> {
  const node = box(at)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(node, text)
    node.setSelectionRange(text.length, text.length)
    node.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const key = (node: Element, name: string) => act(async () => {
  node.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }))
})
const send = (at: Case) => press(at.page ? 'Send question' : 'Send')
const sentBy = (at: Case) => (at.page ? 'browser_chat_send' : 'chat_submit')

it.each(cases)('lets every choice be made in an idle $name and sends it with the next turn', async (at) => {
  const { of } = await open(at)
  for (const label of ['Access', 'Model and effort', 'Skills']) expect(control(label).disabled, label).toBe(false)
  await pickOption('Access', 'Workspace Edit')
  await press('Model and effort')
  await fill('Chat model', 'sonnet')
  await fill('Chat effort', 'low')
  await key(control('Chat model'), 'Escape')
  await type(at, 'Check @review this')
  await send(at)
  expect(of('thread_create')[0]).toMatchObject({ kind: at.bot ? 'bot' : 'worktree', scope: at.bot ? 'rev' : workspace, agentId: 'claude', mode: 'edit', model: 'sonnet', effort: 'low' })
  const [sent] = of(sentBy(at))
  expect(sent.threadId).toBe(4)
  const input = (at.page ? sent : sent.input) as { options?: object }
  expect(input).toMatchObject({ message: 'Check @review this', options: { skills: ['md:review'] } })
  // A bot would otherwise answer with its own agent and access.
  if (at.bot || at.page) expect(input.options).toMatchObject({ agentId: 'claude', mode: 'edit' })
})

it('keeps a draft editable during agent detection and submits it only after explicit ready Enter', async () => {
  const calls: string[] = []
  const scope = '/w/qa-scene-readiness'
  await mount(<ChatPane kind="worktree" scope={scope} placeholder="Ask" />, (command, args) => {
    calls.push(command)
    if (command === 'threads_list') return []
    if (command === 'thread_create') return { id: 20, ...(args as object) }
    if (command === 'thread_messages') return []
  })
  await act(async () => useApp.setState({ agents: null }))
  await fill('Message', 'held draft')
  const field = box(cases[0])
  await key(field, 'Enter')
  expect(field.value).toBe('held draft')
  expect(button('Send').disabled).toBe(true)
  expect(document.body.textContent).toContain('Checking installed agents')
  expect(calls).not.toContain('thread_create')
  await act(async () => useApp.setState({ agents }))
  expect(field.value).toBe('held draft')
  expect(button('Send').disabled).toBe(false)
  expect(calls).not.toContain('chat_submit')
  await key(field, 'Enter')
  expect(calls.filter((call) => call === 'thread_create')).toHaveLength(1)
  expect(calls.filter((call) => call === 'chat_submit')).toHaveLength(1)
})

it.each(cases.filter(({ page }) => !page))('locks the choices of a running $name and says why', async (at) => {
  const { finish } = await open(at, { thread: true, running: true })
  for (const label of ['Agent', 'Access', 'Model and effort']) {
    expect(control(label).disabled, label).toBe(true)
    expect(control(label).closest('[title]')!.getAttribute('title'), label).toBe('Agent, access, and model settings are locked during this reply')
  }
  expect(document.body.textContent).toContain('Agent, access, and model settings are locked during this reply')
  // What the next message picks can be prepared meanwhile.
  expect(control('Skills').disabled).toBe(false)
  await type(at, 'next request')
  expect(button('Add to waiting requests').disabled).toBe(false)
  await type(at, '')
  finish()
  await act(() => emit('agent://done', { threadId: 4, messageId: 9, status: 'done', error: null }))
  await until('unlocked', () => !control('Access').disabled)
  expect([control('Agent').disabled, control('Model and effort').disabled]).toEqual([false, false])
})

it('locks a page chat while its answer is on the way', async () => {
  const at = cases[3]
  let status = 'running'
  await mount(<PageChat initial={{ kind: 'bot', id: 'rev' }} save={() => undefined} />, (command) => {
    if (command === 'agents_list') return agents
    if (command === 'bots_list') return [bot]
    if (command === 'agent_settings_list') return settings
    if (command === 'skill_registry_list') return []
    if (command === 'thread_create') return { id: 4 }
    if (command === 'thread_messages') return [{ id: 1, role: 'user', status: 'done', content: 'Hi', tools: [] }, { id: 2, role: 'assistant', status, content: 'x', tools: [] }]
  })
  await type(at, 'Hi')
  await send(at)
  await until('locked', () => control('Access').disabled)
  expect([control('Model and effort').disabled, control('Access').closest('[title]')!.getAttribute('title')]).toEqual([true, 'Locked until this reply is done'])
  await type(at, 'Next')
  expect(button('Send question').disabled).toBe(true)
  status = 'done'
  await act(() => emit('agent://done', { threadId: 4, messageId: 2, status: 'done', error: null }))
  await until('unlocked', () => !control('Access').disabled)
})

it('changes agent, access and model of a chat that exists, and the core hears each', async () => {
  const { of } = await open(cases[1], { thread: true })
  await pickOption('Agent', 'Gemini CLI')
  expect(of('thread_update').at(-1)).toMatchObject({ id: 4, agentId: 'gemini', mode: 'read' })
  await press('Model and effort')
  const effort = control('Chat effort') as unknown as HTMLSelectElement
  expect([effort.disabled, effort.selectedOptions[0].textContent]).toEqual([true, '미지원 (기본값)'])
  await fill('Chat model', 'sonnet')
  expect(of('thread_model_set').at(-1)).toEqual({ id: 4, model: 'sonnet', effort: null })
  await type(cases[1], 'Go')
  await send(cases[1])
  expect(of('chat_submit')[0]).toMatchObject({ threadId: 4, input: { message: 'Go', options: { agentId: 'gemini', mode: 'read' } } })
})

it('shows what a chat inherits and refuses a model name that would be a flag', async () => {
  const { of } = await open(cases[0])
  expect(control('Model and effort').textContent).toBe('opus · high')
  await press('Model and effort')
  expect([...document.querySelectorAll('[aria-label="Chat model"] option')][0].textContent).toBe('기본값 (opus)')
  expect([...document.querySelectorAll('[aria-label="Chat effort"] option')][0].textContent).toBe('기본값 (high)')
  await fill('Chat model', ' custom')
  for (const bad of ['--evil', '-m', 'a b', 'a/../b']) {
    await fill('Chat custom model', bad)
    await press('Apply')
    expect(document.querySelector('[role=dialog] [role=alert]')!.textContent, bad).toContain('is not a model name')
  }
  await fill('Chat custom model', 'provider/model-1')
  await press('Apply')
  expect(control('Model and effort').textContent).toBe('provider/model-1 · high')
  expect(of('thread_model_set')).toEqual([])
})

it('asks before a CLI without permission controls runs, also in a page chat', async () => {
  const at = cases[2]
  const { of } = await open(at)
  await fill('Page agent', 'cli:gemini')
  await pickOption('Access', 'Ask')
  await type(at, 'Do @review')
  await send(at)
  expect(of('browser_chat_send')).toEqual([])
  expect(document.querySelector('[aria-label=Approval]')!.textContent).toContain('no permission controls')
  // Skills picker button and chips stay consistently locked during approval confirmation.
  expect(control('Skills').disabled).toBe(true)
  expect(document.querySelector<HTMLButtonElement>('[aria-label="Remove skill review"]')!.disabled).toBe(true)
  await press('Approve & Apply')
  expect(of('chat_decide')[0]).toEqual({ threadId: 4, messageId: 0, accept: true, message: 'Do @review',
    options: { agentId: 'gemini', mode: 'ask', skills: ['md:review'], context: { kind: 'browser' }, includeContext: true } })
  expect(box(at).value).toBe('')
})

it('reloads @ browser skills immediately when browser:actions-changed fires', async () => {
  const at = cases[0]
  let current = [recorded]
  await mount(<ChatPane kind="worktree" scope={workspace} placeholder="Ask" />, (command) => {
    if (command === 'agents_list') return agents
    if (command === 'bots_list') return [bot]
    if (command === 'agent_settings_list') return settings
    if (command === 'skill_registry_list') return current
    if (command === 'threads_list') return []
  })
  await act(async () => useApp.setState({ agents }))
  current = [
    { ...recorded, name: 'office-flow', displayName: '사내 자동 로그인' }
  ]
  await act(async () => emit('browser:actions-changed', { actionId: 'act-1' }))
  await type(at, '@office')
  await until('updated browser skill in @ popover', () =>
    document.querySelector('[aria-label="Skill list"] [role=option]')?.textContent?.includes('사내 자동 로그인'))
  expect(rows()[0].querySelector('[data-slot=badge]')!.textContent).toBe('Browser')
})

it.each(cases)('keeps the Skills button and its list outside anything that could clip or cover them in a $name', async (at) => {
  await open(at, { skills: [] })
  const trigger = button('Skills')
  expect([trigger.disabled, trigger.hidden]).toEqual([false, false])
  await press('Skills')
  const panel = document.querySelector<HTMLElement>('[role=dialog][aria-label=Skills]')!
  expect(panel.parentElement).toBe(document.body)
  expect(panel.className).toMatch(/\bfixed\b.*\bz-\[60\]/)
  expect(panel.textContent).toContain('No skills yet')
  await key(control('Search skills'), 'Escape')
  expect([list(), document.activeElement]).toEqual([null, trigger])
})

it.each(cases)('finds a skill after @ by keyboard in a $name', async (at) => {
  const { of } = await open(at)
  await type(at, 'mail user@example.com')
  await type(at, 'mail user@rev')
  expect(list(), 'an address opened the list').toBeNull()
  await type(at, 'please @')
  expect(rows()).toHaveLength(5)
  expect(rows().map((row) => row.querySelector('[data-slot=badge]')!.textContent)).toEqual(['Browser', 'SKILL.md', 'Bot', 'Workspace', 'SKILL.md'])
  const active = () => document.querySelector('[role=option][aria-selected=true]')!
  expect([active().textContent, box(at).getAttribute('aria-activedescendant')]).toEqual([expect.stringContaining('로그인'), active().id])
  await key(box(at), 'ArrowDown')
  expect(active().textContent).toContain('review')
  await key(box(at), 'ArrowUp')
  await key(box(at), 'ArrowUp')
  // Around the end, past what is switched off.
  expect(active().textContent).toContain('deploy')
  await key(box(at), 'Escape')
  expect(list()).toBeNull()
  await type(at, 'please @로')
  expect(list(), 'opened again after Escape').toBeNull()
  await type(at, 'please ')
  await type(at, 'please @signs')
  expect(rows().map((row) => row.id)).toHaveLength(1)
  await key(box(at), 'Tab')
  expect([box(at).value, list()]).toEqual(['please @login-flow ', null])
  await type(at, 'please @login-flow and @dep')
  await key(box(at), 'Enter')
  expect(box(at).value).toBe('please @login-flow and @deploy ')
  expect([...document.querySelectorAll('[aria-label="Picked skills"] li')].map((li) => li.textContent)).toEqual(['로그인Browser', 'deployWorkspace'])
  expect(of(sentBy(at)), 'Enter sent the message').toEqual([])
  await press('Remove skill deploy')
  expect(box(at).value).toBe('please @login-flow and ')
  await send(at)
  const [sent] = of(sentBy(at))
  expect(at.page ? sent : sent.input).toMatchObject({ message: 'please @login-flow and', options: { skills: ['user:login'] } })
})

it('picks several skills with the mouse and renames a recorded one without losing it', async () => {
  const at = cases[1]
  const { of } = await open(at)
  expect(of('skill_registry_list')[0]).toEqual({ bot: 'rev' })
  await press('Skills')
  expect(document.querySelectorAll('[aria-label^="Rename "]')).toHaveLength(1)
  await act(async () => (rows()[0] as HTMLElement).click())
  await act(async () => (rows()[2] as HTMLElement).click())
  await act(async () => (rows()[4] as HTMLElement).click())
  expect(box(at).value.trim().split(/\s+/).sort()).toEqual(['@login-flow', '@triage'])
  await press('Rename 로그인')
  await fill('Skill title', '사내 로그인')
  await fill('Skill name', 'sign-in')
  await press('Rename')
  expect(of('user_skill_rename')).toEqual([{ id: 'user:login', displayName: '사내 로그인', name: 'sign-in' }])
  expect(box(at).value).toContain('@sign-in')
  expect(document.querySelector('[aria-label="Picked skills"]')!.textContent).toContain('사내 로그인')
  await act(async () => (rows()[2] as HTMLElement).click())
  expect(box(at).value).not.toContain('@triage')
  await key(control('Search skills'), 'Escape')
  await send(at)
  expect((of('chat_submit')[0].input as { options: { skills: string[] } }).options.skills).toEqual(['user:login'])
})

it.each(['idle', 'waiting', 'steer'] as const)('retains each chat’s independent context choice when submitting %s', async (intent) => {
  const scope = '/synthetic/context-' + intent
  const chats = [71, 72].map(id => ({ id, kind: 'worktree', scope, title: 'QA ' + id, agentId: 'claude', mode: 'read' }))
  const sent: Array<{ threadId: number; input: { message: string; steer: boolean; options?: Record<string, unknown> } }> = []
  let routeActive = true
  let steerable = true
  await mount(<ChatPane kind="worktree" scope={scope} placeholder="Ask" />, (command, args) => {
    if (command === 'threads_list') return chats
    if (command === 'thread_messages') return routeActive ? [{ id: 7, role: 'assistant', status: 'running', content: '', tools: [] }] : []
    if (command === 'chat_queue_state') return { entries: [], target: routeActive && steerable ? { replyId: 7, turn: 'qa-turn' } : null }
    if (command === 'chat_submit') sent.push(args as typeof sent[number])
  })
  await act(async () => useApp.setState({ agents }))
  const attach = async (which: string) => act(async () => useApp.setState({
    ask: { kind: 'worktree', scope, prompt: 'draft ' + which, context: { kind: 'file', label: 'view ' + which, path: '/synthetic/' + which, content: 'synthetic file body ' + which } }
  }))
  const select = async (id: number) => {
    await act(async () => useApp.setState({ openChat: { id, workspace: scope } }))
    await until('chat selected', () => box(cases[0]).value === (id === 71 ? 'draft A' : 'draft B') || (id === 72 && !box(cases[0]).value))
  }
  await attach('A')
  await press('컨텍스트 첨부')
  await select(72)
  await attach('B')
  expect(control('컨텍스트 첨부').getAttribute('aria-pressed')).toBe('true')
  await select(71)
  expect(document.body.textContent).toContain('view A')
  expect(document.body.textContent).not.toContain('view B')
  if (intent === 'idle') {
    routeActive = false
    steerable = false
    await act(() => emit('agent://done', { threadId: 71, messageId: 7, status: 'done', error: null }))
    await act(() => emit('agent://steering', { threadId: 71, messageId: 7, ready: false }))
  }
  await act(async () => {
    box(cases[0]).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: intent === 'steer', bubbles: true, cancelable: true }))
  })
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatchObject({ threadId: 71, input: { steer: intent === 'steer', message: 'draft A' } })
  expect(sent[0].input.options).toEqual({ includeContext: false })
  await select(72)
  expect(control('컨텍스트 첨부').getAttribute('aria-pressed')).toBe('true')
  await key(box(cases[0]), 'Enter')
  expect(sent[1]).toMatchObject({ threadId: 72, input: { message: 'draft B', options: { includeContext: true, context: { path: '/synthetic/B', content: 'synthetic file body B' } } } })
})

it('keeps an excluded attachment excluded after creating the chat and retrying a failed submission', async () => {
  const scope = '/synthetic/context-new'
  let thread: object | null = null
  const attempts: Array<{ input: { options: Record<string, unknown> } }> = []
  await mount(<ChatPane kind="worktree" scope={scope} placeholder="Ask" />, (command, args) => {
    if (command === 'threads_list') return thread ? [thread] : []
    if (command === 'thread_create') {
      thread = { id: 73, ...(args as object) }
      return thread
    }
    if (command === 'thread_messages') return []
    if (command === 'chat_submit') {
      attempts.push(args as typeof attempts[number])
      if (attempts.length === 1) throw Error('synthetic unavailable')
    }
  })
  await act(async () => useApp.setState({ agents: [] }))
  await act(async () => useApp.setState({
    ask: { kind: 'worktree', scope, prompt: 'retained draft', context: { kind: 'file', label: 'private view', path: '/synthetic/private', content: 'private file body' } }
  }))
  await until('attached in the new draft', () => !!control('컨텍스트 첨부'))
  await press('컨텍스트 첨부')
  await act(async () => useApp.setState({ agents }))
  await key(box(cases[0]), 'Enter')
  await until('failed submission remains editable', () => button('Send').disabled === false)
  expect(box(cases[0]).value).toBe('retained draft')
  expect(control('컨텍스트 첨부').getAttribute('aria-pressed')).toBe('false')
  await key(box(cases[0]), 'Enter')
  expect(attempts.map(attempt => attempt.input.options)).toEqual([{ includeContext: false }, { includeContext: false }])
})

it('keeps a draft and its waiting row when a running reply has no Steer target', async () => {
  const scope = '/synthetic/unsupported-steering'
  const calls: string[] = []
  await mount(<ChatPane kind="worktree" scope={scope} placeholder="Ask" />, (command) => {
    calls.push(command)
    if (command === 'threads_list') return [{ id: 74, agentId: 'claude', mode: 'ask' }]
    if (command === 'thread_messages') return [{ id: 75, role: 'assistant', status: 'running', content: '', tools: [] }]
    if (command === 'chat_queue_state') return { target: null, entries: [{ key: 'queued', stage: 'waiting', message: 'waiting request' }] }
  })
  await act(async () => useApp.setState({ agents }))
  await fill('Message', 'draft to retain')
  expect(box(cases[0]).placeholder).toBe('Enter waits for this reply')
  expect(box(cases[0]).placeholder).not.toContain('Ctrl+Enter')
  await act(async () => {
    box(cases[0]).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }))
  })
  expect(box(cases[0]).value).toBe('draft to retain')
  expect(document.querySelector('[aria-label="Waiting requests"]')?.textContent).toContain('waiting request')
  expect(button('Steer').disabled).toBe(true)
  expect(calls).not.toContain('chat_submit')
  expect(document.body.textContent).toContain('Steer is unavailable during plan execution and resumed replies.')
  await key(box(cases[0]), 'Enter')
  expect(calls.filter(call => call === 'chat_submit')).toHaveLength(1)
})

it('shows the Ctrl+Enter steer hint in the placeholder only when a live Steer target exists', async () => {
  const scope = '/synthetic/steer-placeholder'
  let steerable = true
  await mount(<ChatPane kind="worktree" scope={scope} placeholder="Ask" />, (command) => {
    if (command === 'threads_list') return [{ id: 76, kind: 'worktree', scope, title: 'Steer', agentId: 'codex', mode: 'read' }]
    if (command === 'thread_messages') return [{ id: 77, role: 'assistant', status: 'running', content: '', tools: [] }]
    if (command === 'chat_queue_state') return { target: steerable ? { replyId: 77, turn: 'turn-live' } : null, entries: [] }
  })
  await act(async () => useApp.setState({ agents }))
  expect(box(cases[0]).placeholder).toBe('Enter waits for this reply · Ctrl+Enter steers it now')
  expect(document.body.textContent).not.toContain('Steer needs a live Codex chat turn')

  steerable = false
  await act(() => emit('agent://steering', { threadId: 76, messageId: 77, ready: false }))
  await until('placeholder without steer hint', () => box(cases[0]).placeholder === 'Enter waits for this reply')
  expect(document.body.textContent).toContain('Steer needs a live Codex chat turn')
})

it('keeps a failed waiting submission and its retry ID in the original chat while another chat steers', async () => {
  const scope = '/synthetic/integration-submit'
  const first = 591
  const second = 592
  const chats = [first, second].map(id => ({ id, kind: 'worktree', scope, title: 'Same title', agentId: 'claude', mode: 'read' }))
  const calls: Array<{ threadId: number; input: { requestId: string; message: string; steer: boolean; target?: { replyId: number; turn: string } } }> = []
  let failFirst: ((error: Error) => void) | undefined
  await mount(<ChatPane kind="worktree" scope={scope} placeholder="Ask" />, (command, args) => {
    if (command === 'threads_list') return chats
    if (command === 'thread_messages') {
      const { id } = args as { id: number }
      return [{ id: id + 10, threadId: id, role: 'assistant', status: 'running', content: '', tools: [] }]
    }
    if (command === 'chat_queue_state') {
      const { threadId } = args as { threadId: number }
      return { entries: [], target: { replyId: threadId + 10, turn: 'turn-' + threadId } }
    }
    if (command === 'chat_submit') {
      const call = args as typeof calls[number]
      calls.push(call)
      if (calls.length === 1) return new Promise<void>((_resolve, reject) => { failFirst = reject })
    }
  })
  await act(async () => useApp.setState({ agents }))
  const select = (id: number) => act(async () => useApp.setState({ openChat: { id, workspace: scope } }))
  await fill('Message', 'wait only in the first chat')
  await press('Add to waiting requests')
  expect(failFirst).toBeDefined()
  await select(second)
  await fill('Message', 'steer only the second chat')
  await act(async () => {
    box(cases[0]).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }))
  })
  expect(calls).toHaveLength(2)
  expect(calls[1]).toMatchObject({ threadId: second, input: {
    steer: true, message: 'steer only the second chat', target: { replyId: second + 10, turn: 'turn-' + second }
  } })
  await fill('Message', 'new draft in the second chat')
  await act(async () => failFirst!(Error('synthetic submit failure')))
  expect(box(cases[0]).value).toBe('new draft in the second chat')

  await select(first)
  expect(box(cases[0]).value).toBe('wait only in the first chat')
  await press('Add to waiting requests')
  expect(calls).toHaveLength(3)
  expect(calls[2]).toEqual(calls[0])
  await select(second)
  expect(box(cases[0]).value).toBe('new draft in the second chat')
})
