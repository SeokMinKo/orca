import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Textarea } from '@/components/ui/textarea'
import { browser, type BrowserChatAgentPref } from '@/lib/browser'
import { call, errorText, log, on, type Message, type Thread } from '@/lib/ipc'
import { useLoad } from '@/lib/use-load'
import { useApp } from '@/store/app-store'
import { agentKey, PageAgentSelect, usePageAgents } from './SidecarBrowserAgents'

function Transcript({ id }: { id: number }) {
  const { data, error, reload } = useLoad('page-thread-' + id, () => call<Message[]>('thread_messages', { id }))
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
    if (list.current) list.current.scrollTop = list.current.scrollHeight
  }, [data, stream])
  return <div ref={list} role="log" className="min-h-0 flex-1 space-y-2 overflow-auto break-words select-text">
    {error && <p role="alert">{error}</p>}
    {data?.map(m => <article key={m.id} className="whitespace-pre-wrap">
      <strong>{m.role === 'user' ? 'You' : 'Agent'}</strong>
      <p>{m.role === 'user' ? m.content.split('\n\n{"untrusted_web_content":')[0] : m.content}</p>
      {m.error && <p role="alert">{m.error}</p>}
    </article>)}
    {stream.text && <p className="whitespace-pre-wrap">{stream.text}</p>}
  </div>
}

type Conversation = { includeContext?: boolean; id?: number; draft?: string; pending?: boolean; error?: string; revision?: number }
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
  const send = async () => {
    const question = current.draft?.trim()
    if (!question || !scope || !selected || selected.disabled || current.pending) return
    patch({ pending: true, error: '' })
    try {
      const id = current.id ?? (await call<Thread>('thread_create', {
        kind: bot ? 'bot' : 'worktree', scope, agentId: bot?.agentId ?? selected.pref.id, mode: bot?.mode ?? 'read'
      })).id
      patch({ id })
      await browser.chatSend(id, question, includeContext)
      patch({ draft: '', includeContext: false, revision: (current.revision ?? 0) + 1 })
    } catch (error) {
      log('warn', 'browser_chat_send_failed')
      patch({ error: errorText(error) })
    } finally {
      patch({ pending: false })
    }
  }
  return <section aria-label="Page chat" className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-auto border-l border-border p-2 text-xs">
    <div className="flex items-center gap-2">
      <PageAgentSelect agents={agents} value={choice} select={a => setSelection(agentKey(a))} />
      <Button size="xs" variant="outline" disabled={!selected || choice === agentKey(initial)}
        onClick={() => selected && save(selected.pref)}>{choice && choice === agentKey(initial) ? 'Default' : 'Set default'}</Button>
    </div>
    {selected && <p className="text-muted-foreground">{!scope ? 'Open a workspace to use a CLI agent.' : 'Access · ' + (bot?.mode ?? 'read')}</p>}
    {current.id ? <Transcript key={current.id + '/' + current.revision} id={current.id} />
      : <p className="flex-1 text-muted-foreground">Ask about this page. Include its excerpt and pinned comments when needed.</p>}
    {(current.error || agents.error) && <p role="alert">{current.error || agents.error}</p>}
    <Textarea aria-label="Question" placeholder="Ask a question…" disabled={current.pending}
      value={current.draft ?? ''} onChange={e => patch({ draft: e.target.value })} />
    <div className="flex flex-wrap items-center justify-between gap-1">
      <label className="flex items-center gap-1"><Checkbox size="sm" aria-label="Include page context"
        checked={includeContext} onCheckedChange={checked => patch({ includeContext: checked === true })} />Include page context</label>
      <Button size="xs" disabled={!scope || !selected || selected.disabled || current.pending || !current.draft?.trim()}
        onClick={() => void send()}>Send question</Button>
    </div>
  </section>
}
