import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { on, report, type Repo } from '@/lib/ipc'
import { local, type HookLog } from '@/lib/local'
import { useLoad } from '@/lib/use-load'
import { ErrorNote, FormDialog } from '../shell/common'

function usePlan(repo: Repo) {
  const plan = useLoad('hooks:' + repo.path, () => local.hooks(repo.id))
  const { reload } = plan
  useEffect(() => on('app://trust', (id) => { if (id === repo.id) void reload() }), [repo.id, reload])
  return plan
}

export function HooksBadge({ repo }: { repo: Repo }) {
  const [open, setOpen] = useState(false)
  const { data, error, reload } = usePlan(repo)
  useEffect(() => { void reload() }, [repo, reload])
  if (!data?.sha256 && !error) return null
  return <>
    <Button size="xs" variant="ghost-muted" onClick={() => setOpen(true)} title={data?.sha256 ?? error ?? ''}>
      {data?.trusted ? 'Trusted' : 'Review hooks'}
    </Button>
    {open && <FormDialog title={repo.name + ' · Worktree configuration'} submit="Done" onClose={() => setOpen(false)}
      onSubmit={() => setOpen(false)}><HookReview repo={repo} /></FormDialog>}
  </>
}

export function HookReview({ repo, path }: { repo: Repo; path?: string }) {
  const { data, error, reload } = usePlan(repo)
  const [log, setLog] = useState<HookLog>()
  useEffect(() => on('worktree://hook', (next) => {
    if (path && path !== next.workspace) return
    setLog((prev) => next.status === 'running' && prev?.status === 'running'
      ? { ...next, output: (prev.output + '\n' + next.output).slice(-65536) } : next)
  }), [path])
  if (error) return <ErrorNote retry={reload}>{error}</ErrorNote>
  if (!data?.sha256) return null
  return (
    <section className="scrollbar-sleek grid max-h-56 gap-2 overflow-auto rounded-lg border bg-muted/50 p-3 text-xs">
      <strong>{data.trusted ? 'Trusted configuration' : 'Review before running repository scripts'}</strong>
      <code className="break-all text-muted-foreground select-text">SHA-256 {data.sha256}</code>
      <pre className="whitespace-pre-wrap break-all select-text">{[
        data.setup && 'Setup\n' + data.setup, data.archive && 'Archive\n' + data.archive,
        data.shared.length && 'Shared · ' + data.shared.join(', '), data.copy.length && 'Copies · ' + data.copy.join(', ')
      ].filter(Boolean).join('\n')}</pre>
      {!data.trusted && <Button type="button" size="sm" className="justify-self-start" onClick={() =>
        local.hooks(repo.id, data.sha256).then(reload).catch((e) => { report('Approval failed', e); void reload() })
      }>Trust Repo Hooks</Button>}
      {log && <HookOutput log={log} />}
    </section>
  )
}

function HookOutput({ log }: { log: HookLog }) {
  return <details open className="text-xs">
    <summary className="cursor-pointer font-medium">{log.phase} · {log.status}</summary>
    <pre className="scrollbar-sleek max-h-40 overflow-auto whitespace-pre-wrap break-all select-text">{log.output}</pre>
  </details>
}

export function HookHistory({ workspace }: { workspace: string }) {
  const { data } = useLoad('log:' + workspace, () => local.hookLog(workspace))
  if (!data) return null
  return <details className="border-b px-4 py-1 text-xs text-muted-foreground">
    <summary className="cursor-pointer">Last {data.phase} · {data.status}</summary>
    <HookOutput log={data} />
  </details>
}
