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
import { t } from '@/lib/i18n'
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

const ACCESS: Record<AccessMode, string> = { read: t('Read only'), ask: t('Ask'), edit: t('Workspace Edit'), full: t('Full access') }

export function ImportBot({ close, imported }: { close: () => void; imported: (slug: string) => void }) {
  const agents = useApp((state) => state.agents)
  const [agent, setAgent] = useState('')
  const [mode, setMode] = useState<AccessMode>('read')
  const { choose, dialog } = useModeChoice(setMode)
  const [from, setFrom] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  return <FormDialog title={t('Import bot')} description={t('Copy SOUL.md, MEMORY.md, memory and skills from one folder. The source stays read-only.')}
    onClose={close} disabled={!/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(from.trim())} submit={t('Import copy')} error={error} busy={busy}
    onSubmit={() => {
      setBusy(true)
      local.importBot(from.trim(), agent || undefined, mode).then((bot) => {
        // What the core saved, not what was chosen here.
        toast.success(t`Imported ${String(bot.name)}`, { description: t`Access: ${ACCESS[bot.mode as AccessMode]}` })
        imported(String(bot.slug))
      })
        .catch((e) => setError(errorText(e))).finally(() => setBusy(false))
    }}>
    <Field label={t('Source folder')}><Input autoFocus placeholder={t('Absolute folder path')} value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
    <Field label={t('Agent')}>
      <select aria-label={t('Import agent')} className={select} value={agent} onChange={(e) => setAgent(e.target.value)}>
        <option value="">{t('Automatic')}</option>
        {installedAgents(agents).map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </select>
    </Field>
    <Field label={t('Access')} action={mode === 'full' ? <FullAccessBadge /> : null}
      hint={mode === 'full' ? t('You allowed this. Also when a schedule or another bot starts it, without anybody watching.')
        : t('Access set in its bot.json is ignored. The copy gets only what you choose here.')}>
      <select aria-label={t('Import access mode')} className={select} value={mode} onChange={(e) => choose(e.target.value as AccessMode)}>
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
    } catch (e) { report(t('Could not deliver message'), e) } finally { setBusy(false) }
  }
  return <>
    <form className={section} onSubmit={(e) => { e.preventDefault(); void send() }}>
      {reply ? <strong>{t`Reply to ${reply.sender} · #${reply.id}`}</strong> :
        <div className="grid grid-cols-3 gap-3">
          <Field label={t('From')}><select className={select} value={from} onChange={(e) => setFrom(e.target.value)}>
            <option value="owner">{t('Me')}</option>
            {bots.map((b) => <option key={b.slug} value={'bot:' + b.slug}>{b.name}</option>)}
          </select></Field>
          <Field label={t('To')}><select className={select} value={to} onChange={(e) => setTo(e.target.value)}>
            {bots.map((b) => <option key={b.slug} value={b.slug}>{b.name}</option>)}
          </select></Field>
          <Field label={t('Message')}><select className={select} value={type} onChange={(e) => setType(e.target.value)}>
            <option value="handoff">{t('Handoff')}</option><option value="question">{t('Question')}</option><option value="status">{t('Status only')}</option>
          </select></Field>
        </div>}
      <Textarea aria-label={t('Message body')} value={body} onChange={(e) => setBody(e.target.value)} placeholder={t('What should the recipient know?')} />
      <div className="flex items-center gap-2">
        <p className="flex-1 text-xs text-muted-foreground">{t('Handoffs and questions start the recipient’s agent. Results appear in its chat and board.')}</p>
        {reply && <Button type="button" variant="ghost" size="sm" onClick={() => setReply(undefined)}>{t('Cancel reply')}</Button>}
        <Button type="submit" size="sm" disabled={busy || !body.trim() || (!reply && (!to || from === 'bot:' + to))}>{t('Send')}</Button>
      </div>
    </form>
    {error && <ErrorNote retry={reload}>{error}</ErrorNote>}
    {data?.slice().reverse().map((m) => <article className={section} key={m.id}>
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="flex-1">#{m.id} · {m.sender} → {m.recipient} · {m.kind} {m.reply_to && t('to #') + m.reply_to}</span>
        <Button size="xs" variant="outline" disabled={busy} onClick={() => setReply(m)}>{t('Reply')}</Button>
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
      <span className="text-xs text-muted-foreground">{t`Decision gate #${g.id} · ${g.status}`}</span>
      {g.status !== 'open' ? <p>{g.question} · {g.resolution}</p> :
        <Decision question={g.question} options={JSON.parse(g.options)} answer={async (answer) => {
          await request('gate-resolve', { run, gate: g.id, answer })
          await reload()
        }} />}
    </div>)}
    <div className={section}>
      <div className="flex flex-wrap items-center gap-3">
        <strong className="mr-auto">{t('Tasks')}</strong>
        <select className={select} value={repo} aria-label={t('Worker repository')} onChange={(e) => setRepo(e.target.value)}>
          {repos?.map((r) => <option key={r.path} value={r.path}>{r.name}</option>)}
        </select>
        <AgentPicker value={agent} onChange={setAgent} />
      </div>
      <p className="text-xs text-muted-foreground">{t('Workers run with workspace edit access in a separate worktree.')}</p>
      {data?.[1].map((task) => <div key={task.id} className="grid gap-2 border-t pt-3">
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 break-words">#{task.id} {task.title} · {task.status}</span>
          <Button size="xs" variant="ghost" onClick={() => setTask({ ...task, deps: JSON.parse(task.deps).join(',') })}>{t('Edit')}</Button>
          <Button size="xs" variant="outline" disabled={busy || !repo || !agent || !['pending','failed','ready'].includes(task.status)}
            onClick={() => void act('worker-start', { task: task.id, repo, agent })}>{t('Start worker')}</Button>
        </div>
        <span className="text-xs text-muted-foreground">{task.note} {task.deps !== '[]' && t('Depends on ') + task.deps}</span>
      </div>)}
      <form className="grid gap-2 border-t pt-3" onSubmit={(e) => {
        e.preventDefault()
        void act(task.id ? 'task-update' : 'task-create', {
          task: task.id, title: task.title, spec: task.spec, status: task.status, note: task.note, deps: task.deps
        }, () => setTask({}))
      }}>
        <Input aria-label={t('Task title')} value={task.title ?? ''} placeholder={t('Task title')} onChange={(e) => setTask({ ...task, title: e.target.value })} />
        <Textarea aria-label={t('Worker instructions')} placeholder={t('Worker instructions')} value={task.spec ?? ''} onChange={(e) => setTask({ ...task, spec: e.target.value })} />
        <div className="flex flex-wrap gap-2">
          <Input className="min-w-32 flex-1" aria-label={t('Dependencies')} placeholder={t('Dependency IDs, comma separated')} value={task.deps ?? ''}
            onChange={(e) => setTask({ ...task, deps: e.target.value })} />
          {task.id && <>
            <Input aria-label={t('Task note')} className="min-w-28 flex-1" placeholder={t('Note')} value={task.note ?? ''} onChange={(e) => setTask({ ...task, note: e.target.value })} />
            <select aria-label={t('Task status')} className={select} value={task.status} onChange={(e) => setTask({ ...task, status: e.target.value })}>
              {['pending','ready','dispatched','blocked','completed','failed','cancelled'].map((s) => <option key={s}>{s}</option>)}
            </select>
            <Button type="button" variant="ghost" size="sm" onClick={() => setTask({})}>{t('Cancel')}</Button>
          </>}
          <Button size="sm" type="submit" disabled={busy || !task.title?.trim()}>{task.id ? t('Save task') : t('Add task')}</Button>
        </div>
      </form>
    </div>
    <section className={section}>
      <div className="flex items-center justify-between">
        <strong>{t('Workers')}</strong>
        <Button size="xs" variant="outline" disabled={busy} onClick={() => { setIssue(''); setReset(true) }}>{t('Reset run')}</Button>
      </div>
      {!data?.[2].length && <p className="text-xs text-muted-foreground">{t('Start a worker from a task to follow its output here.')}</p>}
      {data?.[2].map((worker) => <div key={worker.id} className="grid gap-2 border-t pt-3">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="flex-1">{t`#${worker.id} · Task ${worker.task_id} · ${worker.agent_id} ·`}{' '} <span className="rounded bg-muted px-1.5 py-0.5">{worker.status}</span></span>
          <Button size="xs" variant="ghost" onClick={() => setOutput(output === worker.id ? undefined : worker.id)}>{t('Output')}</Button>
          {!['abandoned', 'released'].includes(worker.status) && <>
          <Button size="xs" variant="outline" aria-pressed={!!worker.keep_open} disabled={busy}
            onClick={() => void act('worker-keep-open', { dispatch: worker.id, enabled: !worker.keep_open })}>
            {worker.keep_open ? <Check className="size-3.5" aria-hidden="true" /> : null}
            {t('Keep open')}
          </Button>
          {(['deny', 'worker-abandon'] as const).map((action) =>
            <Button size="xs" variant="ghost" key={action} disabled={busy} onClick={() => {
              setIssue(''); setReason(''); setDecision({ action, id: worker.id })
            }}>{action === 'deny' ? t('Deny') : t('Abandon')}</Button>)}
          {worker.status === 'running' ? <Button size="xs" disabled={busy} variant="outline"
            onClick={() => void act('worker-stop', { dispatch: worker.id })}>{t('Stop')}</Button> :
            <Button size="xs" variant="outline" disabled={busy || worker.status === 'starting'}
              onClick={() => { setIssue(''); setRelease(worker) }}>{t('Release')}</Button>}
          </>}
        </div>
        <code className="break-all text-xs text-muted-foreground select-text">{worker.worktree}</code>
        {worker.status === 'abandoned' && <p className="text-xs text-muted-foreground">
          {t`Delivery fenced · Process exit unconfirmed · ${worker.abandon_reason}`}
        </p>}
        {output === worker.id && <WorkerOutput id={worker.id} />}
      </div>)}
    </section>
    <form className={section} onSubmit={(e) => {
      e.preventDefault()
      void act('gate-create', { question, bot: bot || undefined, option: options.split('\n').map((v) => v.trim()).filter(Boolean) },
        () => { setQuestion(''); setOptions('') })
    }}>
      <strong>{t('New decision gate')}</strong>
      <Input aria-label={t('Question')} placeholder={t('Question')} value={question} onChange={(e) => setQuestion(e.target.value)} />
      <Textarea aria-label={t('Choices')} placeholder={t('One choice per line')} value={options} onChange={(e) => setOptions(e.target.value)} />
      <div className="flex justify-between">
        <select aria-label={t('Resume after decision')} className={select} value={bot} onChange={(e) => setBot(e.target.value)}>
          <option value="">{t('Run coordinator')}</option>
          {bots.map((b) => <option key={b.slug} value={b.slug}>{t`Resume ${b.name}`}</option>)}
        </select>
        <Button size="sm" type="submit" disabled={busy || !question.trim()}>{t('Create gate')}</Button>
      </div>
    </form>
    <section className={section}>
      <strong>{t`Message workers · Run #${run}`}</strong>
      <p className="text-xs text-muted-foreground">{t('@all reaches active and retained workers. @idle reaches retained workers. Choose @agent to filter by agent.')}</p>
      <div className="flex gap-2">
        <select className={select} aria-label={t('Group mention')} value={recipient} onChange={(e) => setRecipient(e.target.value)}>
          {Array.from(new Set(['@all', '@idle', ...(data?.[2] ?? []).map((w) => '@' + w.agent_id)])).map((to) => <option key={to}>{to}</option>)}
        </select>
        <Input aria-label={t('Group message')} placeholder={t('Message')} value={message} onChange={(e) => setMessage(e.target.value)} />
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
          }}>{t('Send to group')}</Button>
      </div>
      <div className="flex gap-2">
        <Input aria-label={t('Request ID')} placeholder={t('Request ID · automatic for new messages')} value={requestId}
          onChange={(e) => { setRequestId(e.target.value); setReceipt('') }} />
        <Button size="sm" variant="outline" disabled={busy || !requestId.trim()} onClick={() => void act('request-show', {})}>{t('Request status')}</Button>
      </div>
      {receipt && <p role="status" className="text-xs select-text">{receipt}</p>}
    </section>
    {decision && <FormDialog title={(decision.action === 'deny' ? t('Deny request') : t('Abandon worker')) + ' #' + decision.id}
      description={decision.action === 'deny' ? t('Send the reason to a worker awaiting a decision.') : t('Block delivery and resume. The process may still be running.')}
      busy={busy} error={issue} destructive disabled={!reason.trim()} submit={decision.action === 'deny' ? t('Send denial') : t('Fence worker')}
      onClose={() => setDecision(undefined)} onSubmit={() => void act(decision.action, { dispatch: decision.id, reason: reason.trim() }, () => setDecision(undefined))}>
      <Field label={t('Reason')}><Textarea aria-label={t('Reason')} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
    </FormDialog>}
    {reset && <FormDialog title={t('Reset run #') + run + '?'} description={t('Fence this run’s workers, reopen its tasks and cancel open gates. Processes may still be running.')}
      busy={busy} error={issue} destructive submit={t('Confirm reset')} onClose={() => setReset(false)}
      onSubmit={() => void act('reset', {}, () => setReset(false))} />}
    {release && <FormDialog title={t('Release worker?')} description={t('Remove this worker’s isolated checkout at ') + release.worktree}
      busy={busy} error={issue} destructive submit={t('Release')} onClose={() => setRelease(undefined)}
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
      <div role="tablist" aria-label={t('Orchestration')}>
        <PillTab active={!mail} onClick={() => setMail(false)}>{t('Runs')}</PillTab>
        <PillTab active={mail} onClick={() => setMail(true)}>{t('Messages')}</PillTab>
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
            } catch (e) { report(t('Cannot create run'), e) }
          }}>
            <Input className="min-w-32 flex-1" aria-label={t('Run title')} value={title} placeholder={t('Run title')} onChange={(e) => setTitle(e.target.value)} />
            <select className={select} aria-label={t('Coordinator')} value={coordinator} onChange={(e) => setCoordinator(e.target.value)}>
              <option value="owner">{t('Me')}</option>
              {bots.map((b) => <option key={b.slug} value={'bot:' + b.slug}>{b.name}</option>)}
            </select>
            <Button type="submit" size="sm" disabled={!title.trim()}>{t('Create run')}</Button>
          </form>
          {run && <>
            <select className={select} aria-label={t('Active run')} value={run} onChange={(e) => {
              const id = Number(e.target.value)
              request('run-use', { run: id }).then(() => setSelected(id)).catch((err) => report(t('Cannot select run'), err))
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
