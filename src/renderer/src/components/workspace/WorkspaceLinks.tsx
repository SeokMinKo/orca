import { useEffect, useRef, useState } from 'react'
import { ExternalLink, RefreshCw, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { timeAgo } from '@/lib/format'
import { call, errorText, log, report } from '@/lib/ipc'
import { local, type Ports, type Reference } from '@/lib/local'
import { useLoad } from '@/lib/use-load'
import { ErrorNote, Field, FormDialog, IconButton } from '../shell/common'

const CHECKS: Record<string, string> = {
  passing: 'checks passed', failing: 'checks failed', pending: 'checks running', none: 'no checks'
}

function ReferenceItem({ reference, reload }: { reference: Reference; reload: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const act = async (what: string, work: () => Promise<unknown>): Promise<void> => {
    setBusy(true)
    try {
      await work()
    } catch (error) {
      report(what, error)
    } finally {
      await reload()
      setBusy(false)
    }
  }
  const { id, url, kind, number, title, state, checks, fetchedAt, error } = reference
  const name = `${kind === 'pull' ? 'Pull request' : 'Issue'} #${number}`
  return (
    <li className="flex min-w-0 items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs">
      <button type="button" title={url} aria-label={`Open ${name}`}
        className="flex min-w-0 items-center gap-1 rounded outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => call('open_external', { url }).catch((e) => report('Could not open the link', e))}>
        <span className="shrink-0 font-medium">#{number}</span>
        <span className="max-w-60 truncate">{title ?? url.replace('https://github.com/', '')}</span>
        <ExternalLink className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
      </button>
      {state ? <Badge variant="compactMuted">{state}</Badge> : null}
      {checks ? <Badge variant="compactMuted">{CHECKS[checks] ?? checks}</Badge> : null}
      <span className="shrink-0 text-2xs text-muted-foreground">
        {fetchedAt === null ? 'never looked up' : `as of ${timeAgo(fetchedAt)}`}
      </span>
      {error ? <span role="status" className="max-w-72 truncate text-2xs text-status-warning-text" title={error}>{error}</span> : null}
      <IconButton label={`Refresh ${name}`} side="bottom" disabled={busy}
        onClick={() => void act('Could not look this up', () => local.references.refresh(id))}>
        {busy ? <LoadingSpinner /> : <RefreshCw />}
      </IconButton>
      <IconButton label={`Remove ${name}`} side="bottom" disabled={busy}
        onClick={() => void act('Could not remove the link', () => local.references.remove(id))}>
        <X />
      </IconButton>
    </li>
  )
}

/** The linked issues and pull requests as last looked up. Only the button of one asks GitHub again. */
export function ReferenceStrip({ workspace, revision }: { workspace: string; revision: number }) {
  const list = useLoad(`references:${workspace}:${revision}`, () => local.references.list(workspace))
  if (list.error) {
    return <ErrorNote retry={list.reload}>{list.error}</ErrorNote>
  }
  if (!list.data?.length) {
    return null
  }
  return (
    <ul aria-label="Linked issues and pull requests" className="flex shrink-0 flex-wrap gap-1.5 border-b border-border px-3 py-1.5">
      {list.data.map((reference) => <ReferenceItem key={reference.id} reference={reference} reload={list.reload} />)}
    </ul>
  )
}

function AddReference({ workspace, onClose, onAdded }: { workspace: string; onClose: () => void; onAdded: () => void }) {
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const add = async (): Promise<void> => {
    setBusy(true)
    try {
      await local.references.add(workspace, url)
      onAdded()
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
    }
  }
  return (
    <FormDialog title="Link an issue or pull request" submit="Link" busy={busy} disabled={!url.trim()} error={error}
      description="The link stays on this computer. OrcaLite asks GitHub about it through your gh only when you press its refresh button."
      onClose={onClose} onSubmit={() => void add()}>
      <Field label="Address">
        <Input autoFocus value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://github.com/owner/repo/pull/1"
          className="font-mono text-xs" spellCheck={false} autoCapitalize="off" autoCorrect="off" />
      </Field>
    </FormDialog>
  )
}

function PortsDialog({ workspace, onClose }: { workspace: string; onClose: () => void }) {
  const [state, setState] = useState<{ found?: Ports; error?: string; busy: boolean }>({ busy: true })
  const run = useRef(0)
  const look = async (): Promise<void> => {
    const id = ++run.current
    setState((old) => ({ ...old, busy: true }))
    try {
      const found = await local.ports(workspace)
      if (id === run.current) setState({ found, busy: false })
    } catch (error) {
      if (id !== run.current) return
      log('warn', 'ports_failed', { reason: errorText(error) })
      setState((old) => ({ ...old, error: errorText(error), busy: false }))
    }
  }
  // The user opened this to see them. After that only the button looks again.
  const first = useRef(look)
  useEffect(() => {
    void first.current()
    return () => { run.current++ }
  }, [])
  const { found, error, busy } = state
  return (
    <FormDialog wide title="Ports of this worktree" description="Local TCP ports that its programs and terminals listen on, as of the last look."
      submit={busy ? 'Looking…' : 'Look again'} disabled={busy} onClose={onClose} onSubmit={() => void look()}>
      <div aria-live="polite" className="grid gap-3 text-xs">
        {error ? <ErrorNote>{error}</ErrorNote> : null}
        {found && found.ports.length > 0 ? (
          <table className="w-full">
            <thead className="text-muted-foreground"><tr>
              {['Port', 'Address', 'Program', 'PID', 'Terminal'].map((name) => <th key={name} className="py-1 text-left font-medium">{name}</th>)}
            </tr></thead>
            <tbody className="divide-y divide-border tabular-nums select-text">
              {found.ports.map((port) => (
                <tr key={`${port.pid}:${port.address}:${port.port}`}>
                  <td className="py-1 font-medium">{port.port}</td>
                  <td className="font-mono">{port.address}</td>
                  <td>{port.process}</td>
                  <td>{port.pid}</td>
                  <td>{port.terminal ?? '–'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
        {found && found.ports.length === 0 ? <p>No program of this worktree listens on a port.</p> : null}
        {found ? (
          <ul aria-label="What could not be seen" className="grid gap-1 text-status-warning-text">
            {found.unreadable.length > 0 ? (
              <li>The ports of {found.unreadable.map((p) => `${p.process} (${p.pid})`).join(', ')} may not be read.</li>
            ) : null}
            {found.hidden > 0 ? <li>{found.hidden} other {found.hidden === 1 ? 'program does' : 'programs do'} not tell the folder, so some may belong here.</li> : null}
            {found.daemonError ? <li>Terminals are missing from this list: {found.daemonError}</li> : null}
            {found.byFolder ? null : <li>This system does not tell the folder of a program, so only programs started from OrcaLite are listed.</li>}
          </ul>
        ) : null}
      </div>
    </FormDialog>
  )
}

export function LinkDialog({ kind, workspace, onClose, onAdded }: {
  kind: 'reference' | 'ports'
  workspace: string
  onClose: () => void
  onAdded: () => void
}) {
  return kind === 'ports'
    ? <PortsDialog workspace={workspace} onClose={onClose} />
    : <AddReference workspace={workspace} onClose={onClose} onAdded={onAdded} />
}
