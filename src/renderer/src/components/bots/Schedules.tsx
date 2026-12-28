import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { call, errorText, log, type Bot } from '@/lib/ipc'
import { useLoad } from '@/lib/use-load'
import { ContentHeader, ErrorNote, Field, FormDialog } from '../shell/common'

type Schedule = {
  id: number; name: string; bot?: string; prompt: string; command: string[]; nextRunAt?: number
  cron?: string; git?: string; watch?: string; enabled: boolean; debounceMs: number; concurrency: number
  approved: boolean; sha256?: string
}
type Run = { id: number; automationId: number; status: string; output: string; startedAt: number; error?: string }
const action = <T,>(action: string, input: object = {}) => call<T>('automation_action', { action, input })
const select = 'min-w-0 rounded-md border bg-background p-2'
const panel = 'grid gap-3 rounded-xl border bg-card p-4'
const trigger = (job: Schedule) => job.git ? 'git' : job.watch ? 'watch' : job.cron ? 'cron' : 'once'

function Editor({ bots, job, busy, cancel, save }: {
  bots: Bot[]; job?: Schedule; busy: boolean; cancel: () => void
  save: (read: () => object) => void
}) {
  const [bot, setBot] = useState(job?.bot ?? (job?.command.length ? '' : bots[0]?.slug ?? ''))
  const [custom, setCustom] = useState(job ? job.command.length > 0 : !bots.length)
  const [name, setName] = useState(job?.name ?? '')
  const [prompt, setPrompt] = useState(job?.prompt ?? '')
  const [command, setCommand] = useState(job?.command.length ? JSON.stringify(job.command) : '')
  const [kind, setKind] = useState(job ? trigger(job) : 'once')
  const [when, setWhen] = useState(job ? job.watch ?? job.git ?? job.cron ?? '' : '60')
  const [debounceMs, setDebounce] = useState(job?.debounceMs ?? 1000)
  const [concurrency, setConcurrency] = useState(job?.concurrency ?? 1)
  const [enabled, setEnabled] = useState(job?.enabled ?? true)
  const event = kind === 'git' || kind === 'watch'
  function fields() {
    const argv: unknown = custom ? JSON.parse(command) : []
    if (!Array.isArray(argv) || (custom && !argv.length) || argv.some((v) => typeof v !== 'string')) {
      throw new Error('Enter a JSON array of program and arguments')
    }
    const spec = { name: name.trim() || bot, bot: bot || null, prompt, command: argv, debounceMs, concurrency, enabled }
    if (job && trigger(job) === kind && when === (job.watch ?? job.git ?? job.cron ?? '')) return spec
    return { ...spec, ...(kind === 'once' ? { at: Date.now() + Number(when) * 1000 } : { [kind]: when }) }
  }
  return <form className={panel} onSubmit={(e) => { e.preventDefault(); save(fields) }}>
    <strong>{job ? 'Edit automation' : 'Create automation'}</strong>
    <p className="text-xs text-muted-foreground">The local daemon runs this automation even after the window closes.</p>
    <div className="grid grid-cols-2 gap-3">
      <Field label="Action"><select className={select} value={custom ? 'command' : 'prompt'}
        onChange={(e) => { setCustom(e.target.value === 'command'); setBot(e.target.value === 'command' ? '' : bots[0]?.slug ?? '') }}>
        <option value="prompt" disabled={!bots.length}>Bot prompt</option>
        <option value="command">Custom command</option>
      </select></Field>
      <Field label="Bot"><select className={select} value={bot} required={!custom} onChange={(e) => setBot(e.target.value)}>
        {custom && <option value="">No bot context</option>}
        {bot && !bots.some((b) => b.slug === bot) && <option value={bot}>{bot}</option>}
        {bots.map((b) => <option key={b.slug} value={b.slug}>{b.name}</option>)}
      </select></Field>
      <Field label="Name"><Input value={name} required={!bot} placeholder={bot} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label="Schedule"><select className={select} aria-label="Schedule" value={kind}
        onChange={(e) => {
          const next = e.target.value
          setKind(next)
          setWhen(next === 'cron' ? '0 9 * * 1-5' : next === 'once' ? '60' : '')
        }}>
        <option value="once">Once</option><option value="cron">Cron</option>
        <option value="git">Git HEAD or branch</option><option value="watch">File change</option>
      </select></Field>
      <Field label={kind === 'git' ? 'Repository path' : kind === 'watch' ? 'File or folder path' : kind === 'cron' ? 'Cron expression' : 'Delay in seconds'}>
        <Input type={kind === 'once' ? 'number' : 'text'} min={1} required={!job || kind !== 'once' || trigger(job) !== 'once'}
          placeholder={event ? 'Absolute path' : job && kind === 'once' ? 'Keep existing time' : ''}
          value={when} onChange={(e) => setWhen(e.target.value)} />
      </Field>
      {event && <Field label="Debounce (ms)"><Input type="number" required min={100} max={3600000}
        value={debounceMs} onChange={(e) => setDebounce(Number(e.target.value))} /></Field>}
      <Field label="Concurrency"><Input type="number" required min={1} max={8}
        value={concurrency} onChange={(e) => setConcurrency(Number(e.target.value))} /></Field>
    </div>
    <Field label={custom ? 'Prompt environment (optional)' : 'Prompt'}>
      <Textarea rows={custom ? 1 : 3} required={!custom} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
    </Field>
    {custom &&
      <Field label="Command (JSON array)" hint="Review and approve its SHA-256 in Details before it can run.">
        <Textarea rows={2} required placeholder='["program","argument"]' value={command} onChange={(e) => setCommand(e.target.value)} />
      </Field>}
    <div className="flex items-center gap-2">
      <label className="mr-auto flex items-center gap-2"><input type="checkbox" checked={enabled}
        onChange={(e) => setEnabled(e.target.checked)} />Enabled</label>
      {job && <Button type="button" variant="ghost" disabled={busy} onClick={cancel}>Cancel</Button>}
      <Button type="submit" disabled={busy}>{job ? 'Save changes' : 'Create automation'}</Button>
    </div>
  </form>
}

export function Schedules({ bots }: { bots: Bot[] }) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [remove, setRemove] = useState<Schedule>()
  const [detail, setDetail] = useState<Schedule>()
  const [editing, setEditing] = useState<Schedule>()
  const [revision, setRevision] = useState(0)
  const { data, reload, error: loadError } = useLoad('schedules', () =>
    Promise.all([action<Schedule[]>('list'), action<Run[]>('runs')]))
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) void reload() }, 2500)
    return () => clearInterval(timer)
  }, [reload])
  async function perform(work: () => Promise<unknown>) {
    setBusy(true)
    setError('')
    try {
      await work()
      await reload()
    } catch (e) {
      log('warn', 'automation_failed', { reason: errorText(e) })
      setError(errorText(e))
    } finally { setBusy(false) }
  }
  return <>
    <ContentHeader>Local automations</ContentHeader>
    <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto grid max-w-3xl gap-5 p-6 text-sm">
        <Editor key={editing ? 'edit' + editing.id : revision} bots={bots} job={editing} busy={busy} cancel={() => setEditing(undefined)}
          save={(fields) => void perform(async () => {
            if (editing) await call('automation_edit', { id: editing.id, patch: fields() })
            else await action('create', fields())
            setEditing(undefined)
            setDetail(undefined)
            setRevision((n) => n + 1)
          })} />
        {(loadError || error) && <ErrorNote retry={reload}>{loadError || error}</ErrorNote>}
        <strong>Schedules</strong>
        {data?.[0].map((job) => <div className="grid gap-2 border-b pb-2" key={job.id}>
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-0 flex-1 break-all">{job.name} · {job.bot ?? 'Command'}
              <div className="text-xs text-muted-foreground">{trigger(job)} · {!job.enabled ? 'Disabled' :
                job.nextRunAt ? new Date(job.nextRunAt).toLocaleString() : job.watch ?? job.git ?? 'Inactive'}</div>
            </div>
            <Button size="xs" variant="outline" disabled={busy} onClick={() => void perform(async () =>
              setDetail(detail?.id === job.id ? undefined : await call<Schedule>('automation_show', { id: job.id })))}>
              {detail?.id === job.id ? 'Hide' : 'Details'}
            </Button>
            <Button size="xs" variant="outline" disabled={busy} onClick={() => setEditing(job)}>Edit</Button>
            <Button size="xs" disabled={busy || !job.approved} onClick={() => void perform(() => call('automation_run', { id: job.id }))}>Run now</Button>
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => { setError(''); setRemove(job) }}>Remove</Button>
          </div>
          {detail?.id === job.id && <div className={panel}>
            <p className="break-all text-xs select-text">{detail.cron ?? detail.watch ?? detail.git ?? 'Once'} · Debounce {detail.debounceMs} ms · Concurrency {detail.concurrency}</p>
            <pre className="text-xs whitespace-pre-wrap break-all select-text">{detail.command.length ? JSON.stringify({ command: detail.command, bot: detail.bot, prompt: detail.prompt }, null, 2) : detail.prompt}</pre>
            {detail.sha256 && <>
              <code className="break-all text-xs select-text">SHA-256 · {detail.sha256}</code>
              {detail.approved ? 'Approved' : <Button size="sm" disabled={busy} onClick={() => void perform(async () => {
                await call('automation_approve', { id: detail.id, sha256: detail.sha256 })
                setDetail(undefined)
              })}>Approve SHA-256</Button>}
            </>}
          </div>}
        </div>)}
        <strong>Recent runs</strong>
        {data?.[1].map((run) => <div key={run.id} className="flex gap-2">
          <details className="min-w-0 flex-1 text-xs">
            <summary className="cursor-pointer">{data[0].find((j) => j.id === run.automationId)?.name ?? run.automationId} · {run.status} · {new Date(run.startedAt).toLocaleString()}</summary>
            <pre className="whitespace-pre-wrap break-all select-text">{run.error || run.output}</pre>
          </details>
          {run.status === 'running' && <Button size="xs" variant="outline" disabled={busy}
            onClick={() => void perform(() => call('automation_cancel_run', { runId: run.id }))}>Cancel run</Button>}
        </div>)}
      </div>
    </div>
    {remove && <FormDialog title={'Remove ' + remove.name + '?'} submit="Remove" destructive error={error} busy={busy}
      description="This removes the schedule and its run history." onClose={() => setRemove(undefined)}
      onSubmit={() => void perform(async () => {
        await action('remove', { id: remove.id })
        if (editing?.id === remove.id) setEditing(undefined)
        setRemove(undefined)
      })} />}
  </>
}
