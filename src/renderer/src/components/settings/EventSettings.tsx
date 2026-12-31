import { useState } from 'react'
import { Plus, RefreshCw, Trash2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { joinArgs, splitArgs, timeAgo } from '@/lib/format'
import { errorText, report } from '@/lib/ipc'
import { local, type EventHook, type HookTest } from '@/lib/local'
import { useLoad } from '@/lib/use-load'
import { t } from '@/lib/i18n'
import { ErrorNote, Field, FormDialog, IconButton } from '../shell/common'
import { Group, Row } from './rows'

const EVENTS: Record<string, string> = {
  'item.needs_you': t('An item needs you'),
  'gate.created': t('A decision is needed'),
  'worker.done': t('A worker finished'),
  'worker.failed': t('A worker failed'),
  'automation.failed': t('An automation failed'),
  'chat.done': t('A reply finished'),
  'chat.failed': t('A reply failed'),
  'chat.approval': t('A plan waits for approval'),
  'group.done': t('A discussion finished')
}
const NOTICES: Record<string, string> = {
  shown: t('shown'), recorded: t('recorded only'), off: t('notifications were off'), expired: t('too old to show'), limited: t('too many at once')
}
const STATES: Record<EventHook['state'], string> = {
  trusted: t('Approved'), untrusted: t('Not approved'), changed: t('Changed since approval'), invalid: t('Cannot run')
}
const eventName = (kind: string): string => EVENTS[kind] ?? kind

function Notifications() {
  const state = useLoad('notifications', local.notifications)
  const [saving, setSaving] = useState(false)
  return (
    <Group title={t('Notifications')} hint={t('A system notification when something waits for you or has ended. The system also has to allow them.')}
      action={<Button size="sm" variant="ghost" onClick={() => void state.reload()}><RefreshCw /> {t('Refresh')}</Button>}>
      <Row label={t('Show notifications')}>
        <Switch aria-label={t('Show notifications')} checked={state.data?.enabled ?? false} disabled={saving || !state.data}
          onCheckedChange={(on) => {
            setSaving(true)
            void local.notify(on).catch((e) => report(t('Could not change notifications'), e))
              .finally(async () => { await state.reload(); setSaving(false) })
          }} />
      </Row>
      {state.error ? <ErrorNote retry={state.reload}>{state.error}</ErrorNote> : null}
      {state.data?.recent.map((event) => (
        <Row key={event.id} label={event.title} hint={[eventName(event.kind), event.bot, timeAgo(event.createdAt)].filter(Boolean).join(' · ')}>
          <span className="text-2xs text-muted-foreground">{event.notice ? (NOTICES[event.notice] ?? event.notice) : t('waiting')}</span>
        </Row>
      ))}
      {state.data?.recent.length === 0 ? <Row label={<span className="text-muted-foreground">{t('Nothing has happened yet.')}</span>} /> : null}
    </Group>
  )
}

function AddHook({ events, onClose, onAdded }: { events: string[]; onClose: () => void; onAdded: () => Promise<void> }) {
  const [event, setEvent] = useState(events[0] ?? '')
  const [command, setCommand] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const add = async (): Promise<void> => {
    setBusy(true)
    try {
      await local.eventHooks.add(event, splitArgs(command))
      await onAdded()
      onClose()
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
    }
  }
  return (
    <FormDialog title={t('Add a hook')} submit={t('Add')} busy={busy} disabled={!command.trim()} error={error} onClose={onClose} onSubmit={() => void add()}
      description={t('A program of yours that runs after an event and gets it as JSON on standard input. It does not run before you approve it.')}>
      <Field label={t('Event')}>
        <select className="h-8 rounded-md border bg-background px-2 text-xs" value={event} onChange={(e) => setEvent(e.target.value)}>
          {events.map((kind) => <option key={kind} value={kind}>{eventName(kind)}</option>)}
        </select>
      </Field>
      <Field label={t('Program and arguments')} hint={t('The full path of the program first. No shell reads this line.')}>
        <Input value={command} onChange={(e) => setCommand(e.target.value)} className="font-mono text-xs" spellCheck={false} autoCapitalize="off" autoCorrect="off" />
      </Field>
    </FormDialog>
  )
}

/** Everything the approval is about. The hash sent is the one on screen. */
function ApproveHook({ hook, onClose, onDone }: { hook: EventHook & { sha256: string }; onClose: () => void; onDone: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const facts = [[t('Event'), eventName(hook.event)], [t('Command'), joinArgs(hook.command)], [t('Program file'), hook.path ?? ''], ['SHA-256', hook.sha256]]
  return (
    <FormDialog wide title={t('Approve this hook?')} submit={t('Approve')} busy={busy} error={error} onClose={onClose}
      description={t('It then runs with your rights after each such event, without asking. A change to the program or its arguments takes the approval back.')}
      onSubmit={() => {
        setBusy(true)
        local.eventHooks.trust(hook.id, hook.sha256).then(onDone).then(onClose, (e) => { setError(errorText(e)); setBusy(false) })
      }}>
      <dl className="grid gap-2 rounded-lg border bg-muted/50 p-3 text-xs select-text">
        {facts.map(([name, value]) => (
          <div key={name}><dt className="text-muted-foreground">{name}</dt><dd className="font-mono break-all">{value}</dd></div>
        ))}
      </dl>
    </FormDialog>
  )
}

function Hooks() {
  const state = useLoad('event-hooks', local.eventHooks.list)
  const [adding, setAdding] = useState(false)
  const [approving, setApproving] = useState<(EventHook & { sha256: string }) | null>(null)
  const [removing, setRemoving] = useState<EventHook | null>(null)
  const [busy, setBusy] = useState(false)
  const [tested, setTested] = useState<{ id: number; run: HookTest } | null>(null)
  const act = async (what: string, work: () => Promise<unknown>): Promise<void> => {
    setBusy(true)
    try {
      await work()
    } catch (error) {
      report(what, error)
    } finally {
      await state.reload()
      setBusy(false)
    }
  }
  return (
    <>
      <Group title={t('Hooks')} hint={t('Programs that run after an event.')}
        action={<div className="flex gap-1">
          <Button size="sm" variant="ghost" onClick={() => void state.reload()}><RefreshCw /> {t('Refresh')}</Button>
          <Button size="sm" variant="outline" disabled={!state.data} onClick={() => setAdding(true)}><Plus /> {t('Add hook')}</Button>
        </div>}>
        {state.error ? <ErrorNote retry={state.reload}>{state.error}</ErrorNote> : null}
        {state.data?.hooks.map((hook) => {
          const { id, sha256 } = hook
          const command = joinArgs(hook.command)
          return (
            <Row key={id} label={<span className="font-mono text-xs break-all">{command}</span>} hint={<>
              {eventName(hook.event)}
              {hook.state === 'changed' ? <span className="block text-status-warning-text">{t('The program or its arguments are not those you approved. It does not run until you approve it again.')}</span> : null}
              {hook.error ? <span className="block text-destructive">{hook.error}</span> : null}
              {tested?.id === id ? (
                <span role="status" className="block">
                  {t`Test: ${tested.run.status}${tested.run.exitCode === null ? '' : `, exit code ${tested.run.exitCode}`}, ${tested.run.durationMs} ms${tested.run.error ? ` · ${tested.run.error}` : ''}`}
                  {tested.run.stdout || tested.run.stderr ? <code className="block whitespace-pre-wrap">{tested.run.stdout}{tested.run.stderr}</code> : null}
                </span>
              ) : null}
            </>}>
              <Badge variant={hook.state === 'invalid' ? 'destructive' : hook.state === 'changed' ? 'outline' : 'compactMuted'}>{STATES[hook.state]}</Badge>
              {hook.state === 'trusted' ? (
                <Button size="sm" variant="ghost" aria-label={t`Test ${command}`} disabled={busy}
                  onClick={() => void act(t('Could not test the hook'), async () => setTested({ id, run: await local.eventHooks.test(id) }))}>{t('Test')}</Button>
              ) : null}
              {sha256 && hook.state !== 'trusted' ? (
                <Button size="sm" variant="outline" aria-label={t`Review ${command}`} disabled={busy} onClick={() => setApproving({ ...hook, sha256 })}>{t('Review…')}</Button>
              ) : null}
              <IconButton label={t`Remove ${command}`} disabled={busy} onClick={() => setRemoving(hook)}><Trash2 /></IconButton>
            </Row>
          )
        })}
        {state.data?.hooks.length === 0 ? <Row label={<span className="text-muted-foreground">{t('No hooks yet.')}</span>} /> : null}
      </Group>
      <Group title={t('Hook runs')} hint={t('The latest first')}>
        {state.data?.runs.map((run) => (
          <Row key={`${run.eventId}:${run.hookId}`} label={run.title} hint={[eventName(run.event), timeAgo(run.startedAt), run.error].filter(Boolean).join(' · ')}>
            <Badge variant="compactMuted">{run.status}{run.exitCode ? ` (${run.exitCode})` : ''}</Badge>
          </Row>
        ))}
        {state.data?.runs.length === 0 ? <Row label={<span className="text-muted-foreground">{t('No hook has run yet.')}</span>} /> : null}
      </Group>
      {adding ? <AddHook events={state.data?.events ?? []} onClose={() => setAdding(false)} onAdded={state.reload} /> : null}
      {approving ? <ApproveHook hook={approving} onClose={() => setApproving(null)} onDone={state.reload} /> : null}
      {removing ? (
        <FormDialog title={t('Remove this hook?')} submit={t('Remove')} destructive description={t`${joinArgs(removing.command)} no longer runs. The program itself stays.`}
          onClose={() => setRemoving(null)} onSubmit={() => {
            const { id } = removing
            setRemoving(null)
            void act(t('Could not remove the hook'), () => local.eventHooks.remove(id))
          }} />
      ) : null}
    </>
  )
}

export function EventSettings() {
  return <><Notifications /><Hooks /></>
}
