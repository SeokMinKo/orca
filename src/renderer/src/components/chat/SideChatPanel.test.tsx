import { emit } from '@tauri-apps/api/event'
import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Message, Thread, UnifiedSkill } from '@/lib/ipc'
import { clearSideChatDraft, clearSideChatDrafts, type SideChatMessage, type SideChatSendInput, type SideChatState } from '@/lib/sideChat'
import { useApp } from '@/store/app-store'
import { button, fill, message, mount, pickOption, press, workspace } from '@/test-fixture'
import { shows, until } from '@/test-setup'
import { SidecarDock } from '../sidecar/SidecarDock'
import { ChatPane } from './ChatPane'

const efforts = ['low', 'high'].map((value) => ({ value, description: value }))
const agents = [
  { id: 'claude', name: 'Claude Code' },
  { id: 'codex', name: 'Codex' },
  { id: 'gemini', name: 'Gemini CLI' }
].map((a) => ({
  ...a,
  path: `/bin/${a.id}`,
  command: a.id,
  args: [],
  version: '1.0.0',
  custom: false,
  mcp: { stdio: true, http: true, sse: true, allowTools: true }
}))

const agentSettings = [
  { agentId: 'claude', name: 'Claude Code', custom: false, supportsEffort: true, supportedEfforts: efforts, modelArgument: '--model', effortArgument: '--effort', model: 'sonnet', effort: 'low' },
  { agentId: 'codex', name: 'Codex', custom: false, supportsEffort: true, supportedEfforts: efforts, modelArgument: '-m', effortArgument: '-c', model: 'o4-mini', effort: 'low' },
  { agentId: 'gemini', name: 'Gemini CLI', custom: false, supportsEffort: false, supportedEfforts: [], modelArgument: '-m', effortArgument: null, model: null, effort: null }
]

const browserSkill: UnifiedSkill = {
  id: 'user:daily-sales',
  name: 'daily-sales',
  displayName: '매출 조회',
  description: 'Extracts daily sales',
  source: 'browser_action',
  scope: 'global',
  scopeId: null,
  readonly: false,
  enabled: true,
  path: null,
  execution: { kind: 'browser_action', recordingId: 'rec-1', stepsRef: 'rec-1/steps.json', allowedOrigins: ['http://127.0.0.1'], vaultRefs: [] },
  createdAt: null,
  updatedAt: null
}

function emptySideState(mainThreadId: number, overrides: Partial<SideChatState> = {}): SideChatState {
  return {
    mainThreadId,
    exists: false,
    agentId: 'claude',
    mode: 'read',
    model: null,
    effort: null,
    sessionRef: null,
    running: false,
    runningMessageId: null,
    pendingApprovalMessageId: null,
    updatedAt: null,
    messages: [],
    ...overrides
  }
}

function sideMsg(id: number, mainThreadId: number, role: 'user' | 'assistant', content: string, extra: Partial<SideChatMessage> = {}): SideChatMessage {
  return {
    id,
    mainThreadId,
    role,
    content,
    quotes: [],
    includeMainSnapshot: false,
    agentId: 'codex',
    model: 'gpt-5',
    effort: 'high',
    tools: [],
    toolCalls: [],
    sessionId: null,
    permissionMode: 'read',
    decided: false,
    status: 'done',
    error: null,
    durationMs: 42,
    usage: null,
    createdAt: Date.UTC(2026, 0, 1, 0, id),
    ...extra
  }
}

const sidePanel = () => document.querySelector<HTMLElement>('section[aria-label="사이드 챗"]')
const sideTextarea = () => sidePanel()?.querySelector<HTMLTextAreaElement>('textarea[aria-label="사이드 챗 메시지"]') ?? null
const mainTextarea = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!

async function typeInto(node: HTMLTextAreaElement, text: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(node, text)
    node.setSelectionRange(text.length, text.length)
    node.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function setupWorkspace({
  threads,
  messagesByThread,
  sideStates,
  skills = [browserSkill],
  onSideSend,
  onPromote
}: {
  threads?: Thread[]
  messagesByThread?: Record<number, Message[]>
  sideStates?: Record<number, SideChatState>
  skills?: UnifiedSkill[]
  onSideSend?: (input: SideChatSendInput, states: Record<number, SideChatState>) => number
  onPromote?: (mainThreadId: number, messageId?: number) => Thread
} = {}) {
  const calls: [string, Record<string, unknown>][] = []
  let skillList = skills
  const threadList: Thread[] = threads ?? [
    { id: 1, kind: 'worktree', scope: workspace, title: 'Main Chat 1', agentId: 'claude', mode: 'read', model: null, effort: null, sessionRef: 'main-sess-1', updatedAt: 100 } as Thread
  ]
  const msgsByThread: Record<number, Message[]> = messagesByThread ?? {
    1: [
      message(10, 'user', 'Explain the auth token flow in detail'),
      message(11, 'assistant', 'Tokens rotate every 15 minutes using HMAC signatures.')
    ]
  }
  const states: Record<number, SideChatState> = sideStates ?? { 1: emptySideState(1) }

  await mount(
    <div className="flex h-screen min-w-0">
      <ChatPane kind="worktree" scope={workspace} placeholder="Ask" />
      <SidecarDock />
    </div>,
    (command, raw) => {
      const args = (raw ?? {}) as Record<string, unknown>
      calls.push([command, args])
      switch (command) {
        case 'agents_list': return agents
        case 'agent_settings_list': return agentSettings
        case 'models_list': return { models: [{ model: 'gpt-5', source: 'builtin' }, { model: 'sonnet', source: 'builtin' }], warnings: [] }
        case 'skill_registry_list': return skillList
        case 'sidecar_list': case 'bots_list': case 'list_turn_pins': return []
        case 'threads_list': return [...threadList]
        case 'thread_messages': return msgsByThread[args.id as number] ?? []
        case 'side_chat_get': return states[args.mainThreadId as number] ?? emptySideState(args.mainThreadId as number)
        case 'side_chat_send': {
          const input = args.input as SideChatSendInput
          if (onSideSend) return onSideSend(input, states)
          const st = states[input.mainThreadId] ?? emptySideState(input.mainThreadId)
          const uid = st.messages.length + 101
          const aid = st.messages.length + 102
          states[input.mainThreadId] = {
            ...st,
            exists: true,
            agentId: input.agentId ?? st.agentId,
            mode: input.mode ?? st.mode,
            model: input.model ?? null,
            effort: input.effort ?? null,
            messages: [
              ...st.messages,
              sideMsg(uid, input.mainThreadId, 'user', input.message, {
                quotes: input.quotes ?? [],
                includeMainSnapshot: Boolean(input.includeMainSnapshot),
                agentId: input.agentId ?? st.agentId,
                model: input.model ?? null,
                effort: input.effort ?? null
              }),
              sideMsg(aid, input.mainThreadId, 'assistant', `Side answer for: ${input.message}`, {
                agentId: input.agentId ?? st.agentId,
                model: input.model ?? null,
                effort: input.effort ?? null,
                permissionMode: input.mode ?? 'read'
              })
            ]
          }
          return aid
        }
        case 'side_chat_cancel': {
          const id = args.mainThreadId as number
          if (states[id]) states[id] = { ...states[id], running: false, runningMessageId: null }
          return null
        }
        case 'side_chat_decide': {
          const id = args.mainThreadId as number
          if (states[id]) states[id] = { ...states[id], pendingApprovalMessageId: null }
          return 205
        }
        case 'side_chat_reset': {
          const id = args.mainThreadId as number
          states[id] = emptySideState(id)
          return null
        }
        case 'side_chat_promote': {
          const id = args.mainThreadId as number
          const mid = args.messageId as number | undefined
          const created = onPromote
            ? onPromote(id, mid)
            : ({ id: 99, kind: 'worktree', scope: workspace, title: 'Promoted Side Chat', agentId: 'codex', mode: 'read', model: 'gpt-5', effort: 'high', sessionRef: null, updatedAt: 999 } as Thread)
          threadList.unshift(created)
          msgsByThread[created.id] = [
            message(901, 'user', 'Promoted question', { threadId: created.id }),
            message(902, 'assistant', 'Promoted answer', { threadId: created.id })
          ]
          return created
        }
      }
    }
  )
  await act(async () => useApp.setState({ agents }))
  const firstText = msgsByThread[threadList[0].id]?.[0]?.content.slice(0, 14)
  if (firstText) await shows(firstText)
  return {
    calls,
    of: (cmd: string) => calls.filter(([c]) => c === cmd).map(([, a]) => a),
    states,
    setSkills: (next: UnifiedSkill[]) => { skillList = next }
  }
}

beforeEach(() => {
  clearSideChatDrafts()
})

afterEach(() => {
  vi.restoreAllMocks()
})

it('opens via per-message action, attaches quote chip, supports snapshot ON/OFF toggle and quote removal', async () => {
  const { of } = await setupWorkspace()
  // Click per-message "사이드 챗으로 물어보기" on the assistant message
  const assistantRow = document.querySelector<HTMLElement>('[data-message-id="11"]')!
  await press('사이드 챗으로 물어보기', assistantRow)
  await until('side chat opened', () => sidePanel() !== null)

  // Quote chip attached, snapshot defaults to OFF because an explicit quote was attached
  const quoteList = await until('quote chip', () => sidePanel()!.querySelector('[aria-label="첨부 인용"]'))
  expect(quoteList.textContent).toContain('Tokens rotate every 15 minutes')
  const snapBtn = button('최근 메인 맥락 스냅샷', sidePanel()!)
  expect(snapBtn.getAttribute('aria-pressed')).toBe('false')

  // Toggle snapshot ON
  await press('최근 메인 맥락 스냅샷', sidePanel()!)
  expect(snapBtn.getAttribute('aria-pressed')).toBe('true')

  // Send question with quote + snapshot ON
  await typeInto(sideTextarea()!, 'How is HMAC verified?')
  await press('사이드 챗 보내기', sidePanel()!)
  await until('side answer rendered', () => sidePanel()!.textContent?.includes('Side answer for: How is HMAC verified?'))

  const [sent] = of('side_chat_send')
  expect(sent.input).toMatchObject({
    mainThreadId: 1,
    message: 'How is HMAC verified?',
    mode: 'read',
    includeMainSnapshot: true,
    quotes: [{ messageId: 11, role: 'assistant', text: 'Tokens rotate every 15 minutes using HMAC signatures.' }]
  })

  // Opening without an explicit quote on a fresh thread defaults snapshot to ON
  clearSideChatDrafts()
  await press('사이드 챗 초기화', sidePanel()!)
  await until('snapshot defaults back ON', () => button('최근 메인 맥락 스냅샷', sidePanel()!).getAttribute('aria-pressed') === 'true')

  // Attach quote and remove it with x button
  await press('사이드 챗으로 물어보기', document.querySelector<HTMLElement>('[data-message-id="10"]')!)
  await until('user quote attached', () => sidePanel()!.querySelector('[aria-label="첨부 인용"]')?.textContent?.includes('Explain the auth token flow'))
  await press('인용 제거 1', sidePanel()!)
  expect(sidePanel()!.querySelector('[aria-label="첨부 인용"]')).toBeNull()
})

it('shows Airspace-safe floating quote menu on text drag selection and attaches excerpt to side chat', async () => {
  await setupWorkspace()
  const assistantRow = document.querySelector<HTMLElement>('[data-message-id="11"]')!
  const textNode = [...assistantRow.querySelectorAll('p')].find((p) => p.textContent?.includes('HMAC signatures'))!.firstChild!
  const range = document.createRange()
  range.setStart(textNode, 0)
  range.setEnd(textNode, textNode.textContent!.length)

  await act(async () => {
    const sel = window.getSelection()!
    sel.removeAllRanges()
    sel.addRange(range)
    document.querySelector('[role=log]')!.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
  })

  const menu = await until('floating quote menu', () =>
    document.querySelector<HTMLElement>('[data-slot="popover-content"][role="menu"][aria-label="선택 텍스트 인용"]')
  )
  expect(menu.textContent).toContain('사이드 챗에 인용')
  await act(async () => menu.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click())

  await until('side chat opened with selected quote', () =>
    sidePanel()?.querySelector('[aria-label="첨부 인용"]')?.textContent?.includes('HMAC signatures')
  )
  expect(document.querySelector('[aria-label="선택 텍스트 인용"]')).toBeNull()
})

it('picks independent agent, model, effort and @browser_action skill without altering main chat, and locks skills during confirm/running', async () => {
  const { of, setSkills } = await setupWorkspace()
  await press('사이드 챗  Ctrl+Shift+S')
  await until('side chat opened', () => sidePanel() !== null)

  // Default mode is read
  expect(sidePanel()!.querySelector('[aria-label="Access"]')?.textContent).toContain('Read only')

  // Switch Side Chat agent to Codex, model to gpt-5, effort to high, mode to Workspace Edit
  await pickOption('사이드 챗 에이전트', 'Codex')
  await press('Model and effort', sidePanel()!)
  await fill('Chat model', 'gpt-5')
  await fill('Chat effort', 'high')
  await act(async () => {
    document.querySelector('[aria-label="Chat model"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })

  // Main chat's Agent and Access MUST NOT have been changed!
  expect(of('thread_update')).toEqual([])
  expect(of('thread_model_set')).toEqual([])
  expect(document.querySelector('[aria-label="Agent"]')?.textContent).toContain('Claude Code')

  // Live reload browser skill on browser:actions-changed and pick via @
  setSkills([{ ...browserSkill, name: 'sales-v2', displayName: '매출 V2' }])
  await act(async () => emit('browser:actions-changed', { actionId: 'rec-1' }))
  await typeInto(sideTextarea()!, 'Check @sales')
  await until('browser skill in @ popover', () =>
    document.querySelector('[aria-label="Skill list"] [role="option"]')?.textContent?.includes('매출 V2')
  )
  await act(async () => {
    sideTextarea()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  expect(sideTextarea()!.value).toContain('@sales-v2 ')

  await press('사이드 챗 보내기', sidePanel()!)
  await until('side reply', () => sidePanel()!.textContent?.includes('Side answer for: Check @sales-v2'))
  expect(of('side_chat_send')[0].input).toMatchObject({
    mainThreadId: 1,
    agentId: 'codex',
    mode: 'read',
    model: 'gpt-5',
    effort: 'high',
    skills: ['user:daily-sales']
  })

  // Switch to non-native Gemini + Ask mode -> triggers inline confirm banner & locks Skills picker!
  await pickOption('사이드 챗 에이전트', 'Gemini CLI')
  await act(async () => {
    const accessBtn = sidePanel()!.querySelector<HTMLElement>('[role=combobox][aria-label="Access"]')!
    accessBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  const askOpt = await until('Ask option', () =>
    [...document.querySelectorAll<HTMLElement>('[role=option]')].find((el) => el.textContent?.startsWith('Ask'))
  )
  await act(async () => askOpt.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  await typeInto(sideTextarea()!, 'Run plan')
  await press('사이드 챗 보내기', sidePanel()!)
  await until('confirm banner', () => sidePanel()!.querySelector('[role="group"][aria-label="사이드 챗 승인"]'))
  expect(button('Skills', sidePanel()!).disabled).toBe(true)

  await press('Approve & Apply', sidePanel()!)
  expect(of('side_chat_decide')[0]).toMatchObject({ mainThreadId: 1, messageId: 0, accept: true })
})

it('streams side chat independently while main chat is running and ignores other threads events', async () => {
  const { of, states } = await setupWorkspace({
    messagesByThread: {
      1: [
        message(10, 'user', 'Main long task'),
        message(11, 'assistant', 'Main still streaming...', { status: 'running' })
      ]
    },
    onSideSend: (input, st) => {
      st[input.mainThreadId] = {
        ...emptySideState(input.mainThreadId),
        exists: true,
        running: true,
        runningMessageId: 502,
        messages: [
          sideMsg(501, input.mainThreadId, 'user', input.message),
          sideMsg(502, input.mainThreadId, 'assistant', '', { status: 'running' })
        ]
      }
      return 502
    }
  })

  await press('사이드 챗  Ctrl+Shift+S')
  await until('side chat opened', () => sidePanel() !== null)
  // Main chat is showing Stop while streaming, yet Side Chat can still send independently!
  expect(button('Stop')).toBeTruthy()
  expect(sideTextarea()!.disabled).toBe(false)

  await typeInto(sideTextarea()!, 'Parallel question')
  await press('사이드 챗 보내기', sidePanel()!)
  await until('side chat stop button', () => sidePanel()!.querySelector('[aria-label="사이드 챗 중지"]'))

  // Event for another thread (mainThreadId: 999) MUST be ignored
  await act(async () => emit('side-chat:chunk', { mainThreadId: 999, messageId: 502, text: 'LEAKED_OTHER_THREAD' }))
  await act(async () => emit('side-chat:chunk', { mainThreadId: 1, messageId: 502, text: 'Streamed chunk A ' }))
  await act(async () => emit('side-chat:chunk', { mainThreadId: 1, messageId: 502, text: 'chunk B' }))
  await until('streamed chunks visible', () => sidePanel()!.textContent?.includes('Streamed chunk A chunk B'))
  expect(sidePanel()!.textContent).not.toContain('LEAKED_OTHER_THREAD')

  // Stop button cancels side chat only
  await press('사이드 챗 중지', sidePanel()!)
  expect(of('side_chat_cancel')).toEqual([{ mainThreadId: 1 }])
  expect(of('chat_cancel')).toEqual([])

  // Complete side chat -> main chat messages untouched
  states[1] = {
    ...states[1],
    running: false,
    runningMessageId: null,
    messages: [
      sideMsg(501, 1, 'user', 'Parallel question'),
      sideMsg(502, 1, 'assistant', 'Streamed chunk A chunk B', { status: 'done' })
    ]
  }
  await act(async () => emit('side-chat:done', { mainThreadId: 1, messageId: 502, status: 'done', error: null }))
  await until('done actions visible', () => sidePanel()!.querySelector('[aria-label="메인으로 보내기"]'))
  expect(document.querySelector('[role=log][aria-label="Conversation"]')!.textContent).not.toContain('Streamed chunk A')
})

it('supports Copy, Send to Main (non-destructive), Promote to new thread, and Reset', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

  const { of } = await setupWorkspace({
    sideStates: {
      1: emptySideState(1, {
        exists: true,
        agentId: 'codex',
        model: 'gpt-5',
        effort: 'high',
        messages: [
          sideMsg(201, 1, 'user', 'Quick side check'),
          sideMsg(202, 1, 'assistant', 'Use constant-time compare for tokens.')
        ]
      })
    }
  })

  await press('사이드 챗  Ctrl+Shift+S')
  await until('persisted side answer', () => sidePanel()!.textContent?.includes('Use constant-time compare'))

  // 1. Copy
  await press('답변 복사', sidePanel()!)
  expect(writeText).toHaveBeenCalledWith('Use constant-time compare for tokens.')
  await until('copied feedback', () => button('답변 복사', sidePanel()!).textContent?.includes('복사됨'))

  // 2. Send to Main (non-destructive append, never auto-sends)
  await typeInto(mainTextarea(), 'Existing draft')
  await press('메인으로 보내기', sidePanel()!)
  await until('main composer populated', () => mainTextarea().value.includes('Use constant-time compare for tokens.'))
  expect(mainTextarea().value).toContain('Existing draft')
  expect(mainTextarea().value).toContain('> Use constant-time compare for tokens.')
  expect(of('chat_send')).toEqual([])

  // 3. Reset clears side chat without touching main chat
  await press('사이드 챗 초기화', sidePanel()!)
  await until('side chat cleared', () => sidePanel()!.textContent?.includes('메인 대화와 섞이지 않는'))
  expect(of('side_chat_reset')).toEqual([{ mainThreadId: 1 }])
  expect(document.querySelector('[role=log][aria-label="Conversation"]')!.textContent).toContain('Tokens rotate every 15 minutes')
})

it('promotes a side chat reply into a new independent main thread and isolates drafts across thread switches', async () => {
  const { of } = await setupWorkspace({
    threads: [
      { id: 1, kind: 'worktree', scope: workspace, title: 'Main Chat 1', agentId: 'claude', mode: 'read', model: null, effort: null, sessionRef: 's1', updatedAt: 200 } as Thread,
      { id: 2, kind: 'worktree', scope: workspace, title: 'Main Chat 2', agentId: 'claude', mode: 'read', model: null, effort: null, sessionRef: 's2', updatedAt: 100 } as Thread
    ],
    messagesByThread: {
      1: [message(10, 'user', 'Thread 1 msg', { threadId: 1 })],
      2: [message(20, 'user', 'Thread 2 msg', { threadId: 2 })]
    },
    sideStates: {
      1: emptySideState(1, {
        exists: true,
        messages: [
          sideMsg(301, 1, 'user', 'Side Q on T1'),
          sideMsg(302, 1, 'assistant', 'Side A on T1\n\n| ColA | ColB |\n|---|---|\n| v1 | v2 |')
        ]
      }),
      2: emptySideState(2, {
        exists: true,
        messages: [
          sideMsg(401, 2, 'user', 'Side Q on T2'),
          sideMsg(402, 2, 'assistant', 'Side A on T2')
        ]
      })
    }
  })

  await press('사이드 챗  Ctrl+Shift+S')
  await until('T1 side chat loaded', () => sidePanel()!.textContent?.includes('Side A on T1'))
  // Zero horizontal overflow classes + table wrapped in overflow-x-auto
  expect(sidePanel()!.className).toMatch(/min-w-0/)
  expect(sidePanel()!.className).toMatch(/overflow-x-hidden/)
  const table = await until('side chat markdown table', () => sidePanel()!.querySelector('table'))
  expect(table.parentElement!.className).toMatch(/max-w-full.*overflow-x-auto/)

  // Type draft in Thread 1 side chat, then switch main thread to Thread 2 -> must not leak T1 draft!
  await typeInto(sideTextarea()!, 'Draft only for T1')
  await pickOption('Chat', 'Main Chat 2')
  await until('T2 side chat loaded', () => sidePanel()!.textContent?.includes('Side A on T2'))
  expect(sideTextarea()!.value).toBe('')
  expect(sidePanel()!.textContent).not.toContain('Side A on T1')

  // Switch back to Thread 1 -> restores T1 draft and messages
  await pickOption('Chat', 'Main Chat 1')
  await until('T1 side chat restored', () => sidePanel()!.textContent?.includes('Side A on T1'))
  expect(sideTextarea()!.value).toBe('Draft only for T1')

  // Promote message 302 -> creates new independent thread 99 and switches main chat to it
  await press('새 대화로 승격', sidePanel()!)
  await until('switched to promoted thread', () => document.querySelector('[role=log][aria-label="Conversation"]')?.textContent?.includes('Promoted answer'))
  expect(of('side_chat_promote')).toEqual([{ mainThreadId: 1, messageId: 302 }])
})

it('locks every control of the request while it waits for a yes, and keeps a quote made meanwhile for the next one', async () => {
  const { of } = await setupWorkspace()
  await press('사이드 챗으로 물어보기')
  await until('quote attached', () => sidePanel()?.querySelector('[aria-label="첨부 인용"]'))
  await pickOption('사이드 챗 에이전트', 'Gemini CLI')
  const access = () => sidePanel()!.querySelector<HTMLButtonElement>('[role=combobox][aria-label="Access"]')!
  await act(async () => access().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  const ask = await until('Ask option', () =>
    [...document.querySelectorAll<HTMLElement>('[role=option]')].find((el) => el.textContent?.startsWith('Ask')))
  await act(async () => ask.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  await typeInto(sideTextarea()!, 'Run plan')

  const controls = () => [
    sidePanel()!.querySelector<HTMLButtonElement>('[role=combobox][aria-label="사이드 챗 에이전트"]')!, access(),
    ...['Model and effort', 'Skills', '최근 메인 맥락 스냅샷', '인용 제거 1'].map((name) => button(name, sidePanel()!))
  ].map((node) => node.disabled)
  expect(controls()).toEqual(Array(6).fill(false))
  await press('사이드 챗 보내기', sidePanel()!)
  await until('confirm banner', () => sidePanel()!.querySelector('[role="group"][aria-label="사이드 챗 승인"]'))
  expect(controls()).toEqual(Array(6).fill(true))

  // What waits for a yes is what is on screen: a new quote joins only afterwards.
  const quotes = () => sidePanel()!.querySelectorAll('[aria-label="첨부 인용"] > li').length
  await act(async () => useApp.setState({ sideChatQuote: { threadId: 1, quote: { text: 'Quoted meanwhile' }, nonce: 99 } }))
  expect(quotes()).toBe(1)
  await press('Deny', sidePanel()!)
  await until('unlocked with the later quote', () => quotes() === 2)
  expect(controls()).toEqual(Array(6).fill(false))
  expect(of('side_chat_send')).toEqual([])
})

it('forgets the side chat draft of a deleted chat and keeps the others', async () => {
  const chat = (id: number): Thread => ({ id, kind: 'worktree', scope: workspace, title: `Main Chat ${id}`, agentId: 'claude', mode: 'read', model: null, effort: null, sessionRef: `s${id}`, updatedAt: 300 - id }) as Thread
  const threads = [chat(1), chat(2)]
  const { of } = await setupWorkspace({
    threads,
    messagesByThread: { 1: [message(10, 'user', 'Thread 1 msg')], 2: [message(20, 'user', 'Thread 2 msg', { threadId: 2 })] }
  })
  await press('사이드 챗  Ctrl+Shift+S')
  await until('side chat opened', () => sideTextarea())
  await typeInto(sideTextarea()!, 'Draft of 1')
  await pickOption('Chat', 'Main Chat 2')
  await until('the empty draft of chat 2', () => sideTextarea()?.value === '')
  await typeInto(sideTextarea()!, 'Draft of 2')

  // The mocked list keeps chat 2, so opening it again shows whether its draft is really gone.
  await press('Delete chat')
  await press('Delete', document.querySelector('[role=dialog]')!)
  await until('deleted', () => of('thread_delete').length === 1)
  await pickOption('Chat', 'Main Chat 1')
  await until('the draft of chat 1', () => sideTextarea()?.value === 'Draft of 1')
  await pickOption('Chat', 'Main Chat 2')
  await until('no draft of the deleted chat', () => sideTextarea()?.value === '')

  await pickOption('Chat', 'Main Chat 1')
  await until('chat 1 again', () => sideTextarea()?.value === 'Draft of 1')
  await pickOption('Chat', 'Main Chat 2')
  clearSideChatDraft(1)
  await pickOption('Chat', 'Main Chat 1')
  await until('cleared directly', () => sideTextarea()?.value === '')
})

it('closes open AgentPicker, ModePicker, and ModelPicker popovers immediately when locked becomes truthy', async () => {
  const { states } = await setupWorkspace()
  await press('사이드 챗  Ctrl+Shift+S')
  await until('side chat opened', () => sidePanel() !== null)

  const openAndLock = async (openFn: () => Promise<void>, findPopover: () => Element | null) => {
    await openFn()
    await until('popover opened', findPopover)
    states[1] = { ...emptySideState(1), exists: true, running: true, runningMessageId: 777 }
    await act(async () => emit('side-chat:state', { mainThreadId: 1, state: 'running' }))
    await until('popover closed on lock', () => findPopover() === null)
    states[1] = { ...emptySideState(1), exists: true, running: false, runningMessageId: null }
    await act(async () => emit('side-chat:state', { mainThreadId: 1, state: 'idle' }))
    await until('controls unlocked', () => !sidePanel()!.querySelector<HTMLButtonElement>('[role=combobox][aria-label="사이드 챗 에이전트"]')!.disabled)
    expect(findPopover()).toBeNull()
  }

  await openAndLock(
    async () => {
      const trigger = sidePanel()!.querySelector<HTMLButtonElement>('[role=combobox][aria-label="사이드 챗 에이전트"]')!
      await act(async () => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    },
    () => document.querySelector('[data-slot="select-content"]')
  )

  await openAndLock(
    async () => {
      const trigger = sidePanel()!.querySelector<HTMLButtonElement>('[role=combobox][aria-label="Access"]')!
      await act(async () => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    },
    () => document.querySelector('[data-slot="select-content"]')
  )

  await openAndLock(
    async () => {
      await press('Model and effort', sidePanel()!)
    },
    () => document.querySelector('[role="dialog"][aria-label="Model and effort"]')
  )
})
