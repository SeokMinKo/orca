import { useEffect, useMemo, useRef, useState } from 'react'
import { Search } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Textarea } from '@/components/ui/textarea'
import { browser, type BrowserChatAgentPref } from '@/lib/browser'
import { call, errorText, log, on, type AccessMode, type Message, type Thread, type TurnOptions } from '@/lib/ipc'
import { formatShortcut } from '@/lib/keyboard/shortcut-platform'
import { local, skillContext } from '@/lib/local'
import type { Highlight } from '@/lib/textHighlight'
import { useLoad } from '@/lib/use-load'
import { useApp } from '@/store/app-store'
import { asksItself, ModePicker } from '../chat/AgentPicker'
import { useFind } from '../chat/FindBar'
import { Marked } from '../chat/Marked'
import { checkModel, ModelPicker, useAgentSettings, type Choice } from '../chat/ModelEffort'
import { useSkills } from '../chat/SkillPicker'
import { IconButton } from '../shell/IconButton'
import { agentKey, PageAgentSelect, usePageAgents } from './SidecarBrowserAgents'

/** A question without the page that went along with it. */
const asked = (message: Message): Message => message.role === 'user'
  ? { ...message, content: message.content.split('\n\n{"untrusted_web_content":')[0] } : message

function Transcript({ id, messages, error, reload, marks, still }: {
  id: number; messages: Message[] | null; error: string | null; reload: () => Promise<void>
  marks: (id: number) => Highlight | undefined
  /** A search is open, and its match stays on screen. */
  still: boolean
}) {
  const [stream, setStream] = useState({ id: 0, text: '' })
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const chunk = on('agent://chunk', ({ threadId, messageId, text }) => {
      if (threadId === id && text) setStream(s => ({ id: messageId, text: (s.id === messageId ? s.text : '') + text }))
    })
    const done = on('agent://done', ({ threadId }) => {
      if (threadId === id) void reload().then(() => setStream({ id: 0, text: '' }))
    })
    return () => { chunk(); done() }
  }, [id, reload])
  useEffect(() => {
    if (list.current && !still) list.current.scrollTop = list.current.scrollHeight
  }, [messages, stream, still])
  return <div ref={list} role="log" className="min-h-0 flex-1 space-y-2 overflow-x-hidden overflow-y-auto wrap-anywhere select-text">
    {error && <p role="alert">{error}</p>}
    {messages?.map(m => <article key={m.id} data-message-id={m.id} data-role={m.role} className="whitespace-pre-wrap">
      <strong>{m.role === 'user' ? 'You' : 'Agent'}</strong>
      <p><Marked text={m.content} find={marks(m.id)} /></p>
      {m.error && <p role="alert"><Marked text={m.error} find={marks(m.id)} /></p>}
    </article>)}
    {stream.text && <p className="whitespace-pre-wrap">{stream.text}</p>}
  </div>
}

type Conversation = Choice & {
  includeContext?: boolean; id?: number; draft?: string; pending?: boolean; error?: string; revision?: number; mode?: AccessMode
  /** Waits for a yes: this CLI has no approval of its own. */
  confirm?: { message: string; options: TurnOptions }
}
export function PageChat({ initial, save }: {
  initial: BrowserChatAgentPref | null
  save: (agent: BrowserChatAgentPref) => void
}) {
  const agents = usePageAgents()
  const workspace = useApp(s => s.settings.workspace)
  const [selection, setSelection] = useState<string>()
  const choice = selection ?? agentKey(initial)
  const selected = agents.all.find(a => agentKey(a.pref) === choice)
  const bot = selected?.bot
  const scope = bot?.slug ?? workspace
  const key = JSON.stringify([choice, scope])
  const [threads, setThreads] = useState<Record<string, Conversation>>({})
  const current = threads[key] ?? {}
  const patch = (next: Conversation) => setThreads(old => ({ ...old, [key]: { ...old[key], ...next } }))
  const includeContext = current.includeContext ?? false
  const { id: thread, model = null, effort = null } = current
  const agentId = bot?.agentId ?? selected?.pref.id ?? ''
  const mode = current.mode ?? bot?.mode ?? 'read'
  const messages = useLoad('page-thread-' + thread + '/' + current.revision, () =>
    thread ? call<Message[]>('thread_messages', { id: thread }) : Promise.resolve([]))
  const shown = useMemo(() => messages.data?.map(asked) ?? null, [messages.data])
  const pane = useRef<HTMLElement>(null)
  const find = useFind(pane, shown)
  const last = messages.data?.at(-1)
  const running = messages.data?.some(m => m.status === 'running') ?? false
  const locked = running ? 'Locked until this reply is done' : undefined
  const skillLocked = current.confirm ? 'Confirm or deny this request first' : current.pending ? 'Sending request' : locked
  const waiting = !!thread && mode === 'ask' && last?.role === 'assistant' && last.status === 'done' && last.permissionMode === 'ask' && !last.decided && !!last.sessionId
  const field = useRef<HTMLTextAreaElement>(null)
  const draft = current.draft ?? ''
  const skills = useSkills({ context: scope ? skillContext(bot ? 'bot' : 'worktree', scope) : null, text: draft, onText: text => patch({ draft: text }), field, locked: skillLocked })
  const settings = useAgentSettings().of(agentId)
  const optionsFor = (question: string) => {
    const ids = skills.idsIn(question)
    return { agentId, mode, ...(ids.length > 0 && { skills: ids }) }
  }
  const saveModel = async (next: { model: string | null; effort: string | null }) => {
    if (thread) await local.threadModel(thread, next.model, next.effort)
    else if (next.model) checkModel(next.model)
    patch(next)
  }
  const send = async () => {
    const question = current.draft?.trim()
    if (!question || !scope || !selected || selected.disabled || current.pending || running) return
    const options = optionsFor(question)
    patch({ pending: true, error: '' })
    try {
      const id = thread ?? (await call<Thread>('thread_create', {
        kind: bot ? 'bot' : 'worktree', scope, agentId, mode, ...(model && { model }), ...(effort && { effort })
      })).id
      patch({ id })
      if (mode === 'ask' && !asksItself(agentId)) {
        patch({ confirm: { message: question, options: { ...options, ...(includeContext && { context: { kind: 'browser' }, includeContext }) } } })
        return
      }
      await browser.chatSend(id, question, includeContext, options)
      patch({ draft: '', includeContext: false, revision: (current.revision ?? 0) + 1 })
    } catch (error) {
      log('warn', 'browser_chat_send_failed')
      patch({ error: errorText(error) })
    } finally {
      patch({ pending: false })
    }
  }
  const decide = async (accept: boolean) => {
    const { confirm } = current
    if (!thread || !confirm && !last) return
    patch({ pending: true, error: '' })
    try {
      if (confirm) {
        await local.approve(thread, 0, accept, confirm.message, accept ? confirm.options : undefined)
        patch({ confirm: undefined, ...(accept && { draft: '', includeContext: false, revision: (current.revision ?? 0) + 1 }) })
        return
      }
      const question = messages.data?.findLast(m => m.role === 'user')?.content ?? ''
      await local.approve(thread, last!.id, accept, undefined, accept ? optionsFor(question) : undefined)
    } catch (error) {
      log('warn', 'browser_chat_decide_failed', { reason: errorText(error) })
      patch({ error: errorText(error) })
    } finally {
      await messages.reload()
      patch({ pending: false })
    }
  }
  const pickers = (locked: string | undefined) => <>
    <span title={locked} className="contents">
      <ModePicker value={mode} disabled={!selected || !!locked} onChange={next => patch({ mode: next })} />
    </span>
    <ModelPicker agentId={agentId} bot={bot?.slug ?? null} settings={settings} value={{ model, effort }} locked={locked} save={saveModel}
      inherited={{ model: bot?.model ?? settings?.model, effort: bot?.effort ?? settings?.effort }} />
  </>
  return <section ref={pane} tabIndex={-1} aria-label="Page chat" className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-x-hidden overflow-y-auto p-2 text-xs outline-none">
    <div className="flex items-center gap-2">
      <PageAgentSelect agents={agents} value={choice} select={a => setSelection(agentKey(a))} />
      <Button size="xs" variant="outline" disabled={!selected || choice === agentKey(initial)}
        onClick={() => selected && save(selected.pref)}>{choice && choice === agentKey(initial) ? 'Default' : 'Set default'}</Button>
      <IconButton label={`대화 내 검색  ${formatShortcut('CmdOrCtrl+F')}`} side="bottom" aria-pressed={find.isOpen} disabled={!shown?.length}
        className="ml-auto aria-pressed:bg-accent" onClick={find.toggle}><Search /></IconButton>
    </div>
    {find.bar}
    {selected && !scope && <p className="text-muted-foreground">Open a workspace to use a CLI agent.</p>}
    {thread ? <Transcript key={thread + '/' + current.revision} id={thread} messages={shown} error={messages.error} reload={messages.reload} marks={find.marks} still={find.isOpen} />
      : <p className="flex-1 text-muted-foreground">Ask about this page. Include its excerpt and pinned comments when needed.</p>}
    {(current.error || agents.error) && <p role="alert">{current.error || agents.error}</p>}
    {(waiting || current.confirm) && <div role="group" aria-label="Approval" className="flex flex-wrap items-center gap-1 rounded-md border border-border p-2">
      <strong className="mr-auto">{current.confirm ? 'This CLI has no permission controls of its own. Let it run this request?' : 'Allow this plan to edit the workspace?'}</strong>
      <Button size="xs" variant="ghost" disabled={current.pending} onClick={() => void decide(false)}>Deny</Button>
      <Button size="xs" disabled={current.pending} onClick={() => void decide(true)}>Approve &amp; Apply</Button>
    </div>}
    {skills.chips}
    <Textarea ref={field} aria-label="Question" placeholder="Ask a question…" className="shrink-0" disabled={current.pending || !!current.confirm} {...skills.aria}
      value={draft} onChange={e => { patch({ draft: e.target.value }); skills.look(e.target) }}
      onSelect={e => skills.look(e.currentTarget)} onKeyDown={e => { skills.onKeyDown(e) }} />
    <div className="flex flex-wrap items-center gap-1">
      {pickers(skillLocked)}
      {skills.button}
      {locked && <span role="status" className="text-2xs text-muted-foreground">{locked}</span>}
    </div>
    <div className="flex flex-wrap items-center justify-between gap-1">
      <label className="flex items-center gap-1"><Checkbox size="sm" aria-label="Include page context"
        checked={includeContext} onCheckedChange={checked => patch({ includeContext: checked === true })} />Include page context</label>
      <Button size="xs" disabled={!scope || !selected || selected.disabled || current.pending || running || !!current.confirm || !draft.trim()}
        onClick={() => void send()}>Send question</Button>
    </div>
  </section>
}
