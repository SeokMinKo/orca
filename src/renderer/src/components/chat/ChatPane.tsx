import { Fragment, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import {
  TriangleAlert, ArrowUp, ChevronRight, Copy, FolderOpen, Globe, Lightbulb, ListCollapse, Lock, MessageSquarePlus, MessagesSquare, Search, Square,
  SquareTerminal, Terminal, TextQuote, Trash2, Wrench
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { browser } from '@/lib/browser'
import { JUMP_EVENT, JUMP_MS } from '@/lib/chat-jump'
import { useOutline } from '@/lib/chat-outline'
import { EDITABLE, looksLikeCommand, quoted, readSelection, webAddress, type ChatSelection } from '@/lib/chat-selection'
import { FILE_MANAGERS, formatShortcut, thisComputer } from '@/lib/keyboard/shortcut-platform'
import { ImeTextarea } from '@/lib/text-input/ime/ime-text-field'
import { compact, dollars, duration, timeAgo } from '@/lib/format'
import {
  call,
  log,
  on,
  report,
  type AccessMode,
  type FallbackTrace,
  type Limit,
  type McpStatus,
  type Message,
  type ModelTarget,
  type SidecarViewContext,
  type Thread,
  type ThreadKind,
  type TurnOptions,
  type Usage
} from '@/lib/ipc'
import { local, skillContext } from '@/lib/local'
import { fromMcp } from '@/lib/mcp-support'
import { limitText, reasonText, shortestWait, waitText } from '@/lib/reasons'
import { clearSideChatDraft } from '@/lib/sideChat'
import { sidecarCmd } from '@/lib/sidecar-cmd'
import type { Highlight } from '@/lib/textHighlight'
import { useLoad } from '@/lib/use-load'
import { askInSideChat, chatFolder, goTo, installedAgents, preferredAgent, updateSettings, useApp, type ActiveChat } from '@/store/app-store'
import { ContentHeader, Empty, ErrorNote, FormDialog, IconButton } from '../shell/common'
import { InterruptedBar } from '../shell/Interrupted'
import { ContextChip } from '../sidecar/ContextChip'
import { ActionResults, useResults } from './ActionResults'
import { AgentPicker, asksItself, FullAccessBadge, ModePicker } from './AgentPicker'
import { ChatMenu, placeInside, type ChatMenuItem } from './ChatMenu'
import { RailButtons } from './ChatRail'
import { DeferredMarkdown as Markdown } from './DeferredMarkdown'
import { useFind } from './FindBar'
import { Marked } from './Marked'
import { checkModel, ModelPicker, useAgentSettings, type Choice } from './ModelEffort'
import { useSkills } from './SkillPicker'

// Text typed but not sent, kept while the user looks at another tab.
const unsent = new Map<string, string>()
// What the user saw while asking, for a question that waits as such a text.
const views = new Map<string, SidecarViewContext>()
const CHUNK_REFRESH_MS = 120

function Tools({ tools, find }: { tools: string[]; find?: Highlight }) {
  if (tools.length === 0) {
    return null
  }
  return (
    <details className="group/tools mb-2 text-xs text-chat-foreground-faint">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded py-0.5 outline-none select-none focus-visible:ring-2 focus-visible:ring-ring">
        <Wrench className="size-3.5 shrink-0" />
        <span className="min-w-0 wrap-anywhere">{tools.length === 1 ? tools[0] : `${tools.length} steps, last: ${tools.at(-1)}`}</span>
        <ChevronRight className="size-3 shrink-0 transition-transform group-open/tools:rotate-90" />
      </summary>
      <ol className="mt-1 ml-1.5 grid gap-0.5 border-l border-border pl-3 font-mono text-2xs select-text">
        {tools.map((tool, index) => (
          <li key={index} className="break-all">
            <Marked text={tool} find={find} />
          </li>
        ))}
      </ol>
    </details>
  )
}

const targetName = ({ agentId, model }: ModelTarget): string =>
  model ? `${agentId} (${model})` : agentId

/** Says that another agent answered than the one the bot names first, and why. */
function FallbackBadge({ trace, actual, answered }: { trace: FallbackTrace; actual: ModelTarget; answered: boolean }) {
  return (
    <details className="mt-1.5 text-xs">
      <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-2xs text-chat-warning outline-none select-none focus-visible:ring-2 focus-visible:ring-ring">
        Fallback: {trace.primary.agentId} → {actual.agentId} ({reasonText(trace.category)})
      </summary>
      <ol className="mt-1 grid gap-1 border-l border-border pl-3 text-2xs text-muted-foreground select-text">
        {trace.attempts.map((attempt, index) => (
          <li key={index} className="break-words">
            <span className="font-medium">{targetName(attempt)}</span> · {reasonText(attempt.category)} · {attempt.error}
          </li>
        ))}
        <li>
          <span className="font-medium">{targetName(actual)}</span> · {answered ? 'answered' : 'tried last'}
        </li>
      </ol>
    </details>
  )
}

/** Every candidate was cooling down, so nobody was asked. Ending that is up to the user. */
function CoolingNote({ trace, wait, since }: { trace: FallbackTrace; wait: number; since: number }) {
  const [state, setState] = useState<'idle' | 'busy' | 'ended'>('idle')
  const left = since + wait - Date.now()
  const end = async (): Promise<void> => {
    setState('busy')
    try {
      const own = (await local.cooldowns()).filter((one) =>
        trace.attempts.some((tried) => tried.agentId === one.agentId && (tried.model ?? '') === one.model))
      for (const one of own) {
        await local.resetCooldown(one)
      }
      setState('ended')
    } catch (error) {
      report('Could not end the cooldowns', error)
      setState('idle')
    }
  }
  return (
    <aside role="status" aria-label="All agents are cooling down" className="mt-1.5 grid gap-1.5 rounded-lg border bg-card p-3 text-xs">
      <p>{state === 'ended' ? 'The cooldowns are over. Send the message again.'
        : left > 0 ? `No agent was asked: all are cooling down. The first is free again in ${waitText(left)}.`
          : 'No agent was asked: all were cooling down. The first may be free again, so send the message again.'}</p>
      <ul className="text-muted-foreground">
        {trace.attempts.map((tried, index) => <li key={index}>{targetName(tried)} · {reasonText(tried.reason ?? tried.category)}</li>)}
      </ul>
      {state === 'ended' ? null : (
        <Button size="xs" variant="outline" className="justify-self-start" disabled={state === 'busy'} onClick={() => void end()}>
          End these cooldowns
        </Button>
      )}
    </aside>
  )
}

/** Says what an agent does without, so no tool goes missing unnoticed. */
function LimitNote({ limits, className }: { limits: Limit[]; className?: string }) {
  const agents = useApp((state) => state.agents)
  if (limits.length === 0) {
    return null
  }
  return (
    <aside role="status" aria-label="Limits of this agent" className={`flex items-start gap-2 text-xs text-chat-warning ${className ?? ''}`}>
      <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden="true" />
      <ul className="min-w-0 break-words select-text">
        {[...new Set(limits.map((limit) => limitText(limit, agents?.find((a) => a.id === limit.agentId)?.name)))].map((message) => <li key={message}>{message}</li>)}
      </ul>
    </aside>
  )
}

/** Only what the CLI reported. */
function UsageText({ usage }: { usage: Usage }) {
  const { inputTokens, outputTokens, cacheReadTokens, contextPercent, costUsd } = usage
  const parts = [
    inputTokens === null ? null : `${compact(inputTokens)} in`,
    outputTokens === null ? null : `${compact(outputTokens)} out`,
    cacheReadTokens === null ? null : `${compact(cacheReadTokens)} cached`,
    contextPercent === null ? null : `${contextPercent}% context`,
    costUsd === null ? null : dollars(costUsd)
  ].filter((part) => part !== null)
  return parts.length > 0 ? <span className="tabular-nums" title={usage.model ?? undefined}>{parts.join(' · ')}</span> : null
}

const ENDED: Partial<Record<Message['status'], string>> = {
  cancelled: 'Stopped',
  interrupted: 'OrcaLite closed before this reply finished',
  failed: 'Failed'
}

type ToolActions = { openTerminal?: () => void; manageMcp: () => void; isMcp: (message: Message, tool: string) => boolean }
type TextActions = {
  quote: (text: string) => void
  find: (text: string) => void
  startNew: (text: string) => void
  openFolder: (text: string | null) => void
  toCommandLine: (text: string) => void
}

function toolFailure(output = ''): string {
  if (/hook error|pretooluse|posttooluse/i.test(output)) return 'Hook blocked'
  if (/requires approval|haven't granted|requested permissions|permission denied|rejected permission|rule which prevents|not allowed|operation not permitted|eperm/i.test(output)) {
    return 'Permission blocked'
  }
  return 'Tool failed'
}

function MessageRow({ message, agent, root, actions, find }: { message: Message; agent: string; root: string; actions: ToolActions; find?: Highlight }) {
  if (message.role === 'user') {
    return (
      <div data-message-id={message.id} data-role="user" className="group/message flex min-w-0 scroll-mt-6 flex-col items-end gap-1">
        <div className="max-w-[80%] min-w-0 rounded-xl border border-chat-user-border bg-chat-user-surface px-3 py-2 text-sm wrap-anywhere whitespace-pre-wrap text-chat-foreground-strong select-text">
          <Marked text={message.content} find={find} />
        </div>
        {message.content ? (
          <div className="flex items-center gap-1 opacity-0 transition-opacity group-focus-within/message:opacity-100 group-hover/message:opacity-100">
            <IconButton
              label="사이드 챗으로 물어보기"
              onClick={() => askInSideChat(message.threadId, { messageId: message.id, role: 'user', text: message.content })}
            >
              <MessagesSquare />
            </IconButton>
          </div>
        ) : null}
      </div>
    )
  }
  const running = message.status === 'running'
  const failed = message.toolCalls?.filter((tool) => tool.status === 'failed') ?? []
  const wait = message.status === 'failed' ? shortestWait(message.fallback) : null
  return (
    <article data-message-id={message.id} data-role="assistant" className="group/message flex min-w-0 scroll-mt-6 flex-col text-chat-foreground" aria-busy={running}>
      {failed.length > 0 && (
        <aside role="status" className="mb-2 grid gap-2 rounded-lg border bg-muted p-3 text-xs">
          <strong className="flex items-center gap-2 text-chat-warning">
            <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
            {failed.length} tool {failed.length === 1 ? 'call' : 'calls'} blocked or failed
          </strong>
          <ul className="grid gap-0.5 break-words">
            {failed.map((tool, index) => <li key={tool.id ?? index}>{tool.name} · {toolFailure(tool.output)}</li>)}
          </ul>
          <div className="flex flex-wrap gap-2">
            {failed.some((tool) => actions.isMcp(message, tool.name)) && (
              <Button size="xs" variant="outline" onClick={actions.manageMcp}>Manage MCP Permissions</Button>
            )}
            {actions.openTerminal && (
              <Button size="xs" variant="outline" onClick={actions.openTerminal}><SquareTerminal /> Open in Terminal</Button>
            )}
          </div>
        </aside>
      )}
      {/* Paths inside this workspace read better without its long location. */}
      {message.toolCalls?.length ? message.toolCalls.map((tool, i) => (
        <details key={tool.id ?? i} className="mb-2 rounded-lg border bg-card p-2 text-xs">
          <summary className="cursor-pointer">
            <span className="font-medium wrap-anywhere"><Marked text={tool.name} find={find} /></span>
            <span className="ml-2 rounded-md bg-muted px-1.5 py-0.5 text-2xs">{tool.status}</span>
            {tool.durationMs != null && <span className="ml-2 text-muted-foreground tabular-nums">{tool.durationMs} ms</span>}
            <code className="mt-1 block truncate text-muted-foreground">{tool.target}</code>
          </summary>
          <pre className="scrollbar-sleek mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all select-text"><Marked text={`${tool.target}\n${tool.output ?? ''}`} find={find} /></pre>
        </details>
      )) : <Tools find={find} tools={message.tools.map((tool) => tool.replaceAll(`${root}/`, '').replaceAll(`${root}\\`, ''))} />}
      {message.content ? <Markdown text={message.content} find={find} /> : null}
      {message.error ? <ErrorNote><Marked text={message.error} find={find} /></ErrorNote> : null}
      {message.fallback?.fellBack && message.fallback.actual ? (
        <FallbackBadge trace={message.fallback} actual={message.fallback.actual} answered={message.status === 'done'} />
      ) : null}
      {wait !== null ? <CoolingNote trace={message.fallback!} wait={wait} since={message.createdAt} /> : null}
      <LimitNote limits={message.fallback?.limits ?? []} className="mt-1.5" />
      <footer className="mt-1.5 flex min-h-6 flex-wrap items-center gap-x-2 text-xs text-chat-foreground-faint">
        {running ? (
          <>
            <LoadingSpinner className="size-3.5" />
            {agent} is working
            {message.permissionMode === 'full' ? <FullAccessBadge /> : null}
            {message.content ? (
              <IconButton
                label="사이드 챗으로 물어보기"
                className="opacity-0 group-focus-within/message:opacity-100 group-hover/message:opacity-100"
                onClick={() => askInSideChat(message.threadId, { messageId: message.id, role: 'assistant', text: message.content })}
              >
                <MessagesSquare />
              </IconButton>
            ) : null}
          </>
        ) : (
          <>
            <span>{agent}</span>
            {ENDED[message.status] ? <span className="text-chat-warning">{ENDED[message.status]}</span> : null}
            {message.permissionMode === 'full' ? <FullAccessBadge /> : null}
            {message.durationMs !== null ? <span className="tabular-nums">{duration(message.durationMs)}</span> : null}
            {message.usage ? <UsageText usage={message.usage} /> : null}
            {message.content ? (
              <>
                <IconButton
                  label="Copy reply"
                  className="opacity-0 group-focus-within/message:opacity-100 group-hover/message:opacity-100"
                  onClick={() => void copyText(message.content, 'Reply copied')}
                >
                  <Copy />
                </IconButton>
                <IconButton
                  label="사이드 챗으로 물어보기"
                  className="opacity-0 group-focus-within/message:opacity-100 group-hover/message:opacity-100"
                  onClick={() => askInSideChat(message.threadId, { messageId: message.id, role: 'assistant', text: message.content })}
                >
                  <MessagesSquare />
                </IconButton>
              </>
            ) : null}
          </>
        )}
      </footer>
    </article>
  )
}

function Transcript({ threadId, messages, agent, root, actions, marks }: {
  threadId: number
  messages: Message[]
  agent: (message: Message) => string
  root: string
  actions: ToolActions & TextActions
  marks: (id: number) => Highlight | undefined
}) {
  const box = useRef<HTMLDivElement>(null)
  const barRef = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const results = useResults(threadId)
  const jumping = useRef<number | undefined>(undefined)
  /** The bar over text that was just marked. */
  const [bar, setBar] = useState<ChatSelection | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; selected: ChatSelection | null; message?: Message } | null>(null)
  // The menu takes the place of the bar.
  const menuOpen = useRef(false)
  menuOpen.current = menu !== null
  const picking = bar !== null || menu !== null
  /** Where the list was when they came: the event of an earlier scroll can arrive after them. */
  const shownAt = useRef(0)
  useEffect(() => useOutline.setState({ threadId, messages, box: box.current }), [threadId, messages])
  useEffect(() => {
    const list = box.current
    const atEnd = (): boolean => !!list && list.scrollHeight - list.scrollTop - list.clientHeight < 40
    // Until the jump arrived, a reply that grows must not pull the list back to its end.
    const onJump = (): void => {
      follow.current = false
      window.clearTimeout(jumping.current)
      jumping.current = window.setTimeout(() => {
        jumping.current = undefined
        follow.current = atEnd()
      }, JUMP_MS)
    }
    list?.addEventListener(JUMP_EVENT, onJump)
    return () => {
      list?.removeEventListener(JUMP_EVENT, onJump)
      window.clearTimeout(jumping.current)
      useOutline.setState({ threadId: null, messages: [], box: null })
    }
  }, [])
  useEffect(() => {
    const list = box.current
    // Between press and release the end of the selection still moves.
    let held = false
    let moved = false
    const sync = (): void => {
      shownAt.current = list?.scrollTop ?? 0
      setBar(menuOpen.current ? null : readSelection(list))
    }
    const onSelection = (): void => {
      if (held) moved = true
      else sync()
    }
    const onPointerDown = (event: PointerEvent): void => {
      if (barRef.current?.contains(event.target as Node)) return
      held = event.button === 0
      moved = false
      setBar(null)
    }
    const onRelease = (): void => {
      held = false
      if (moved) sync()
      moved = false
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setBar(null)
    }
    list?.addEventListener('mouseup', sync)
    document.addEventListener('selectionchange', onSelection)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('pointerup', onRelease, true)
    document.addEventListener('pointercancel', onRelease, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      list?.removeEventListener('mouseup', sync)
      document.removeEventListener('selectionchange', onSelection)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('pointerup', onRelease, true)
      document.removeEventListener('pointercancel', onRelease, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [])
  useLayoutEffect(() => {
    const node = barRef.current
    if (!bar || !node) return
    const { width, height } = node.getBoundingClientRect()
    const above = bar.rect.top - height - 6
    placeInside(node, bar.rect.left + (bar.rect.width - width) / 2, above >= 8 ? above : bar.rect.bottom + 6)
  }, [bar])
  useLayoutEffect(() => {
    // Following a reply would scroll, and so close what the user is choosing from.
    if (follow.current && !picking && box.current) {
      box.current.scrollTop = box.current.scrollHeight
    }
  }, [messages, results, picking])
  const quoteOf = ({ messageId, role, text }: ChatSelection) => ({ messageId, role, text })
  const openMenu = (event: MouseEvent<HTMLElement>): void => {
    const target = event.target as Element
    if (target.closest(EDITABLE)) return
    event.preventDefault()
    // The bar and the menu are in the body, yet React brings their events here.
    if (!box.current?.contains(target)) return
    // The key for menus has no place of its own.
    const at = event.clientX === 0 && event.clientY === 0 ? target.getBoundingClientRect() : null
    const id = Number(target.closest<HTMLElement>('[data-message-id]')?.dataset.messageId)
    shownAt.current = box.current.scrollTop
    setBar(null)
    setMenu({ x: at?.left ?? event.clientX, y: at?.bottom ?? event.clientY, selected: readSelection(box.current), message: messages.find((message) => message.id === id) })
  }
  const menuGroups = ({ selected, message }: NonNullable<typeof menu>): ChatMenuItem[][] => {
    const text = selected?.text ?? null
    const address = text === null ? null : webAddress(text)
    const search = { label: '현재 대화에서 찾기', icon: Search, run: () => actions.find(text ?? '') }
    const folder = { label: `폴더 열기 (${FILE_MANAGERS})`, icon: FolderOpen, run: () => actions.openFolder(text) }
    if (!selected || text === null) {
      return [[...(message?.content ? [{ label: '메시지 복사', icon: Copy, run: () => copyText(message.content) }] : []), search], [folder]]
    }
    const side = (prompt?: string) => () => askInSideChat(threadId, quoteOf(selected), prompt)
    return [
      [
        { label: '인용해서 답장 (Quote)', icon: TextQuote, run: () => actions.quote(text) },
        { label: '사이드 챗에서 물어보기', icon: MessagesSquare, run: side() },
        { label: '사이드 챗에 쉽게 설명 요청 (Explain)', icon: Lightbulb, run: side('인용한 내용을 처음 보는 사람도 이해할 수 있게 쉽게 설명해 주세요.') },
        { label: '사이드 챗에 요약 요청', icon: ListCollapse, run: side('인용한 내용의 핵심만 짧게 요약해 주세요.') }
      ],
      [{ label: '복사', icon: Copy, run: () => copyText(text) }, search],
      [
        folder,
        ...(address === null ? [] : [{ label: '내장 브라우저로 열기', icon: Globe, run: () => void openAddress(address) }]),
        ...(looksLikeCommand(text, selected.inCode) ? [{ label: 'Sidecar CMD 창에 붙여넣기', icon: Terminal, run: () => actions.toCommandLine(text) }] : []),
        { label: '선택 내용으로 새 대화 시작', icon: MessageSquarePlus, run: () => actions.startNew(text) }
      ]
    ]
  }
  const fromBar = (run: (selected: ChatSelection) => void) => () => {
    if (!bar) return
    window.getSelection()?.removeAllRanges()
    setBar(null)
    run(bar)
  }
  return (
    <div
      ref={box}
      role="log"
      aria-label="Conversation"
      className="scrollbar-sleek min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto"
      onContextMenu={openMenu}
      onScroll={(event) => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget
        if (scrollTop !== shownAt.current) {
          setBar(null)
          setMenu(null)
        }
        if (jumping.current !== undefined) return
        follow.current = scrollHeight - scrollTop - clientHeight < 40
      }}
    >
      <div className="mx-auto flex min-w-0 max-w-(--chat-content-max-width) flex-col gap-5 px-6 py-6">
        <ActionResults threadId={threadId} messages={messages} index={-1} />
        {messages.map((message, index) => (
          <Fragment key={message.id}>
            <MessageRow message={message} agent={agent(message)} root={root} actions={actions} find={marks(message.id)} />
            <ActionResults threadId={threadId} messages={messages} index={index} />
          </Fragment>
        ))}
      </div>
      {bar ? createPortal(
        <div
          ref={barRef}
          data-slot="popover-content"
          role="menu"
          aria-label="선택 텍스트 인용"
          onMouseDown={(event) => event.preventDefault()}
          className="fixed z-[60] flex max-w-[calc(100vw-16px)] items-center gap-0.5 rounded-md border border-border bg-popover p-1 text-xs text-popover-foreground shadow-floating"
        >
          {[
            { label: '인용', icon: TextQuote, run: fromBar(({ text }) => actions.quote(text)) },
            { label: '사이드 챗에서 물어보기', icon: MessagesSquare, run: fromBar((selected) => askInSideChat(threadId, quoteOf(selected))) },
            { label: '복사', icon: Copy, run: fromBar(({ text }) => copyText(text)) }
          ].map(({ label, icon: Icon, run }) => (
            <button key={label} type="button" role="menuitem" onClick={run}
              className="inline-flex min-w-0 items-center gap-1.5 rounded-sm px-2 py-1 font-medium whitespace-nowrap outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-1 focus-visible:ring-ring">
              <Icon className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 truncate">{label}</span>
            </button>
          ))}
        </div>,
        document.body
      ) : null}
      {menu ? <ChatMenu x={menu.x} y={menu.y} groups={menuGroups(menu)} onClose={() => setMenu(null)} /> : null}
    </div>
  )
}

const copyText = (text: string, done = '복사했습니다'): Promise<unknown> =>
  navigator.clipboard.writeText(text).then(() => toast.success(done), (e) => report('Could not copy', e))

async function openAddress(url: string): Promise<void> {
  try {
    await browser.open(url)
    updateSettings({ sidecarOpen: true, sidecarTab: ':browser' })
  } catch (error) {
    report('내장 브라우저로 열지 못했습니다', error)
  }
}

/** Shows the marked path, or else the folder of the chat. The core decides what of the text is a path. */
async function openFolder(text: string | null, folder: string): Promise<void> {
  try {
    const { ok, blocked, reason, openedPath } = await local.revealPath(text, folder)
    if (ok) {
      toast.success('폴더를 열었습니다', { description: openedPath ?? undefined })
      return
    }
    log('warn', blocked ? 'reveal_blocked' : 'reveal_failed', { reason: reason ?? '' })
    toast.error(blocked ? '안전하지 않은 경로라 차단했습니다. 아무것도 열지 않았습니다.' : '폴더를 열지 못했습니다', { description: reason ?? undefined })
  } catch (error) {
    report('폴더를 열지 못했습니다', error)
  }
}

/** Types the text into the terminal beside the chat and leaves Enter to the user. */
async function toCommandLine(text: string, folder: string): Promise<void> {
  // The core drops line breaks, so without a space two lines would become one word.
  const line = text.replace(/\s*\\?\r?\n\s*/g, ' ')
  try {
    const { truncated } = await sidecarCmd.paste(line, folder)
    updateSettings({ sidecarOpen: true, sidecarTab: ':cmd' })
    if (truncated) toast.warning('내용이 길어 일부만 붙여넣었습니다')
    else if (line !== text) toast.info('여러 줄을 한 줄로 붙여넣었습니다', { description: '실행하기 전에 확인하세요.' })
  } catch (error) {
    report('CMD 창에 붙여넣지 못했습니다', error)
  }
}

export function ChatPane({
  kind,
  scope,
  defaults,
  placeholder,
  openThread,
  onChanged
}: {
  kind: ThreadKind
  scope: string
  /** A bot's agent, access and model, which its chats follow until others are picked in one. */
  defaults?: { agentId: string; mode: AccessMode } & Choice
  placeholder: string
  openThread?: number | null
  onChanged?: () => void
}) {
  const agents = useApp((state) => state.agents)
  const settings = useApp((state) => state.settings)
  const threads = useLoad(`threads:${kind}:${scope}`, () => call<Thread[]>('threads_list', { kind, scope }))
  const requested = useApp((s) => s.openChat)
  const resume = requested?.workspace === scope ? requested.id : null
  const [chosen, setChosen] = useState<number | 'new' | null>(openThread ?? resume ?? null)
  const { reload: reloadThreads } = threads
  useEffect(() => {
    if (resume === null) return
    setChosen(resume)
    useApp.setState({ openChat: null })
    void reloadThreads()
  }, [resume, reloadThreads])
  const selection = resume ?? chosen
  const thread = selection === 'new' ? undefined
    : selection === null ? threads.data?.[0] : threads.data?.find((t) => t.id === selection)
  const messages = useLoad(`messages:${thread?.id}`, () =>
    thread ? call<Message[]>('thread_messages', { id: thread.id }) : Promise.resolve([])
  )
  const [fresh, setFresh] = useState<({ agentId: string; mode: AccessMode } & Choice) | null>(null)
  const kept = useApp((state) => (thread ? state.picks[thread.id] : undefined))
  const pick = kind === 'bot' ? (thread ? kept : fresh) : undefined
  const agentId = pick?.agentId ?? defaults?.agentId ?? thread?.agentId ?? preferredAgent(agents, fresh?.agentId ?? settings.agentId)?.id ?? ''
  const mode = pick?.mode ?? defaults?.mode ?? thread?.mode ?? fresh?.mode ?? settings.mode
  const nameOf = (id: string): string => agents?.find((a) => a.id === id)?.name ?? id
  const agentName = nameOf(agentId)
  const [switched, setSwitched] = useState<{ messageId: number; agentId: string; model?: string | null; category: string } | null>(null)
  const answererOf = (message: Message): string =>
    message.fallback?.actual?.agentId ?? (switched?.messageId === message.id ? switched.agentId : agentId)
  const answering = (message: Message): string => nameOf(answererOf(message))
  // Read only once a tool failed that may belong to one of them.
  const asksServers = messages.data?.some((message) => answererOf(message) === 'opencode'
    && message.toolCalls?.some((tool) => tool.status === 'failed' && tool.name.includes('_'))) ?? false
  const servers = useLoad(`mcp-names:${kind}:${scope}:${asksServers}`, () => (asksServers ? serverNames(kind, scope) : Promise.resolve([])))
  const draftKey = `${kind}:${scope}`
  const [draft, setDraft] = useState(unsent.get(draftKey) ?? '')
  const [sending, setSending] = useState(false)
  const [deleting, setDeleting] = useState<Thread | null>(null)
  const running = messages.data?.some((m) => m.status === 'running') ?? false

  const { reload: reloadMessages } = messages
  const threadId = thread?.id
  const results = useResults(threadId)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    // The core keeps the text so far, so reading it again can neither lose nor repeat a chunk.
    const stopChunks = on('agent://chunk', (chunk) => {
      if (chunk.threadId === threadId) {
        timer ??= setTimeout(() => {
          timer = undefined
          void reloadMessages()
        }, CHUNK_REFRESH_MS)
      }
    })
    // The next agent starts over, so what the failed one wrote goes away at once.
    const stopFallback = on('agent://fallback', (next) => {
      if (next.threadId === threadId) {
        setSwitched({ messageId: next.messageId, agentId: next.to.agentId, model: next.to.model, category: next.category })
        void reloadMessages()
      }
    })
    const stopDone = on('agent://done', (done) => {
      if (done.threadId === threadId) {
        void reloadMessages()
        void reloadThreads()
        onChanged?.()
      }
    })
    // A resumed turn starts without this page having sent anything.
    const stopResumed = on('interrupted://changed', () => {
      void reloadMessages()
      void reloadThreads()
    })
    return () => {
      clearTimeout(timer)
      stopResumed()
      stopChunks()
      stopFallback()
      stopDone()
    }
  }, [threadId, reloadMessages, reloadThreads, onChanged])

  const type = (text: string): void => {
    unsent.set(draftKey, text)
    setDraft(text)
  }

  const configure = async (next: { agentId: string; mode: AccessMode }): Promise<void> => {
    // What is picked in the chat of a bot is for that chat, not for new ones elsewhere.
    if (kind !== 'bot') updateSettings(next.mode === 'full' ? { agentId: next.agentId } : next)
    if (!thread) {
      // A model belongs to its agent.
      setFresh({ ...(next.agentId === agentId && fresh), ...next })
      return
    }
    try {
      await call('thread_update', { id: thread.id, ...next })
      if (kind === 'bot') keepPick(thread.id, next)
      await threads.reload()
    } catch (error) {
      report('Could not change this chat', error)
    }
  }

  const chosenHere: Choice = !thread ? fresh ?? {} : thread.agentId === agentId ? thread : {}
  const setModel = async (next: { model: string | null; effort: string | null }): Promise<void> => {
    if (!thread) {
      if (next.model) checkModel(next.model)
      setFresh({ agentId, mode, ...next })
      return
    }
    // The bot has another agent than this chat had: the model is for the one shown.
    if (thread.agentId !== agentId) await call('thread_update', { id: thread.id, agentId, mode })
    await local.threadModel(thread.id, next.model, next.effort)
    await threads.reload()
  }

  /** The text as it is now; `draft` is the one of the last render, which is old after a wait. */
  const typed = (): string => unsent.get(draftKey) ?? ''

  const [view, setView] = useState(views.get(draftKey))
  const [withView, setWithView] = useState(true)
  const attach = (next: SidecarViewContext | undefined): void => {
    if (next) views.set(draftKey, next)
    else views.delete(draftKey)
    setView(next)
    setWithView(true)
  }
  /** Everything picked for this message, or nothing when nothing was. */
  const optionsFor = (message: string, context?: SidecarViewContext): TurnOptions | undefined => {
    const skills = skillPicker.idsIn(message)
    const options: TurnOptions = {
      ...(pick && { agentId, mode }),
      ...(skills.length > 0 && { skills }),
      ...(context && { context, includeContext: true })
    }
    return Object.keys(options).length > 0 ? options : undefined
  }

  const send = async (text = draft, context = withView ? view : undefined): Promise<void> => {
    const message = text.trim()
    if (thread?.fenced || !message || running || sending || !agentId) {
      return
    }
    const own = text === draft
    const options = optionsFor(message, context)
    setSending(true)
    try {
      let target = thread
      if (!target) {
        target = await call<Thread>('thread_create', { kind, scope, agentId, mode, ...(chosenHere.model && { model: chosenHere.model }), ...(chosenHere.effort && { effort: chosenHere.effort }) })
        if (pick) keepPick(target.id, { agentId, mode })
        await threads.reload()
        setChosen(target.id)
        // What was chosen for this chat is not for the next one.
        setFresh(null)
      }
      if (mode === 'ask' && !native) {
        setConfirm({ message, options })
        return
      }
      forgetLimits(target.id)
      await call('chat_send', { threadId: target.id, message, ...(options && { options }) })
      // What was typed while it was sent stays.
      if (own && typed() === draft) type('')
      if (own) attach(undefined)
      await Promise.all([messages.reload(), threads.reload()])
    } catch (error) {
      report('Could not send the message', error)
      if (!own) {
        type([typed(), text].filter(Boolean).join('\n\n'))
        if (context) attach(context)
      }
      await messages.reload()
    } finally {
      setSending(false)
    }
  }

  const [confirm, setConfirm] = useState<{ message: string; options?: TurnOptions } | null>(null)
  useEffect(() => {
    if (kind !== 'bot') return
    const timer = setInterval(() => { void reloadThreads(); void reloadMessages() }, 2200)
    return () => clearInterval(timer)
  }, [kind, reloadThreads, reloadMessages])
  const native = asksItself(agentId)
  const last = messages.data?.at(-1)
  const said = last?.fallback?.limits?.map((limit) => limit.message) ?? []
  const limits = useApp((state) => (threadId === undefined ? undefined : state.limits[threadId]))?.filter((limit) => !said.includes(limit.message))
  const pending = mode === 'ask' && last?.role === 'assistant' && last.status === 'done'
    && last.permissionMode === 'ask' && !last.decided && last.sessionId && last.sessionId === thread?.sessionRef
  const decide = async (accept: boolean) => {
    if (!thread || sending) return
    setSending(true)
    try {
      forgetLimits(thread.id)
      const asked = messages.data?.findLast((message) => message.role === 'user')?.content ?? ''
      await local.approve(thread.id, confirm ? 0 : last!.id, accept, confirm?.message, accept ? confirm ? confirm.options : optionsFor(asked) : undefined)
      if (accept && confirm && confirm.message === typed().trim()) {
        type('')
        attach(undefined)
      }
      setConfirm(null)
    } catch (e) {
      report('Could not apply decision', e)
    } finally {
      await Promise.all([reloadMessages(), reloadThreads()])
      setSending(false)
    }
  }
  const ask = useApp((state) => state.ask)
  const asked = ask?.kind === kind && ask.scope === scope ? ask : null
  const ready = agents !== null && threads.data !== null && messages.data !== null
    && (typeof selection !== 'number' || !!thread)
  useEffect(() => {
    if (asked === null || !ready) return
    useApp.setState({ ask: null })
    if (thread?.fenced || running || sending || !agentId) {
      type(draft ? `${draft}\n\n${asked.prompt}` : asked.prompt)
      if (asked.context) attach(asked.context)
      toast.info('Added to your message', { description: agentId ? 'Send it when this reply is done.' : 'Choose an agent first.' })
    } else {
      void send(asked.prompt, asked.context)
    }
  })
  const locked = thread?.fenced ? 'Worker fenced: this chat is read-only' : running ? 'Locked until this reply is done' : undefined
  const field = useRef<HTMLTextAreaElement>(null)
  const composerInsert = useApp((state) => state.mainComposerInsert)
  /** Adds this below what is typed already, and never sends it. */
  const insert = (text: string): void => {
    const current = typed()
    const gap = /\n\n$/.test(current) ? '' : current.endsWith('\n') ? '\n' : '\n\n'
    const next = current.trim() ? `${current}${gap}${text}` : text
    type(next)
    queueMicrotask(() => {
      const node = field.current
      if (!node) return
      node.focus()
      node.setSelectionRange(next.length, next.length)
    })
  }
  useEffect(() => {
    if (!composerInsert || composerInsert.threadId !== threadId) return
    useApp.setState({ mainComposerInsert: null })
    insert(composerInsert.text)
  }, [composerInsert, threadId])
  const quote = (text: string): void => insert(`${quoted(text)}\n\n`)
  const startNew = (): void => {
    setFresh(null)
    setChosen('new')
  }
  const skillPicker = useSkills({ context: skillContext(kind, scope), text: draft, onText: type, field, locked: thread?.fenced ? locked : undefined })
  const settingsOf = useAgentSettings()
  const agentSettings = settingsOf.of(agentId)
  const ofBot = defaults?.agentId === agentId ? defaults : undefined
  const inherited: Choice = { model: ofBot?.model ?? agentSettings?.model, effort: ofBot?.effort ?? agentSettings?.effort }
  const trace = last?.fallback
  const fallback: ActiveChat['fallback'] = trace?.fellBack && trace.actual
    ? { from: trace.primary.agentId, to: trace.actual, category: trace.category }
    : switched && switched.messageId === last?.id
      ? { from: agentId, to: { agentId: switched.agentId, model: switched.model }, category: switched.category } : null
  // As text, so a poll that brings nothing new changes nothing.
  const active = JSON.stringify({ kind, scope, threadId: threadId ?? null, agentId, mode, fallback } satisfies ActiveChat)
  useEffect(() => {
    if (ready) useApp.setState({ chat: JSON.parse(active) })
  }, [ready, active])
  const used = JSON.stringify(thread?.usage ?? null)
  useEffect(() => {
    if (threadId !== undefined) useApp.setState(({ usage }) => ({ usage: { ...usage, [threadId]: JSON.parse(used) } }))
  }, [threadId, used])
  const noAgents = agents !== null && installedAgents(agents).length === 0
  const pane = useRef<HTMLDivElement>(null)
  const find = useFind(pane, messages.data, true)
  const jump = useApp((state) => state.chatJump)
  const { jump: findMessage } = find
  const loaded = messages.data !== null
  useEffect(() => {
    if (!jump || jump.threadId !== threadId || !loaded) return
    useApp.setState({ chatJump: null })
    findMessage(jump)
  }, [jump, threadId, loaded, findMessage])

  return (
    <div ref={pane} className="flex min-h-0 min-w-0 flex-1 flex-col bg-chat-pane">
      <ContentHeader className="px-3">
        {threads.data && threads.data.length > 0 ? (
          <Select value={thread ? String(thread.id) : 'new'} onValueChange={(id) => setChosen(id === 'new' ? 'new' : Number(id))}>
            <SelectTrigger size="xs" aria-label="Chat" className="max-w-80 min-w-0 flex-[0_1_auto] border-transparent shadow-none">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="max-w-96">
              {thread ? null : <SelectItem value="new">New chat</SelectItem>}
              {threads.data.map((t) => (
                <SelectItem key={t.id} value={String(t.id)}>
                  <span className="truncate">{t.title}</span>
                  <span className="text-xs text-muted-foreground">{timeAgo(t.updatedAt)}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <span className="px-2 text-xs text-muted-foreground">New chat</span>
        )}
        <div className="flex-1" data-tauri-drag-region />
        {mode === 'full' ? <FullAccessBadge /> : null}
        {thread && kind === 'worktree' && (
          <Button size="xs" variant="ghost" disabled={thread.fenced || running || !native || !thread.sessionRef}
            onClick={() => void openInTerminal(scope, agentId, thread)}>
            <SquareTerminal /> Open in Terminal
          </Button>
        )}
        <IconButton label={`대화 내 검색  ${formatShortcut('CmdOrCtrl+F')}`} side="bottom" aria-pressed={find.isOpen} disabled={!messages.data?.length}
          className="aria-pressed:bg-accent aria-pressed:text-accent-foreground" onClick={find.toggle}>
          <Search />
        </IconButton>
        <RailButtons />
        <IconButton label="New chat" side="bottom" disabled={!thread} onClick={startNew}>
          <MessageSquarePlus />
        </IconButton>
        {thread ? (
          <IconButton label="Delete chat" side="bottom" disabled={running} onClick={() => setDeleting(thread)}>
            <Trash2 />
          </IconButton>
        ) : null}
      </ContentHeader>
      {find.bar}
      {threads.error ? <ErrorNote retry={threads.reload}>{threads.error}</ErrorNote> : null}
      {(!native && agentId || thread && !thread.sessionRef && !running) &&
        <p className="px-5 py-1 text-xs text-muted-foreground">
          {!native ? 'This CLI has no native access controls or session switching. Read only is a prompt instruction.' : 'No resumable session ID yet.'}
        </p>}
      <LimitNote limits={limits ?? []} className="px-5 py-1" />
      {messages.error ? <ErrorNote retry={messages.reload}>{messages.error}</ErrorNote> : null}
      {(messages.data && messages.data.length > 0) || (threadId != null && results.length > 0) ? (
        <Transcript key={threadId} threadId={threadId!} marks={find.marks} messages={messages.data ?? []} agent={answering} root={scope} actions={{
          isMcp: (message, tool) => fromMcp(tool, answererOf(message), servers.data ?? []),
          manageMcp: () => {
            useApp.setState({ skillsSection: 'mcp' })
            goTo(kind === 'worktree' ? { page: 'skills', workspace: scope } : { page: 'skills' })
          },
          openTerminal: kind === 'worktree' && native && thread?.sessionRef && !thread.fenced && !running
            ? () => void openInTerminal(scope, agentId, thread) : undefined,
          quote,
          find: find.search,
          startNew: (text) => {
            startNew()
            quote(text)
          },
          openFolder: (text) => void openFolder(text, chatFolder(kind, scope)),
          toCommandLine: (text) => void toCommandLine(text, chatFolder(kind, scope))
        }} />
      ) : (
        <Empty title={noAgents ? 'No agent CLI found' : `Ask an agent on ${thisComputer()}`}>
          {noAgents ? (
            <div className="grid justify-items-center gap-3">
              Install Claude Code, Codex, Antigravity, Gemini CLI or OpenCode and sign in, or add your own command.
              <Button size="sm" variant="outline" onClick={() => goTo({ page: 'settings' })}>
                Open settings
              </Button>
            </div>
          ) : (
            `OrcaLite runs the CLI you already use, with your own login. Chats are stored only on ${thisComputer()}.`
          )}
        </Empty>
      )}
      <InterruptedBar threadId={threadId} busy={running || sending} />
      {thread?.fenced && <p className="px-5 py-2 text-xs text-muted-foreground">Worker fenced · Read-only history</p>}
      {pending && !thread?.fenced && (
        <div className="mx-auto mb-3 w-full max-w-(--chat-content-max-width) px-6">
          <div className="flex flex-wrap items-center gap-2 rounded-xl border bg-card p-3 text-xs">
            <strong className="mr-auto">Allow this plan to edit the workspace?</strong>
            <Button size="sm" variant="ghost" disabled={sending} onClick={() => void decide(false)}>Deny</Button>
            {kind === 'worktree' && <Button size="sm" variant="outline" disabled={sending}
              onClick={() => void openInTerminal(scope, agentId, thread, last?.id)}>Open Interactive PTY</Button>}
            <Button size="sm" disabled={sending} onClick={() => void decide(true)}>Approve &amp; Apply</Button>
          </div>
        </div>
      )}
      {confirm && !thread?.fenced && <FormDialog title="Allow this CLI to run?" description="This agent has no native permission controls."
        onClose={() => setConfirm(null)} busy={sending} submit="Approve & Apply" onSubmit={() => void decide(true)}>
        <p className="max-h-48 overflow-auto whitespace-pre-wrap text-sm">{confirm.message}</p>
      </FormDialog>}
      <form
        className="@container mx-auto w-full max-w-(--chat-content-max-width) pb-4"
        onSubmit={(event) => {
          event.preventDefault()
          void send()
        }}
      >
        <div className="mx-6 rounded-xl border border-chat-composer-border bg-chat-composer-surface shadow-xs @max-xs:mx-2 focus-within:border-ring">
          {view || skillPicker.chips ? (
            <div className="grid gap-1.5 px-3 pt-2.5">
              {view && <ContextChip key={view.label ?? view.title ?? view.kind} view={{ label: view.label ?? view.title ?? view.kind, read: () => view }} included={withView} toggle={() => setWithView(!withView)} />}
              {skillPicker.chips}
            </div>
          ) : null}
          <ImeTextarea
            ref={field}
            aria-label="Message"
            {...skillPicker.aria}
            value={draft}
            onChange={(event) => {
              type(event.target.value)
              skillPicker.look(event.target)
            }}
            onSelect={(event) => skillPicker.look(event.currentTarget)}
            onKeyDown={(event) => {
              if (skillPicker.onKeyDown(event)) return
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                void send()
              }
            }}
            placeholder={placeholder}
            rows={2}
            className="scrollbar-sleek field-sizing-content block max-h-60 min-h-16 w-full resize-none bg-transparent px-3.5 pt-3 text-sm outline-none placeholder:text-chat-hint"
          />
          <div className="flex flex-wrap items-center gap-1.5 p-2">
            <span title={locked} className="contents">
              <AgentPicker value={agentId} disabled={!!locked} onChange={(id) => void configure({ agentId: id, mode })} />
              <ModePicker value={mode} disabled={!!locked} onChange={(next) => void configure({ agentId, mode: next })} />
            </span>
            <ModelPicker agentId={agentId} bot={kind === 'bot' ? scope : null} settings={agentSettings} value={chosenHere} inherited={inherited} locked={locked} save={setModel} />
            {skillPicker.button}
            {kind === 'worktree' && agentId && !thread ? (
              <IconButton label={`Open ${agentName} in a terminal`} onClick={() => void openInTerminal(scope, agentId, thread)}>
                <SquareTerminal />
              </IconButton>
            ) : null}
            {locked ? <span role="status" className="inline-flex items-center gap-1 text-2xs text-muted-foreground"><Lock className="size-3" aria-hidden="true" />{locked}</span> : null}
            <div className="flex-1" />
            {running ? (
              <Button
                type="button"
                size="icon-sm"
                variant="secondary"
                aria-label="Stop"
                onClick={() =>
                  thread && call('chat_cancel', { threadId: thread.id }).catch((e) => report('Could not stop the reply', e))
                }
              >
                <Square className="size-3 fill-current" />
              </Button>
            ) : (
              <Button
                type="submit"
                size="icon-sm"
                variant="composer-primary"
                aria-label="Send"
                disabled={thread?.fenced || !draft.trim() || !agentId || sending}
              >
                <ArrowUp />
              </Button>
            )}
          </div>
        </div>
      </form>
      {deleting ? (
        <FormDialog
          title="Delete this chat?"
          description={`“${deleting.title}” is removed from OrcaLite. Files the agent changed stay as they are.`}
          submit="Delete"
          destructive
          onClose={() => setDeleting(null)}
          onSubmit={() => {
            setDeleting(null)
            call('thread_delete', { id: deleting.id })
              .then(() => {
                clearSideChatDraft(deleting.id)
                setChosen(null)
                return threads.reload()
              })
              .catch((e) => report('Could not delete the chat', e))
          }}
        />
      ) : null}
    </div>
  )
}

/** The servers this chat may have, also those that are off now. */
async function serverNames(kind: ThreadKind, scope: string): Promise<string[]> {
  if (kind === 'bot') return (await local.botMcp('list', scope)).servers.map(({ name }) => name)
  const [own, project] = await Promise.all([call<McpStatus[]>('mcp_list'), local.projectMcp(scope)])
  return [...own.map(({ name }) => name), ...(project?.names ?? [])]
}

/** Every later turn of this chat says it again, or the bot would decide. */
const keepPick = (threadId: number, pick: { agentId: string; mode: AccessMode }): void =>
  useApp.setState(({ picks }) => ({ picks: { ...picks, [threadId]: { agentId: pick.agentId, mode: pick.mode } } }))

/** The next turn says again what it does without. */
const forgetLimits = (threadId: number): void => useApp.setState(({ limits }) => ({ limits: { ...limits, [threadId]: [] } }))

/** The terminal continues the chat's own session when the CLI supports it. */
async function openInTerminal(workspace: string, agentId: string, thread: Thread | undefined, decisionId?: number): Promise<void> {
  try {
    const terminal = thread ? await local.toTerminal(thread.id, 100, 30, decisionId) : await call<{ id: number }>('pty_create', {
      workspace,
      cols: 100,
      rows: 30,
      agentId,
      threadId: null
    })
    useApp.setState({ openTerminal: terminal.id })
    goTo({ page: 'workspaces', tab: 'terminal' })
  } catch (error) {
    report('Could not open a terminal', error)
  }
}
