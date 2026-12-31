import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { on, report, type Repo } from '@/lib/ipc'
import { local, type HookLog, type HookPlan } from '@/lib/local'
import { useLoad } from '@/lib/use-load'
import { t } from '@/lib/i18n'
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
  const { busy, approve } = useTrust(repo.id, reload)
  const toTrust = data?.sha256 && !data.trusted ? data.sha256 : null
  useEffect(() => { void reload() }, [repo, reload])
  if (!data?.sha256 && !error) return null
  return <>
    <Button size="xs" variant="ghost-muted" onClick={() => setOpen(true)} title={data?.sha256 ?? error ?? ''}>
      {data?.trusted ? t('Trusted') : t('Review hooks')}
    </Button>
    {open && <FormDialog title={repo.name + t(' · Worktree configuration')} submit={toTrust ? t('Trust Repo Hooks') : t('Done')}
      busy={busy} onClose={() => setOpen(false)}
      onSubmit={() => toTrust ? approve(toTrust) : setOpen(false)}>
      {error ? <ErrorNote retry={reload}>{error}</ErrorNote> : data?.sha256 && <HookPreview plan={data} />}
    </FormDialog>}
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
  return <section className="grid min-w-0 gap-2">
    <HookPreview plan={data} />
    {!data.trusted && <TrustHooks repo={repo} sha256={data.sha256} reload={reload} />}
    {log && <details open className="text-xs">
      <summary className="cursor-pointer font-medium">{log.phase} · {log.status}</summary>
      <HookOutput log={log} />
    </details>}
  </section>
}

function HookPreview({ plan }: { plan: HookPlan }) {
  const script = [
    plan.setup && 'Setup\n' + plan.setup, plan.archive && 'Archive\n' + plan.archive,
    plan.shared.length && 'Shared · ' + plan.shared.join(', '), plan.copy.length && 'Copies · ' + plan.copy.join(', ')
  ].filter(Boolean).join('\n')
  return (
    <section className="grid min-w-0 gap-2 rounded-lg border bg-muted/50 p-3 text-xs">
      <strong>{plan.trusted ? t('Trusted configuration') : t('Review before running repository scripts')}</strong>
      <code className="break-all text-muted-foreground select-text">SHA-256 {plan.sha256}</code>
      {script && <pre className="scrollbar-sleek max-h-56 overflow-auto whitespace-pre-wrap break-all select-text">{script}</pre>}
    </section>
  )
}

function useTrust(repoId: number, reload: () => Promise<unknown>) {
  const [busy, setBusy] = useState(false)
  const approve = (sha256: string) => {
    setBusy(true)
    void local.hooks(repoId, sha256)
      .catch((e) => report(t('Approval failed'), e))
      .finally(async () => { await reload(); setBusy(false) })
  }
  return { busy, approve }
}

function TrustHooks({ repo, sha256, reload }: { repo: Repo; sha256: string; reload: () => Promise<unknown> }) {
  const { busy, approve } = useTrust(repo.id, reload)
  return <Button type="button" size="sm" className="justify-self-start" disabled={busy}
    onClick={() => approve(sha256)}>{t('Trust Repo Hooks')}</Button>
}

function HookOutput({ log }: { log: HookLog }) {
  return <pre className="scrollbar-sleek max-h-40 overflow-auto whitespace-pre-wrap break-all select-text">{log.output}</pre>
}

export function HookHistory({ workspace }: { workspace: string }) {
  const { data } = useLoad('log:' + workspace, () => local.hookLog(workspace))
  if (!data) return null
  return <details className="border-b px-4 py-1 text-xs text-muted-foreground">
    <summary className="cursor-pointer">{t`Last ${data.phase} · ${data.status}`}</summary>
    <HookOutput log={data} />
  </details>
}
