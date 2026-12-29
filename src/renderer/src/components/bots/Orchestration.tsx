import { useEffect, useState } from 'react'
import { Check } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { call, errorText, report, type AccessMode, type Bot, type Message } from '@/lib/ipc'
import { local } from '@/lib/local'
import { useLoad } from '@/lib/use-load'
import { installedAgents, preferredAgent, refreshRepos, useApp } from '@/store/app-store'
import { AgentPicker, FullAccessBadge, useModeChoice } from '../chat/AgentPicker'
import { ContentHeader, ErrorNote, Field, FormDialog, PillTab } from '../shell/common'
import { Decision } from './Decisions'

type Run = { id: number; title: string; coordinator: string }
type Task = { id: number; title: string; spec: string; note: string; deps: string; status: string }
type Worker = { keep_open: number; abandon_reason?: string; id: number; task_id: number; status: string; agent_id: string; worktree: string; result: string; messages?: Message[] }
type Gate = { id: number; question: string; options: string; resolution?: string; status: string }
type Mail = { id: number; sender: string; recipient: string; subject: string; kind: string; body: string; reply_to?: number }
const select = 'min-w-0 max-w-full rounded-md border bg-background px-2 py-1 text-xs'
const section = 'grid gap-3 rounded-xl border bg-card p-4'
const request = <T,>(action: string, input = {}) => local.orchestrate(action, input) as Promise<T>

function useLive<T>(key: string, read: () => Promise<T>) {
  const state = useLoad(key, read)
  const { reload } = state
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) void reload() }, 2500)
    return () => clearInterval(timer)
  }, [reload])
  return state
}

const ACCESS: Record<AccessMode, string> = { read: 'Read only', ask: 'Ask', edit: 'Workspace Edit', full: 'Full access' }

export function ImportBot({ close, imported }: { close: () => void; imported: (slug: string) => void }) {
  const agents = useApp((state) => state.agents)
  const [agent, setAgent] = useState('')
  const [mode, setMode] = useState<AccessMode>('read')
  const { choose, dialog } = useModeChoice(setMode)
  const [from, setFrom] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  return <FormDialog title="Import bot" description="Copy SOUL.md, MEMORY.md, memory and skills from one folder. The source stays read-only."
    onClose={close} disabled={!/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(from.trim())} submit="Import copy" error={error} busy={busy}
    onSubmit={() => {
      setBusy(true)
      local.importBot(from.trim(), agent || undefined, mode).then((bot) => {
        // What the core saved, not what was chosen here.
        toast.success(`Imported ${String(bot.name)}`, { description: `Access: ${ACCESS[bot.mode as AccessMode]}` })
        imported(String(bot.slug))
      })
        .catch((e) => setError(errorText(e))).finally(() => setBusy(false))
    }}>
    <Field label="Source folder"><Input autoFocus placeholder="Absolute folder path" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
    <Field label="Agent">
      <select aria-label="Import agent" className={select} value={agent} onChange={(e) => setAgent(e.target.value)}>
        <option value="">Automatic</option>
        {installedAgents(agents).map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </select>
    </Field>
    <Field label="Access" action={mode === 'full' ? <FullAccessBadge /> : null}
      hint={mode === 'full' ? 'You allowed this. Also when a schedule or another bot starts it, without anybody watching.'
        : 'Access set in its bot.json is ignored. The copy gets only what you choose here.'}>
      <select aria-label="Import access mode" className={select} value={mode} onChange={(e) => choose(e.target.value as AccessMode)}>
        {Object.entries(ACCESS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </Field>
    {dialog}
  </FormDialog>
}

function Mailbox({ bots }: { bots: Bot[] }) {
  const [from, setFrom] = useState('owner')
  const [to, setTo] = useState(bots[0]?.slug ?? '')
  const [type, setType] = useState('handoff')
  const [body, setBody] = useState('')
  const [reply, setReply] = useState<Mail>()
  const [busy, setBusy] = useState(false)
  const { data, error, reload } = useLive('mail', () => request<Mail[]>('inbox'))
  const send = async () => {
    setBusy(true)
    try {
      if (reply) await request('reply', { id: reply.id, body })
      else await request('send', { type, body, to: 'bot:' + to, from })
      setBody((now) => (now === body ? '' : now))
      setReply(undefined)
      await reload()
    } catch (e) { report('Could not deliver message', e) } finally { setBusy(false) }
  }
  return <>
    <form className={section} onSubmit={(e) => { e.preventDefault(); void send() }}>
      {reply ? <strong>Reply to {reply.sender} · #{reply.id}</strong> :
        <div className="grid grid-cols-3 gap-3">
          <Field label="From"><select className={select} value={from} onChange={(e) => setFrom(e.target.value)}>
            <option value="owner">Me</option>
            {bots.map((b) => <option key={b.slug} value={'bot:' + b.slug}>{b.name}</option>)}
          </select></Field>
          <Field label="To"><select className={select} value={to} onChange={(e) => setTo(e.target.value)}>
            {bots.map((b) => <option key={b.slug} value={b.slug}>{b.name}</option>)}
          </select></Field>
          <Field label="Message"><select className={select} value={type} onChange={(e) => setType(e.target.value)}>
            <option value="handoff">Handoff</option><option value="question">Question</option><option value="status">Status only</option>
          </select></Field>
        </div>}
      <Textarea aria-label="Message body" value={body} onChange={(e) => setBody(e.target.value)} placeholder="What should the recipient know?" />
      <div className="flex items-center gap-2">
        <p className="flex-1 text-xs text-muted-foreground">Handoffs and questions start the recipient’s agent. Results appear in its chat and board.</p>
        {reply && <Button type="button" variant="ghost" size="sm" onClick={() => setReply(undefined)}>Cancel reply</Button>}
        <Button type="submit" size="sm" disabled={busy || !body.trim() || (!reply && (!to || from === 'bot:' + to))}>Send</Button>
      </div>
    </form>
    {error && <ErrorNote retry={reload}>{error}</ErrorNote>}
    {data?.slice().reverse().map((m) => <article className={section} key={m.id}>
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="flex-1">#{m.id} · {m.sender} → {m.recipient} · {m.kind} {m.reply_to && 'to #' + m.reply_to}</span>
        <Button size="xs" variant="outline" disabled={busy} onClick={() => setReply(m)}>Reply</Button>
      </div>
      {m.subject && <strong>{m.subject}</strong>}
      <p className="whitespace-pre-wrap break-words select-text">{m.body}</p>
    </article>)}
  </>
}

function WorkerOutput({ id }: { id: number }) {
  const { data, error, reload } = useLive('worker:' + id, () => request<Worker>('worker-read', { dispatch: id }))
  if (error) return <ErrorNote retry={reload}>{error}</ErrorNote>
  return <pre className="scrollbar-sleek max-h-64 overflow-auto rounded-lg bg-muted p-3 text-xs whitespace-pre-wrap break-all select-text">
    {data?.messages?.map((m) => m.content || m.error).join('\n') || data?.result || data?.status}
  </pre>
}

function RunDetails({ run, bots }: { run: number; bots: Bot[] }) {
  const repos = useApp((s) => s.repos)
  const agents = useApp((s) => s.agents)
  const [repo, setRepo] = useState(repos?.[0]?.path ?? '')
  const [agent, setAgent] = useState(preferredAgent(agents, null)?.id ?? '')
  const [task, setTask] = useState<Partial<Task>>({})
  const [question, setQuestion] = useState('')
  const [bot, setBot] = useState('')
  const [options, setOptions] = useState('')
  const [busy, setBusy] = useState(false)
  const [output, setOutput] = useState<number>()
  const [decision, setDecision] = useState<{ action: 'deny' | 'worker-abandon'; id: number }>()
  const [reason, setReason] = useState('')
  const [reset, setReset] = useState(false)
  const [recipient, setRecipient] = useState('@all')
  const [message, setMessage] = useState('')
  const [requestId, setRequestId] = useState('')
  const [receipt, setReceipt] = useState('')
  const [release, setRelease] = useState<Worker>()
  const [issue, setIssue] = useState('')
  const { data, error, reload } = useLive('run:' + run, () => Promise.all([
    request<Gate[]>('gate-list', { run }), request<Task[]>('task-list', { run }), request<Worker[]>('worker-list', { run })
  ]))
  const act = async (action: string, input: object, done?: () => void) => {
    setBusy(true)
    setIssue('')
    try {
      if (action === 'reset') await call('orchestration_reset', { scope: { run } })
      else if (action === 'request-show') {
        const result = await call<{ status: string }>('orchestration_request_show', { requestId: requestId.trim() })
        setReceipt(result.status)
      } else if (action === 'worker-abandon') await call('orchestration_worker_abandon', { run, ...input })
      else if (action === 'worker-keep-open') await call('orchestration_worker_keep_open', { run, ...input })
      else if (action === 'deny') await call('orchestration_deny', { run, ...input })
      else await request(action, { run, ...input })
      done?.()
      if (action.startsWith('worker-')) await refreshRepos()
    } catch (e) { setIssue(errorText(e)) } finally { setBusy(false); await reload() }
  }
  return <>
    {(error || issue) && <ErrorNote retry={reload}>{error || issue}</ErrorNote>}
    {data?.[0].map((g) => <div key={g.id} className={section}>
      <span className="text-xs text-muted-foreground">Decision gate #{g.id} · {g.status}</span>
      {g.status !== 'open' ? <p>{g.question} · {g.resolution}</p> :
        <Decision question={g.question} options={JSON.parse(g.options)} answer={async (answer) => {
          await request('gate-resolve', { run, gate: g.id, answer })
          await reload()
        }} />}
    </div>)}
    <div className={section}>
      <div className="flex flex-wrap items-center gap-3">
        <strong className="mr-auto">Tasks</strong>
        <select className={select} value={repo} aria-label="Worker repository" onChange={(e) => setRepo(e.target.value)}>
          {repos?.map((r) => <option key={r.path} value={r.path}>{r.name}</option>)}
        </select>
        <AgentPicker value={agent} onChange={setAgent} />
      </div>
      <p className="text-xs text-muted-foreground">Workers run with workspace edit access in a separate worktree.</p>
      {data?.[1].map((t) => <div key={t.id} className="grid gap-2 border-t pt-3">
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 break-words">#{t.id} {t.title} · {t.status}</span>
          <Button size="xs" variant="ghost" onClick={() => setTask({ ...t, deps: JSON.parse(t.deps).join(',') })}>Edit</Button>
          <Button size="xs" variant="outline" disabled={busy || !repo || !agent || !['pending','failed','ready'].includes(t.status)}
            onClick={() => void act('worker-start', { task: t.id, repo, agent })}>Start worker</Button>
        </div>
        <span className="text-xs text-muted-foreground">{t.note} {t.deps !== '[]' && 'Depends on ' + t.deps}</span>
      </div>)}
      <form className="grid gap-2 border-t pt-3" onSubmit={(e) => {
        e.preventDefault()
        void act(task.id ? 'task-update' : 'task-create', {
          task: task.id, title: task.title, spec: task.spec, status: task.status, note: task.note, deps: task.deps
        }, () => setTask({}))
      }}>
        <Input aria-label="Task title" value={task.title ?? ''} placeholder="Task title" onChange={(e) => setTask({ ...task, title: e.target.value })} />
        <Textarea aria-label="Worker instructions" placeholder="Worker instructions" value={task.spec ?? ''} onChange={(e) => setTask({ ...task, spec: e.target.value })} />
        <div className="flex flex-wrap gap-2">
          <Input className="min-w-32 flex-1" aria-label="Dependencies" placeholder="Dependency IDs, comma separated" value={task.deps ?? ''}
            onChange={(e) => setTask({ ...task, deps: e.target.value })} />
          {task.id && <>
            <Input aria-label="Task note" className="min-w-28 flex-1" placeholder="Note" value={task.note ?? ''} onChange={(e) => setTask({ ...task, note: e.target.value })} />
            <select aria-label="Task status" className={select} value={task.status} onChange={(e) => setTask({ ...task, status: e.target.value })}>
              {['pending','ready','dispatched','blocked','completed','failed','cancelled'].map((s) => <option key={s}>{s}</option>)}
            </select>
            <Button type="button" variant="ghost" size="sm" onClick={() => setTask({})}>Cancel</Button>
          </>}
          <Button size="sm" type="submit" disabled={busy || !task.title?.trim()}>{task.id ? 'Save task' : 'Add task'}</Button>
        </div>
      </form>
    </div>
    <section className={section}>
      <div className="flex items-center justify-between">
        <strong>Workers</strong>
        <Button size="xs" variant="outline" disabled={busy} onClick={() => { setIssue(''); setReset(true) }}>Reset run</Button>
      </div>
      {!data?.[2].length && <p className="text-xs text-muted-foreground">Start a worker from a task to follow its output here.</p>}
      {data?.[2].map((worker) => <div key={worker.id} className="grid gap-2 border-t pt-3">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="flex-1">#{worker.id} · Task {worker.task_id} · {worker.agent_id} · <span className="rounded bg-muted px-1.5 py-0.5">{worker.status}</span></span>
          <Button size="xs" variant="ghost" onClick={() => setOutput(output === worker.id ? undefined : worker.id)}>Output</Button>
          {!['abandoned', 'released'].includes(worker.status) && <>
          <Button size="xs" variant="outline" aria-pressed={!!worker.keep_open} disabled={busy}
            onClick={() => void act('worker-keep-open', { dispatch: worker.id, enabled: !worker.keep_open })}>
            {worker.keep_open ? <Check className="size-3.5" aria-hidden="true" /> : null}
            Keep open
          </Button>
          {(['deny', 'worker-abandon'] as const).map((action) =>
            <Button size="xs" variant="ghost" key={action} disabled={busy} onClick={() => {
              setIssue(''); setReason(''); setDecision({ action, id: worker.id })
            }}>{action === 'deny' ? 'Deny' : 'Abandon'}</Button>)}
          {worker.status === 'running' ? <Button size="xs" disabled={busy} variant="outline"
            onClick={() => void act('worker-stop', { dispatch: worker.id })}>Stop</Button> :
            <Button size="xs" variant="outline" disabled={busy || worker.status === 'starting'}
              onClick={() => { setIssue(''); setRelease(worker) }}>Release</Button>}
          </>}
        </div>
        <code className="break-all text-xs text-muted-foreground select-text">{worker.worktree}</code>
        {worker.status === 'abandoned' && <p className="text-xs text-muted-foreground">
          Delivery fenced · Process exit unconfirmed · {worker.abandon_reason}
        </p>}
        {output === worker.id && <WorkerOutput id={worker.id} />}
      </div>)}
    </section>
    <form className={section} onSubmit={(e) => {
      e.preventDefault()
      void act('gate-create', { question, bot: bot || undefined, option: options.split('\n').map((v) => v.trim()).filter(Boolean) },
        () => { setQuestion(''); setOptions('') })
    }}>
      <strong>New decision gate</strong>
      <Input aria-label="Question" placeholder="Question" value={question} onChange={(e) => setQuestion(e.target.value)} />
      <Textarea aria-label="Choices" placeholder="One choice per line" value={options} onChange={(e) => setOptions(e.target.value)} />
      <div className="flex justify-between">
        <select aria-label="Resume after decision" className={select} value={bot} onChange={(e) => setBot(e.target.value)}>
          <option value="">Run coordinator</option>
          {bots.map((b) => <option key={b.slug} value={b.slug}>Resume {b.name}</option>)}
        </select>
        <Button size="sm" type="submit" disabled={busy || !question.trim()}>Create gate</Button>
      </div>
    </form>
    <section className={section}>
      <strong>Message workers · Run #{run}</strong>
      <p className="text-xs text-muted-foreground">@all reaches active and retained workers. @idle reaches retained workers. Choose @agent to filter by agent.</p>
      <div className="flex gap-2">
        <select className={select} aria-label="Group mention" value={recipient} onChange={(e) => setRecipient(e.target.value)}>
          {Array.from(new Set(['@all', '@idle', ...(data?.[2] ?? []).map((w) => '@' + w.agent_id)])).map((to) => <option key={to}>{to}</option>)}
        </select>
        <Input aria-label="Group message" placeholder="Message" value={message} onChange={(e) => setMessage(e.target.value)} />
        <Button size="sm" disabled={busy || !message.trim() || !data?.[2].some((w) =>
          (w.status === 'running' || (w.status === 'done' && w.keep_open)) &&
          (recipient === '@all' || (recipient === '@idle' && w.status === 'done') || recipient === '@' + w.agent_id))}
          onClick={() => {
            const key = requestId.trim() || crypto.randomUUID()
            setRequestId(key)
            void act('send', { to: recipient, body: message, 'retry-request': key }, () => {
              setMessage('')
              setReceipt('Sent · ' + key)
              setRequestId('')
            })
          }}>Send to group</Button>
      </div>
      <div className="flex gap-2">
        <Input aria-label="Request ID" placeholder="Request ID · automatic for new messages" value={requestId}
          onChange={(e) => { setRequestId(e.target.value); setReceipt('') }} />
        <Button size="sm" variant="outline" disabled={busy || !requestId.trim()} onClick={() => void act('request-show', {})}>Request status</Button>
      </div>
      {receipt && <p role="status" className="text-xs select-text">{receipt}</p>}
    </section>
    {decision && <FormDialog title={(decision.action === 'deny' ? 'Deny request' : 'Abandon worker') + ' #' + decision.id}
      description={decision.action === 'deny' ? 'Send the reason to a worker awaiting a decision.' : 'Block delivery and resume. The process may still be running.'}
      busy={busy} error={issue} destructive disabled={!reason.trim()} submit={decision.action === 'deny' ? 'Send denial' : 'Fence worker'}
      onClose={() => setDecision(undefined)} onSubmit={() => void act(decision.action, { dispatch: decision.id, reason: reason.trim() }, () => setDecision(undefined))}>
      <Field label="Reason"><Textarea aria-label="Reason" value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
    </FormDialog>}
    {reset && <FormDialog title={'Reset run #' + run + '?'} description="Fence this run’s workers, reopen its tasks and cancel open gates. Processes may still be running."
      busy={busy} error={issue} destructive submit="Confirm reset" onClose={() => setReset(false)}
      onSubmit={() => void act('reset', {}, () => setReset(false))} />}
    {release && <FormDialog title="Release worker?" description={'Remove this worker’s isolated checkout at ' + release.worktree}
      busy={busy} error={issue} destructive submit="Release" onClose={() => setRelease(undefined)}
      onSubmit={() => void act('worker-release', { dispatch: release.id }, () => setRelease(undefined))} />}
  </>
}

export function Orchestration({ bots }: { bots: Bot[] }) {
  const [mail, setMail] = useState(false)
  const [selected, setSelected] = useState<number>()
  const [title, setTitle] = useState('')
  const [coordinator, setCoordinator] = useState('owner')
  const { data, error, reload } = useLive('runs', () => request<Run[]>('run-list'))
  const run = selected ?? data?.[0]?.id
  return <>
    <ContentHeader>
      <div role="tablist" aria-label="Orchestration">
        <PillTab active={!mail} onClick={() => setMail(false)}>Runs</PillTab>
        <PillTab active={mail} onClick={() => setMail(true)}>Messages</PillTab>
      </div>
    </ContentHeader>
    <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto grid max-w-3xl gap-4 p-6 text-sm">
        {mail ? <Mailbox bots={bots} /> : <>
          {error && <ErrorNote retry={reload}>{error}</ErrorNote>}
          <form className="flex flex-wrap gap-2" onSubmit={async (e) => {
            e.preventDefault()
            try {
              const row = await request<Run>('run-create', { title, coordinator })
              setTitle('')
              await reload()
              setSelected(row.id)
            } catch (e) { report('Cannot create run', e) }
          }}>
            <Input className="min-w-32 flex-1" aria-label="Run title" value={title} placeholder="Run title" onChange={(e) => setTitle(e.target.value)} />
            <select className={select} aria-label="Coordinator" value={coordinator} onChange={(e) => setCoordinator(e.target.value)}>
              <option value="owner">Me</option>
              {bots.map((b) => <option key={b.slug} value={'bot:' + b.slug}>{b.name}</option>)}
            </select>
            <Button type="submit" size="sm" disabled={!title.trim()}>Create run</Button>
          </form>
          {run && <>
            <select className={select} aria-label="Active run" value={run} onChange={(e) => {
              const id = Number(e.target.value)
              request('run-use', { run: id }).then(() => setSelected(id)).catch((err) => report('Cannot select run', err))
            }}>
              {data?.map((r) => <option key={r.id} value={r.id}>#{r.id} · {r.title} · {r.coordinator}</option>)}
            </select>
            <RunDetails key={run} run={run} bots={bots} />
          </>}
        </>}
      </div>
    </div>
  </>
}
