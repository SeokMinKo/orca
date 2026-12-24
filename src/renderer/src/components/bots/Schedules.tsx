import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { call, errorText, type Bot } from '@/lib/ipc'
import { useLoad } from '@/lib/use-load'
import { ContentHeader, ErrorNote, Field, FormDialog } from '../shell/common'

type Schedule = { id: number; name: string; bot: string; nextRunAt?: number; cron?: string; enabled: boolean }
type Run = { id: number; automationId: number; status: string; output: string; startedAt: number; error?: string }
const action = <T,>(action: string, input: object = {}) => call<T>('automation_action', { action, input })

export function Schedules({ bots }: { bots: Bot[] }) {
  const [bot, setBot] = useState(bots[0]?.slug ?? '')
  const [name, setName] = useState('')
  const [prompt, setPrompt] = useState('')
  const [cron, setCron] = useState(false)
  const [when, setWhen] = useState('60')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [remove, setRemove] = useState<Schedule>()
  const { data, reload, error: loadError } = useLoad('schedules', () =>
    Promise.all([action<Schedule[]>('list'), action<Run[]>('runs')]))
  useEffect(() => {
    const timer = setInterval(reload, 2500)
    return () => clearInterval(timer)
  }, [reload])
  const submit = async (id?: number) => {
    setBusy(true)
    setError('')
    try {
      if (id) {
        await action('remove', { id })
        setRemove(undefined)
      } else {
        await action('create', { name: name.trim() || bot, bot, prompt,
          ...(cron ? { cron: when } : { at: Date.now() + Number(when) * 1000 }) })
        setPrompt('')
      }
      await reload()
    } catch (e) { setError(errorText(e)) } finally { setBusy(false) }
  }
  return <>
    <ContentHeader>Local automations</ContentHeader>
    <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto grid max-w-3xl gap-5 p-6 text-sm">
        <form className="grid gap-3 rounded-xl border bg-card p-4" onSubmit={(e) => { e.preventDefault(); void submit() }}>
          <strong>Schedule a bot</strong>
          <p className="text-xs text-muted-foreground">The local daemon runs this prompt even after the window closes.</p>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Bot"><select className="rounded-md border bg-background p-2" value={bot} onChange={(e) => setBot(e.target.value)}>
              {bots.map((b) => <option key={b.slug} value={b.slug}>{b.name}</option>)}
            </select></Field>
            <Field label="Name"><Input value={name} placeholder={bot} onChange={(e) => setName(e.target.value)} /></Field>
            <Field label="Schedule"><select className="rounded-md border bg-background p-2" value={cron ? 'cron' : 'once'}
              onChange={(e) => { setCron(e.target.value === 'cron'); setWhen(e.target.value === 'cron' ? '0 9 * * 1-5' : '60') }}>
              <option value="once">Once</option><option value="cron">Cron</option>
            </select></Field>
            <Field label={cron ? 'Cron expression' : 'Delay in seconds'}><Input type={cron ? 'text' : 'number'} min={1} required
              value={when} onChange={(e) => setWhen(e.target.value)} /></Field>
          </div>
          <Field label="Prompt"><Textarea rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} /></Field>
          <Button type="submit" className="justify-self-end" disabled={!bot || busy || !prompt.trim()}>Create automation</Button>
        </form>
        {(loadError || error) && <ErrorNote retry={reload}>{loadError || error}</ErrorNote>}
        <strong>Schedules</strong>
        {data?.[0].map((job) => <div className="flex items-center gap-2 border-b pb-2" key={job.id}>
          <div className="flex-1">{job.name} · {job.bot ?? 'Command'}
            <div className="text-xs text-muted-foreground">{job.cron} {job.enabled && job.nextRunAt ? new Date(job.nextRunAt).toLocaleString() : 'Inactive'}</div>
          </div>
          <Button size="xs" variant="ghost" onClick={() => { setError(''); setRemove(job) }}>Remove</Button>
        </div>)}
        <strong>Recent runs</strong>
        {data?.[1].map((run) => <details className="text-xs" key={run.id}>
          <summary className="cursor-pointer">{data[0].find((j) => j.id === run.automationId)?.name ?? run.automationId} · {run.status} · {new Date(run.startedAt).toLocaleString()}</summary>
          <pre className="whitespace-pre-wrap break-all select-text">{run.error || run.output}</pre>
        </details>)}
      </div>
    </div>
    {remove && <FormDialog title={'Remove ' + remove.name + '?'} submit="Remove" destructive error={error} busy={busy}
      description="This removes the schedule and its run history." onClose={() => setRemove(undefined)} onSubmit={() => void submit(remove.id)} />}
  </>
}
