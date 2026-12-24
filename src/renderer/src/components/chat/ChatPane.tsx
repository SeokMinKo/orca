import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUp, ChevronRight, Copy, MessageSquarePlus, Square, SquareTerminal, Trash2, Wrench } from 'lucide-react'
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
import { ImeTextarea } from '@/lib/text-input/ime/ime-text-field'
import { duration, timeAgo } from '@/lib/format'
import {
  call,
  on,
  report,
  type AccessMode,
  type Message,
  type Thread,
  type ThreadKind
} from '@/lib/ipc'
import { useLoad } from '@/lib/use-load'
import { goTo, installedAgents, preferredAgent, updateSettings, useApp } from '@/store/app-store'
import { ContentHeader, Empty, ErrorNote, FormDialog, IconButton } from '../shell/common'
import { AgentPicker, ModePicker } from './AgentPicker'
import { Markdown } from './Markdown'

// Text typed but not sent, kept while the user looks at another tab.
const unsent = new Map<string, string>()
const CHUNK_REFRESH_MS = 120

function Tools({ tools }: { tools: string[] }) {
  if (tools.length === 0) {
    return null
  }
  return (
    <details className="group/tools mb-2 text-xs text-chat-foreground-faint">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded py-0.5 outline-none select-none focus-visible:ring-2 focus-visible:ring-ring">
        <Wrench className="size-3.5" />
        {tools.length === 1 ? tools[0] : `${tools.length} steps, last: ${tools.at(-1)}`}
        <ChevronRight className="size-3 transition-transform group-open/tools:rotate-90" />
      </summary>
      <ol className="mt-1 ml-1.5 grid gap-0.5 border-l border-border pl-3 font-mono text-2xs select-text">
        {tools.map((tool, index) => (
          <li key={index} className="break-all">
            {tool}
          </li>
        ))}
      </ol>
    </details>
  )
}

const ENDED: Partial<Record<Message['status'], string>> = {
  cancelled: 'Stopped',
  interrupted: 'OrcaLite closed before this reply finished',
  failed: 'Failed'
}

function MessageRow({ message, agent, root }: { message: Message; agent: string; root: string }) {
  if (message.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[80%] rounded-xl border border-chat-user-border bg-chat-user-surface px-3 py-2 text-sm break-words whitespace-pre-wrap text-chat-foreground-strong select-text">
          {message.content}
        </div>
      </div>
    )
  }
  const running = message.status === 'running'
  return (
    <article className="group/message min-w-0 text-chat-foreground" aria-busy={running}>
      {/* Paths inside this workspace read better without its long location. */}
      <Tools tools={message.tools.map((tool) => tool.replaceAll(`${root}/`, ''))} />
      {message.content ? <Markdown text={message.content} /> : null}
      {message.error ? <ErrorNote>{message.error}</ErrorNote> : null}
      <footer className="mt-1.5 flex h-6 items-center gap-2 text-xs text-chat-foreground-faint">
        {running ? (
          <>
            <LoadingSpinner className="size-3.5" />
            {agent} is working
          </>
        ) : (
          <>
            <span>{agent}</span>
            {ENDED[message.status] ? <span className="text-chat-warning">{ENDED[message.status]}</span> : null}
            {message.durationMs !== null ? <span>{duration(message.durationMs)}</span> : null}
            {message.content ? (
              <IconButton
                label="Copy reply"
                className="opacity-0 group-focus-within/message:opacity-100 group-hover/message:opacity-100"
                onClick={() =>
                  navigator.clipboard.writeText(message.content).then(
                    () => toast.success('Reply copied'),
                    (e) => report('Could not copy', e)
                  )
                }
              >
                <Copy />
              </IconButton>
            ) : null}
          </>
        )}
      </footer>
    </article>
  )
}

function Transcript({ messages, agent, root }: { messages: Message[]; agent: string; root: string }) {
  const box = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useLayoutEffect(() => {
    if (follow.current && box.current) {
      box.current.scrollTop = box.current.scrollHeight
    }
  }, [messages])
  return (
    <div
      ref={box}
      role="log"
      aria-label="Conversation"
      className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto"
      onScroll={(event) => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget
        follow.current = scrollHeight - scrollTop - clientHeight < 40
      }}
    >
      <div className="mx-auto grid max-w-(--chat-content-max-width) gap-5 px-6 py-6">
        {messages.map((message) => (
          <MessageRow key={message.id} message={message} agent={agent} root={root} />
        ))}
      </div>
    </div>
  )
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
  /** Agent and access for new chats; the last used ones otherwise. */
  defaults?: { agentId: string; mode: AccessMode }
  placeholder: string
  openThread?: number | null
  onChanged?: () => void
}) {
  const agents = useApp((state) => state.agents)
  const settings = useApp((state) => state.settings)
  const threads = useLoad(`threads:${kind}:${scope}`, () => call<Thread[]>('threads_list', { kind, scope }))
  const [chosen, setChosen] = useState<number | 'new' | null>(openThread ?? null)
  const thread =
    chosen === 'new' ? undefined : (threads.data?.find((t) => t.id === chosen) ?? threads.data?.[0])
  const messages = useLoad(`messages:${thread?.id}`, () =>
    thread ? call<Message[]>('thread_messages', { id: thread.id }) : Promise.resolve([])
  )
  const [fresh, setFresh] = useState<{ agentId: string; mode: AccessMode } | null>(null)
  const base = defaults ?? { agentId: settings.agentId ?? '', mode: settings.mode }
  const agentId = thread?.agentId ?? preferredAgent(agents, fresh?.agentId ?? base.agentId)?.id ?? ''
  const mode = thread?.mode ?? fresh?.mode ?? base.mode
  const agentName = agents?.find((a) => a.id === agentId)?.name ?? agentId
  const draftKey = `${kind}:${scope}`
  const [draft, setDraft] = useState(unsent.get(draftKey) ?? '')
  const [sending, setSending] = useState(false)
  const [deleting, setDeleting] = useState<Thread | null>(null)
  const running = messages.data?.some((m) => m.status === 'running') ?? false

  const { reload: reloadMessages } = messages
  const { reload: reloadThreads } = threads
  const threadId = thread?.id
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
    const stopDone = on('agent://done', (done) => {
      if (done.threadId === threadId) {
        void reloadMessages()
        void reloadThreads()
        onChanged?.()
      }
    })
    return () => {
      clearTimeout(timer)
      stopChunks()
      stopDone()
    }
  }, [threadId, reloadMessages, reloadThreads, onChanged])

  const type = (text: string): void => {
    unsent.set(draftKey, text)
    setDraft(text)
  }

  const configure = async (next: { agentId: string; mode: AccessMode }): Promise<void> => {
    if (!defaults) {
      updateSettings(next)
    }
    if (!thread) {
      setFresh(next)
      return
    }
    try {
      await call('thread_update', { id: thread.id, ...next })
      await threads.reload()
    } catch (error) {
      report('Could not change this chat', error)
    }
  }

  const send = async (): Promise<void> => {
    const message = draft.trim()
    if (!message || running || sending || !agentId) {
      return
    }
    setSending(true)
    try {
      let target = thread
      if (!target) {
        target = await call<Thread>('thread_create', { kind, scope, agentId, mode })
        await threads.reload()
        setChosen(target.id)
      }
      await call('chat_send', { threadId: target.id, message })
      type('')
      await Promise.all([messages.reload(), threads.reload()])
    } catch (error) {
      report('Could not send the message', error)
      await messages.reload()
    } finally {
      setSending(false)
    }
  }

  const noAgents = agents !== null && installedAgents(agents).length === 0

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-chat-pane">
      <ContentHeader className="px-3">
        {threads.data && threads.data.length > 0 ? (
          <Select value={thread ? String(thread.id) : 'new'} onValueChange={(id) => setChosen(id === 'new' ? 'new' : Number(id))}>
            <SelectTrigger size="xs" aria-label="Chat" className="max-w-80 border-transparent shadow-none">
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
        <IconButton label="New chat" side="bottom" disabled={!thread} onClick={() => setChosen('new')}>
          <MessageSquarePlus />
        </IconButton>
        {thread ? (
          <IconButton label="Delete chat" side="bottom" disabled={running} onClick={() => setDeleting(thread)}>
            <Trash2 />
          </IconButton>
        ) : null}
      </ContentHeader>
      {threads.error ? <ErrorNote retry={threads.reload}>{threads.error}</ErrorNote> : null}
      {messages.error ? <ErrorNote retry={messages.reload}>{messages.error}</ErrorNote> : null}
      {messages.data && messages.data.length > 0 ? (
        <Transcript key={threadId} messages={messages.data} agent={agentName} root={scope} />
      ) : (
        <Empty title={noAgents ? 'No agent CLI found' : 'Ask an agent on this Mac'}>
          {noAgents ? (
            <div className="grid justify-items-center gap-3">
              Install Claude Code, Codex, Antigravity or Gemini CLI and sign in, or add your own command.
              <Button size="sm" variant="outline" onClick={() => goTo({ page: 'settings' })}>
                Open settings
              </Button>
            </div>
          ) : (
            'OrcaLite runs the CLI you already use, with your own login. Chats are stored only on this Mac.'
          )}
        </Empty>
      )}
      <form
        className="mx-auto w-full max-w-(--chat-content-max-width) px-6 pb-4"
        onSubmit={(event) => {
          event.preventDefault()
          void send()
        }}
      >
        <div className="rounded-xl border border-chat-composer-border bg-chat-composer-surface shadow-xs focus-within:border-ring">
          <ImeTextarea
            aria-label="Message"
            value={draft}
            onChange={(event) => type(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                void send()
              }
            }}
            placeholder={placeholder}
            rows={2}
            className="scrollbar-sleek field-sizing-content block max-h-60 min-h-16 w-full resize-none bg-transparent px-3.5 pt-3 text-sm outline-none placeholder:text-chat-hint"
          />
          <div className="flex items-center gap-1.5 p-2">
            <AgentPicker value={agentId} disabled={running} onChange={(id) => void configure({ agentId: id, mode })} />
            <ModePicker value={mode} disabled={running} onChange={(next) => void configure({ agentId, mode: next })} />
            {kind === 'worktree' && agentId ? (
              <IconButton label={`Open ${agentName} in a terminal`} onClick={() => void openInTerminal(scope, agentId, thread)}>
                <SquareTerminal />
              </IconButton>
            ) : null}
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
                disabled={!draft.trim() || !agentId || sending}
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

/** The terminal continues the chat's own session when the CLI supports it. */
async function openInTerminal(workspace: string, agentId: string, thread: Thread | undefined): Promise<void> {
  try {
    const terminal = await call<{ id: number }>('pty_create', {
      workspace,
      cols: 100,
      rows: 30,
      agentId,
      threadId: thread?.id ?? null
    })
    useApp.setState({ openTerminal: terminal.id })
    goTo({ page: 'workspaces', tab: 'terminal' })
  } catch (error) {
    report('Could not open a terminal', error)
  }
}
