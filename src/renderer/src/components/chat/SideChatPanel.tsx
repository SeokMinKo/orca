import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronRight,
  CornerUpLeft,
  Copy,
  History,
  Lock,
  Quote,
  RotateCcw,
  Square,
  TriangleAlert,
  Wrench,
  X
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { cn } from '@/lib/class-names'
import { useOutline } from '@/lib/chat-outline'
import { compact, dollars } from '@/lib/format'
import { errorText, log, report, type AccessMode, type Limit, type Thread, type ThreadKind, type Usage } from '@/lib/ipc'
import { skillContext } from '@/lib/local'
import { limitText } from '@/lib/reasons'
import {
  clearSideChatDraft,
  emptySideChatDraft,
  readSideChatDraft,
  sideChat,
  writeSideChatDraft,
  type SideChatDraft,
  type SideChatMessage,
  type SideChatQuote,
  type SideChatSendInput,
  type SideChatState
} from '@/lib/sideChat'
import { ImeTextarea } from '@/lib/text-input/ime/ime-text-field'
import { goTo, insertIntoMainComposer, preferredAgent, useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { Empty, ErrorNote, IconButton } from '../shell/common'
import { DaySeparator, ReplyTime, Time } from './MessageTime'
import { AgentPicker, asksItself, ModePicker, PastAccess } from './AgentPicker'
import { DeferredMarkdown as Markdown } from './DeferredMarkdown'
import { checkModel, ModelPicker, useAgentSettings } from './ModelEffort'
import { useSkills } from './SkillPicker'

const MAX_QUOTES = 5

function formatQuoteForMain(content: string): string {
  const lines = content.trim().split('\n')
  return ['> [사이드 챗 답변 인용]', ...lines.map((line) => (line.length > 0 ? `> ${line}` : '>'))].join('\n')
}

function openPromotedThread(promoted: Thread): void {
  useApp.setState({
    openChat: { workspace: promoted.scope, id: promoted.id },
    chatJump: null
  })
  if (promoted.kind === 'bot') {
    useApp.setState({ showBot: { slug: promoted.scope, view: 'chat' } })
    goTo({ page: 'bots' })
  } else {
    goTo({ page: 'workspaces', tab: 'chat', workspace: promoted.scope })
  }
}

function SideUsage({ usage }: { usage: Usage }) {
  const parts = [
    usage.inputTokens === null ? null : `${compact(usage.inputTokens)} in`,
    usage.outputTokens === null ? null : `${compact(usage.outputTokens)} out`,
    usage.costUsd === null ? null : dollars(usage.costUsd)
  ].filter((part): part is string => part !== null)
  return parts.length > 0 ? <span className="tabular-nums" title={usage.model ?? undefined}>{parts.join(' · ')}</span> : null
}

const ENDED: Partial<Record<SideChatMessage['status'], string>> = {
  cancelled: t('Stopped'),
  interrupted: t('Interrupted'),
  failed: t('Failed')
}

function QuoteChips({
  quotes,
  disabled,
  onRemove
}: {
  quotes: SideChatQuote[]
  disabled?: boolean
  onRemove: (index: number) => void
}) {
  const [expanded, setExpanded] = useState<number | null>(null)
  if (quotes.length === 0) return null
  return (
    <ul aria-label="첨부 인용" className="grid min-w-0 grid-cols-1 gap-1">
      {quotes.map((quote, index) => {
        const preview = quote.text.replace(/\s+/g, ' ').trim()
        const isOpen = expanded === index
        const roleLabel = quote.role === 'user' ? '내 질문' : quote.role === 'assistant' ? '에이전트' : '인용'
        return (
          <li key={`${quote.messageId ?? 'q'}-${index}`} className="min-w-0 rounded-md border border-border bg-muted/60 px-2 py-1 text-2xs">
            <div className="flex min-w-0 items-center gap-1">
              <Quote className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="shrink-0 font-medium text-muted-foreground">{roleLabel}</span>
              <button
                type="button"
                aria-expanded={isOpen}
                title={quote.text}
                onClick={() => setExpanded(isOpen ? null : index)}
                className="min-w-0 flex-1 truncate text-left text-foreground outline-none hover:underline focus-visible:ring-1 focus-visible:ring-ring"
              >
                {preview}
              </button>
              <button
                type="button"
                aria-label={`인용 제거 ${index + 1}`}
                disabled={disabled}
                onClick={() => {
                  if (isOpen) setExpanded(null)
                  onRemove(index)
                }}
                className="shrink-0 rounded p-0.5 text-muted-foreground outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-40"
              >
                <X className="size-3" />
              </button>
            </div>
            {isOpen ? (
              <p className="mt-1 max-h-28 overflow-y-auto border-t border-border/60 pt-1 whitespace-pre-wrap wrap-anywhere text-muted-foreground select-text">
                {quote.text}
              </p>
            ) : null}
          </li>
        )
      })}
    </ul>
  )
}

function SideMessageItem({
  message,
  agentLabel,
  mode,
  copied,
  promoting,
  onCopy,
  onSendToMain,
  onPromote
}: {
  message: SideChatMessage
  agentLabel: string
  mode: AccessMode
  copied: boolean
  promoting: boolean
  onCopy: () => void
  onSendToMain: () => void
  onPromote: () => void
}) {
  if (message.role === 'user') {
    return (
      <div data-side-message-id={message.id} data-role="user" className="flex min-w-0 flex-col items-end gap-1">
        <div className="max-w-[92%] min-w-0 rounded-lg border border-chat-user-border bg-chat-user-surface px-2.5 py-1.5 text-xs whitespace-pre-wrap wrap-anywhere text-chat-foreground-strong select-text">
          {message.content}
        </div>
        {(message.quotes.length > 0 || message.includeMainSnapshot) && (
          <div className="flex flex-wrap items-center justify-end gap-1 text-2xs text-muted-foreground">
            {message.quotes.length > 0 && <span className="rounded bg-muted px-1.5 py-0.5">인용 {message.quotes.length}건</span>}
            {message.includeMainSnapshot && <span className="rounded bg-muted px-1.5 py-0.5">메인 맥락 포함</span>}
          </div>
        )}
        <span className="text-2xs text-chat-foreground-faint"><Time at={message.createdAt} /></span>
      </div>
    )
  }

  const running = message.status === 'running'
  return (
    <article data-side-message-id={message.id} data-role="assistant" aria-busy={running} className="flex min-w-0 flex-col text-xs text-chat-foreground">
      {message.toolCalls?.length ? (
        message.toolCalls.map((tool, index) => (
          <details key={tool.id ?? index} className="mb-1.5 rounded-md border border-border bg-card p-1.5 text-2xs">
            <summary className="cursor-pointer">
              <span className="font-medium wrap-anywhere">{tool.name}</span>
              <span className="ml-1.5 rounded bg-muted px-1 py-0.5">{tool.status}</span>
              <code className="mt-0.5 block truncate text-muted-foreground">{tool.target}</code>
            </summary>
            <pre className="scrollbar-sleek mt-1 max-h-36 overflow-auto whitespace-pre-wrap break-all select-text">
              {tool.target}{tool.output ? `\n${tool.output}` : ''}
            </pre>
          </details>
        ))
      ) : message.tools.length > 0 ? (
        <details className="group/tools mb-1.5 text-2xs text-chat-foreground-faint">
          <summary className="flex cursor-pointer list-none items-center gap-1 rounded py-0.5 outline-none select-none focus-visible:ring-1 focus-visible:ring-ring">
            <Wrench className="size-3 shrink-0" />
            <span className="min-w-0 wrap-anywhere">
              {message.tools.length === 1 ? message.tools[0] : t`${message.tools.length} steps, last: ${message.tools.at(-1)}`}
            </span>
            <ChevronRight className="size-3 shrink-0 transition-transform group-open/tools:rotate-90" />
          </summary>
          <ol className="mt-1 ml-1 grid gap-0.5 border-l border-border pl-2 font-mono text-2xs select-text">
            {message.tools.map((tool, index) => (
              <li key={index} className="break-all">{tool}</li>
            ))}
          </ol>
        </details>
      ) : null}
      {message.content ? <Markdown text={message.content} copyCodeBlocks /> : null}
      {message.error ? <ErrorNote>{message.error}</ErrorNote> : null}
      <footer className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-2xs text-chat-foreground-faint">
        {running ? (
          <>
            <LoadingSpinner className="size-3" />
            <span className="truncate">{agentLabel} 답변 중…</span>
            <ReplyTime at={message.createdAt} took={null} running />
            <PastAccess then={message.permissionMode} now={mode} />
          </>
        ) : (
          <>
            <span className="truncate">{agentLabel}</span>
            {message.model ? <span className="truncate text-muted-foreground">· {message.model}</span> : null}
            {message.effort ? <span className="truncate text-muted-foreground">· {message.effort}</span> : null}
            {ENDED[message.status] ? <span className="text-chat-warning">{ENDED[message.status]}</span> : null}
            <ReplyTime at={message.createdAt} took={message.durationMs} />
            <PastAccess then={message.permissionMode} now={mode} />
            {message.usage ? <SideUsage usage={message.usage} /> : null}
          </>
        )}
      </footer>
      {!running && message.content ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          <Button type="button" size="xs" variant="ghost" aria-label="답변 복사" onClick={onCopy} className="h-6 px-1.5 text-2xs">
            {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
            {copied ? '복사됨' : '복사'}
          </Button>
          <Button type="button" size="xs" variant="ghost" aria-label="메인으로 보내기" onClick={onSendToMain} className="h-6 px-1.5 text-2xs">
            <CornerUpLeft className="size-3" />
            메인으로 보내기
          </Button>
          <Button type="button" size="xs" variant="ghost" aria-label="새 대화로 승격" disabled={promoting} onClick={onPromote} className="h-6 px-1.5 text-2xs">
            <ArrowUpRight className="size-3" />
            새 대화로 승격
          </Button>
        </div>
      ) : null}
    </article>
  )
}

function SideChatThread({
  mainThreadId,
  kind,
  scope,
  defaultAgentId
}: {
  mainThreadId: number
  kind: ThreadKind
  scope: string
  defaultAgentId: string
}) {
  const agents = useApp((state) => state.agents)
  const settings = useApp((state) => state.settings)
  const incomingQuote = useApp((state) => state.sideChatQuote)

  const [state, setState] = useState<SideChatState | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [limits, setLimits] = useState<Limit[]>([])
  const [sending, setSending] = useState(false)
  const [promoting, setPromoting] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [copiedId, setCopiedId] = useState<number | null>(null)
  const [confirm, setConfirm] = useState<SideChatSendInput | null>(null)

  const [localDraft, setLocalDraft] = useState<SideChatDraft>(() => readSideChatDraft(mainThreadId))
  const updateDraft = useCallback(
    (patch: Partial<SideChatDraft> | ((prev: SideChatDraft) => SideChatDraft)) => {
      setLocalDraft((prev) => {
        const next = typeof patch === 'function' ? patch(prev) : { ...prev, ...patch }
        writeSideChatDraft(mainThreadId, next)
        return next
      })
    },
    [mainThreadId]
  )

  const field = useRef<HTMLTextAreaElement>(null)
  const logRef = useRef<HTMLDivElement>(null)
  const copyTimer = useRef<number | undefined>(undefined)

  useEffect(() => () => window.clearTimeout(copyTimer.current), [])

  const reload = useCallback(async () => {
    try {
      const loaded = await sideChat.get(mainThreadId)
      setState(loaded ?? null)
      setLoadError(null)
    } catch (error) {
      log('warn', 'side_chat_load_failed', { mainThreadId, reason: errorText(error) })
      setLoadError(errorText(error))
    }
  }, [mainThreadId])

  useEffect(() => {
    let active = true
    void sideChat.get(mainThreadId).then(
      (loaded) => {
        if (!active) return
        setState(loaded ?? null)
        setLoadError(null)
      },
      (error) => {
        if (!active) return
        log('warn', 'side_chat_load_failed', { mainThreadId, reason: errorText(error) })
        setLoadError(errorText(error))
      }
    )
    return () => {
      active = false
    }
  }, [mainThreadId])

  // Subscribe strictly to events for this `mainThreadId` — zero contamination with main chat.
  useEffect(() => {
    const emptyState = (): SideChatState => ({
      mainThreadId,
      exists: true,
      agentId: defaultAgentId,
      mode: 'read',
      model: null,
      effort: null,
      sessionRef: null,
      running: false,
      runningMessageId: null,
      pendingApprovalMessageId: null,
      updatedAt: Date.now(),
      messages: []
    })
    const offChunk = sideChat.onChunk((event) => {
      if (event.mainThreadId !== mainThreadId) return
      setState((current) => {
        const prev = current ?? emptyState()
        const idx = prev.messages.findIndex((m) => m.id === event.messageId)
        if (idx >= 0) {
          const nextMessages = prev.messages.slice()
          const target = nextMessages[idx]
          nextMessages[idx] = {
            ...target,
            content: event.text ? target.content + event.text : target.content,
            tools: event.tool ? [...target.tools, event.tool] : target.tools
          }
          return { ...prev, running: true, runningMessageId: event.messageId, messages: nextMessages }
        }
        return {
          ...prev,
          exists: true,
          running: true,
          runningMessageId: event.messageId,
          messages: [
            ...prev.messages,
            {
              id: event.messageId,
              mainThreadId,
              role: 'assistant',
              content: event.text ?? '',
              quotes: [],
              includeMainSnapshot: false,
              agentId: prev.agentId,
              model: prev.model,
              effort: prev.effort,
              tools: event.tool ? [event.tool] : [],
              toolCalls: [],
              sessionId: null,
              permissionMode: prev.mode,
              decided: false,
              status: 'running',
              error: null,
              durationMs: null,
              usage: null,
              createdAt: Date.now()
            }
          ]
        }
      })
    })
    const offState = sideChat.onState((event) => {
      if (event.mainThreadId !== mainThreadId) return
      if (event.error) setActionError(event.error)
      setState((current) => {
        const prev = current ?? emptyState()
        return {
          ...prev,
          running: event.state === 'running',
          runningMessageId: event.state === 'running' ? (event.messageId ?? prev.runningMessageId) : null,
          pendingApprovalMessageId:
            event.state === 'confirm' ? (event.messageId ?? null) : event.state === 'idle' ? null : prev.pendingApprovalMessageId
        }
      })
    })
    const offDone = sideChat.onDone((event) => {
      if (event.mainThreadId !== mainThreadId) return
      void reload()
    })
    const offUsage = sideChat.onUsage((event) => {
      if (event.mainThreadId !== mainThreadId) return
      setState((prev) => {
        if (!prev) return prev
        return {
          ...prev,
          messages: prev.messages.map((m) => (m.id === event.messageId ? { ...m, usage: event.usage } : m))
        }
      })
    })
    const offLimits = sideChat.onLimits((event) => {
      if (event.mainThreadId !== mainThreadId) return
      setLimits(event.details ?? [])
    })
    return () => {
      offChunk()
      offState()
      offDone()
      offUsage()
      offLimits()
    }
  }, [mainThreadId, defaultAgentId, reload])

  const attachQuote = (quote: SideChatQuote): void => {
    const cleanText = quote.text.trim()
    if (!cleanText) return
    let capped = false
    updateDraft((prev) => {
      const duplicate = prev.quotes.some(
        (q) => q.text.trim() === cleanText && (q.messageId ?? null) === (quote.messageId ?? null)
      )
      if (duplicate) {
        return prev.snapshotTouched ? prev : { ...prev, includeMainSnapshot: false }
      }
      if (prev.quotes.length >= MAX_QUOTES) {
        capped = true
        return prev
      }
      return {
        ...prev,
        quotes: [...prev.quotes, { ...quote, text: cleanText }],
        includeMainSnapshot: prev.snapshotTouched ? prev.includeMainSnapshot : false
      }
    })
    if (capped) toast.info(`인용은 최대 ${MAX_QUOTES}개까지 첨부할 수 있습니다`)
    queueMicrotask(() => field.current?.focus())
  }

  // Consume incoming quote attached from main chat ("사이드 챗으로 물어보기" / drag "사이드 챗에서 물어보기").
  useEffect(() => {
    // While a request waits for a yes, what is on screen is what runs; the quote joins afterwards.
    if (!incomingQuote || incomingQuote.prompt || incomingQuote.threadId !== mainThreadId || confirm || sending) return
    useApp.setState({ sideChatQuote: null })
    attachQuote(incomingQuote.quote)
  }, [incomingQuote, mainThreadId, confirm, sending])

  const messages = state?.messages ?? []
  useLayoutEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [messages.length, messages.at(-1)?.content.length])

  const fallbackAgent = preferredAgent(agents, defaultAgentId || settings.agentId)?.id ?? defaultAgentId ?? ''
  const agentId = localDraft.agentId ?? (state?.exists ? state.agentId : undefined) ?? state?.agentId ?? fallbackAgent
  const mode: AccessMode = localDraft.mode ?? (state?.exists ? state.mode : undefined) ?? 'read'
  const model = localDraft.model !== undefined ? localDraft.model : (state?.exists ? state.model : null)
  const effort = localDraft.effort !== undefined ? localDraft.effort : (state?.exists ? state.effort : null)

  const running = (state?.running ?? false) || messages.some((m) => m.status === 'running')
  const pendingApprovalId = !running ? state?.pendingApprovalMessageId ?? null : null
  const locked = running ? t('Locked until this reply is done') : undefined
  const skillLocked = confirm ? t('Confirm or deny this request first') : sending ? t('Sending request') : locked

  const settingsOf = useAgentSettings()
  const agentSettings = settingsOf.of(agentId)
  const skillPicker = useSkills({
    context: scope ? skillContext(kind, scope) : null,
    text: localDraft.draft,
    onText: (text) => updateDraft({ draft: text }),
    field,
    locked: skillLocked
  })

  const nameOf = (id: string | null | undefined): string => {
    if (!id) return 'Agent'
    return agents?.find((a) => a.id === id)?.name ?? id
  }

  const saveModel = async (next: { model: string | null; effort: string | null }): Promise<void> => {
    if (next.model) checkModel(next.model)
    updateDraft({ model: next.model, effort: next.effort })
  }

  const send = async (): Promise<void> => {
    const text = localDraft.draft.trim()
    if (!text || !agentId || running || sending || confirm) return
    await submit(text, localDraft.quotes, localDraft.includeMainSnapshot, true)
  }

  /** False when it failed. What was typed goes away only once it is what was sent. */
  const submit = async (message: string, quotes: SideChatQuote[], includeMainSnapshot: boolean, typed = false): Promise<boolean> => {
    const skills = skillPicker.idsIn(message)
    const input: SideChatSendInput = {
      mainThreadId,
      message,
      agentId,
      mode,
      ...(model !== null && { model }),
      ...(effort !== null && { effort }),
      ...(skills.length > 0 && { skills }),
      ...(quotes.length > 0 && { quotes }),
      includeMainSnapshot
    }
    if (mode === 'ask' && !asksItself(agentId)) {
      setConfirm(input)
      return true
    }
    setSending(true)
    setActionError(null)
    setLimits([])
    try {
      await sideChat.send(input)
      if (typed) updateDraft({ draft: '', quotes: [] })
      await reload()
      return true
    } catch (error) {
      log('warn', 'side_chat_send_failed', { mainThreadId, reason: errorText(error) })
      setActionError(errorText(error))
      return false
    } finally {
      setSending(false)
    }
  }

  // "쉽게 설명" and "요약" of the main chat are asked at once, beside whatever is typed here.
  useEffect(() => {
    const next = incomingQuote
    if (!next?.prompt || next.threadId !== mainThreadId || confirm || sending || (!state && !loadError)) return
    const prompt = next.prompt
    useApp.setState({ sideChatQuote: null })
    const keep = (): void => {
      attachQuote(next.quote)
      updateDraft((prev) => ({ ...prev, draft: prev.draft.trim() ? `${prev.draft}\n\n${prompt}` : prompt }))
    }
    if (loadError || running || pendingApprovalId !== null || !agentId) {
      keep()
      toast.info('사이드 챗 입력창에 담아 두었습니다', { description: agentId ? '지금 요청이 끝난 뒤 보내세요.' : '에이전트를 먼저 선택하세요.' })
    } else {
      void submit(prompt, [next.quote], localDraft.snapshotTouched && localDraft.includeMainSnapshot).then((sent) => {
        if (!sent) keep()
      })
    }
  }, [
    incomingQuote,
    mainThreadId,
    confirm,
    sending,
    state,
    loadError,
    running,
    pendingApprovalId,
    agentId,
    localDraft.snapshotTouched,
    localDraft.includeMainSnapshot
  ])

  const decide = async (accept: boolean): Promise<void> => {
    if (sending) return
    setSending(true)
    setActionError(null)
    try {
      if (confirm) {
        await sideChat.decide(mainThreadId, 0, accept, accept ? confirm : undefined)
        if (accept && confirm.message === localDraft.draft.trim()) updateDraft({ draft: '', quotes: [] })
        setConfirm(null)
      } else if (pendingApprovalId) {
        await sideChat.decide(mainThreadId, pendingApprovalId, accept)
      }
      await reload()
    } catch (error) {
      log('warn', 'side_chat_decide_failed', { mainThreadId, reason: errorText(error) })
      setActionError(errorText(error))
    } finally {
      setSending(false)
    }
  }

  const cancel = async (): Promise<void> => {
    try {
      await sideChat.cancel(mainThreadId)
    } catch (error) {
      report('사이드 챗 중지에 실패했습니다', error)
    }
  }

  const reset = async (): Promise<void> => {
    if (resetting) return
    setResetting(true)
    setActionError(null)
    try {
      await sideChat.reset(mainThreadId)
      clearSideChatDraft(mainThreadId)
      setLocalDraft(emptySideChatDraft())
      setConfirm(null)
      setLimits([])
      await reload()
      toast.success('사이드 챗을 초기화했습니다')
    } catch (error) {
      report('사이드 챗을 초기화하지 못했습니다', error)
    } finally {
      setResetting(false)
    }
  }

  const promote = async (messageId?: number): Promise<void> => {
    if (promoting || running) return
    setPromoting(true)
    setActionError(null)
    try {
      const promoted = await sideChat.promote(mainThreadId, messageId)
      openPromotedThread(promoted)
      toast.success('새 대화로 승격했습니다')
    } catch (error) {
      report('새 대화로 승격하지 못했습니다', error)
    } finally {
      setPromoting(false)
    }
  }

  const copyMessage = (msg: SideChatMessage): void => {
    navigator.clipboard.writeText(msg.content).then(
      () => {
        setCopiedId(msg.id)
        window.clearTimeout(copyTimer.current)
        copyTimer.current = window.setTimeout(() => setCopiedId(null), 1500)
        toast.success('답변을 복사했습니다')
      },
      (error) => report('복사하지 못했습니다', error)
    )
  }

  const sendToMain = (msg: SideChatMessage): void => {
    insertIntoMainComposer(mainThreadId, formatQuoteForMain(msg.content))
    toast.success('메인 챗 입력창에 추가했습니다')
  }

  const hasContent = messages.length > 0 || running || localDraft.quotes.length > 0 || localDraft.draft.trim().length > 0

  return (
    <section aria-label="사이드 챗" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden text-xs">
      <header className="flex min-w-0 shrink-0 flex-wrap items-center gap-1 border-b border-border px-2.5 py-1.5">
        <span className="font-medium text-foreground">사이드 챗</span>
        <span className="rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">독립 세션</span>
        <div className="min-w-0 flex-1" />
        <IconButton
          label="전체 새 대화로 승격"
          side="bottom"
          disabled={messages.length === 0 || running || promoting}
          onClick={() => void promote()}
        >
          <ArrowUpRight />
        </IconButton>
        <IconButton
          label="사이드 챗 초기화"
          side="bottom"
          disabled={!hasContent || resetting}
          onClick={() => void reset()}
        >
          <RotateCcw />
        </IconButton>
      </header>

      {loadError ? <ErrorNote retry={reload}>{loadError}</ErrorNote> : null}
      {actionError ? <ErrorNote>{actionError}</ErrorNote> : null}
      {limits.length > 0 ? (
        <aside role="status" aria-label="사이드 챗 제한" className="flex items-start gap-1.5 border-b border-border px-2.5 py-1.5 text-2xs text-chat-warning">
          <TriangleAlert className="mt-px size-3 shrink-0" aria-hidden="true" />
          <ul className="min-w-0 wrap-anywhere">
            {[...new Set(limits.map((limit) => limitText(limit, agents?.find((a) => a.id === limit.agentId)?.name)))].map((msg) => (
              <li key={msg}>{msg}</li>
            ))}
          </ul>
        </aside>
      ) : null}

      <div
        ref={logRef}
        role="log"
        aria-label="사이드 챗 대화"
        className="scrollbar-sleek min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto p-2.5"
      >
        {messages.length === 0 ? (
          <Empty title="사이드 챗">
            메인 대화와 섞이지 않는 별도 질문 공간입니다. 메인 메시지를 인용하거나 최근 맥락을 붙여 독립적으로 질문할 수 있습니다.
          </Empty>
        ) : (
          <div className="flex min-w-0 flex-col gap-3.5">
            {messages.map((msg, index) => (
              <Fragment key={msg.id}>
              <DaySeparator at={msg.createdAt} before={messages[index - 1]?.createdAt} />
              <SideMessageItem
                message={msg}
                agentLabel={nameOf(msg.agentId ?? agentId)}
                mode={mode}
                copied={copiedId === msg.id}
                promoting={promoting}
                onCopy={() => copyMessage(msg)}
                onSendToMain={() => sendToMain(msg)}
                onPromote={() => void promote(msg.id)}
              />
              </Fragment>
            ))}
          </div>
        )}
      </div>

      {(confirm || pendingApprovalId !== null) && (
        <div role="group" aria-label="사이드 챗 승인" className="mx-2 mb-2 flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-card p-2 text-2xs">
          <strong className="mr-auto min-w-0 wrap-anywhere">
            {confirm ? '권한 제어가 없는 CLI입니다. 이 사이드 챗 요청을 실행할까요?' : '이 사이드 챗 계획의 실행을 허용할까요?'}
          </strong>
          {confirm && confirm.message !== localDraft.draft.trim() ? <p className="scrollbar-sleek max-h-24 w-full overflow-y-auto wrap-anywhere whitespace-pre-wrap">{confirm.message}</p> : null}
          <Button type="button" size="xs" variant="ghost" disabled={sending} onClick={() => void decide(false)}>
            {t('Deny')}
          </Button>
          <Button type="button" size="xs" disabled={sending} onClick={() => void decide(true)}>
            {t('Approve & Apply')}
          </Button>
        </div>
      )}

      <form
        className="min-w-0 shrink-0 border-t border-border p-2"
        onSubmit={(event) => {
          event.preventDefault()
          void send()
        }}
      >
        <div className="grid min-w-0 grid-cols-1 gap-1.5 pb-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            <button
              type="button"
              aria-label="최근 메인 맥락 스냅샷"
              aria-pressed={localDraft.includeMainSnapshot}
              disabled={!!skillLocked}
              onClick={() =>
                updateDraft((prev) => ({
                  ...prev,
                  includeMainSnapshot: !prev.includeMainSnapshot,
                  snapshotTouched: true
                }))
              }
              className={cn(
                'inline-flex max-w-full items-center gap-1 rounded-md border px-2 py-0.5 text-2xs transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50',
                localDraft.includeMainSnapshot
                  ? 'border-ring/60 bg-accent text-accent-foreground'
                  : 'border-border bg-background text-muted-foreground hover:bg-accent/50'
              )}
            >
              <History className="size-3 shrink-0" aria-hidden="true" />
              <span className="truncate">최근 메인 맥락 스냅샷</span>
              <span className="shrink-0 font-medium">{localDraft.includeMainSnapshot ? '켜짐' : '꺼짐'}</span>
            </button>
          </div>
          <QuoteChips
            quotes={localDraft.quotes}
            disabled={!!skillLocked}
            onRemove={(index) =>
              updateDraft((prev) => ({
                ...prev,
                quotes: prev.quotes.filter((_, i) => i !== index)
              }))
            }
          />
        </div>

        <div className="min-w-0 rounded-lg border border-chat-composer-border bg-chat-composer-surface shadow-xs focus-within:border-ring">
          {skillPicker.chips ? <div className="px-2 pt-2">{skillPicker.chips}</div> : null}
          <ImeTextarea
            ref={field}
            aria-label="사이드 챗 메시지"
            {...skillPicker.aria}
            value={localDraft.draft}
            disabled={sending || !!confirm}
            onChange={(event) => {
              updateDraft({ draft: event.target.value })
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
            placeholder="메인 대화와 별도로 질문하기… (@로 스킬 추가)"
            rows={2}
            className="scrollbar-sleek field-sizing-content block max-h-40 min-h-14 w-full min-w-0 resize-none bg-transparent px-2.5 pt-2 text-xs outline-none placeholder:text-chat-hint"
          />
          <div className="flex min-w-0 flex-wrap items-center gap-1 p-1.5">
            <span title={skillLocked} className="contents">
              <AgentPicker
                label="사이드 챗 에이전트"
                value={agentId}
                disabled={!!skillLocked}
                onChange={(id) => updateDraft({ agentId: id, model: null, effort: null })}
              />
              <ModePicker
                value={mode}
                disabled={!!skillLocked}
                onChange={(next) => updateDraft({ mode: next })}
              />
            </span>
            <ModelPicker
              agentId={agentId}
              bot={kind === 'bot' ? scope : null}
              settings={agentSettings}
              value={{ model, effort }}
              inherited={{ model: agentSettings?.model, effort: agentSettings?.effort }}
              locked={skillLocked}
              save={saveModel}
            />
            {skillPicker.button}
            {locked ? (
              <span role="status" className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
                <Lock className="size-3" aria-hidden="true" />
                {locked}
              </span>
            ) : null}
            <div className="min-w-0 flex-1" />
            {running ? (
              <Button
                type="button"
                size="icon-sm"
                variant="secondary"
                aria-label="사이드 챗 중지"
                onClick={() => void cancel()}
              >
                <Square className="size-3 fill-current" />
              </Button>
            ) : (
              <Button
                type="submit"
                size="icon-sm"
                variant="composer-primary"
                aria-label="사이드 챗 보내기"
                disabled={!localDraft.draft.trim() || !agentId || sending || !!confirm}
              >
                <ArrowUp />
              </Button>
            )}
          </div>
        </div>
      </form>
    </section>
  )
}

/** Isolated sidecar side chat docked in the right rail — zero contamination of main chat. */
export default function SideChatPanel() {
  const chat = useApp((state) => state.chat)
  const outlineThreadId = useOutline((state) => state.threadId)
  const workspace = useApp((state) => state.settings.workspace)
  const mainThreadId = chat?.threadId ?? outlineThreadId
  if (mainThreadId === null) {
    return (
      <Empty title="사이드 챗">
        메인 대화와 섞이지 않는 별도 질문 공간입니다. 대화를 열거나 첫 메시지를 보낸 뒤 사용할 수 있습니다.
      </Empty>
    )
  }
  const kind: ThreadKind = chat?.kind ?? 'worktree'
  const scope = chat?.scope ?? workspace ?? ''
  return <SideChatThread key={mainThreadId} mainThreadId={mainThreadId} kind={kind} scope={scope} defaultAgentId={chat?.agentId ?? ''} />
}
