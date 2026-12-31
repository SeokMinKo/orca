import { useEffect, useMemo, useState } from 'react'
import { ArrowDown, ArrowUp, GitCommitHorizontal, GitCompare, GitMerge, History, Minus, Plus, RefreshCw, Undo2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { isPrimaryMod } from '@/lib/keyboard/shortcut-platform'
import { cn } from '@/lib/class-names'
import { parsePatch } from '@/lib/diff'
import { baseName, dirName, timeAgo } from '@/lib/format'
import { call, on, report, type Commit, type FileChange, type GitStatus } from '@/lib/ipc'
import { ImeTextarea } from '@/lib/text-input/ime/ime-text-field'
import { keptMap } from '@/lib/kept'
import { useLoad } from '@/lib/use-load'
import { findWorktree, refreshRepos, useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { ContentHeader, Empty, ErrorNote, Field, FormDialog, IconButton, PillTab } from '../shell/common'
import { useReview } from './Review'
import { DiffFileView } from './DiffView'

type Scope = 'staged' | 'unstaged'
/** What the diff is about when it is not the uncommitted changes. */
type Against = { scope: 'base'; reference: string } | { scope: 'commit'; reference: string; subject: string }
const messages = keptMap<string>('commit-messages')
/** `asked`: chosen by the command line, which may name a file without such changes. */
type Selection = { scope: Scope; path: string; asked?: boolean } | null

const COLORS: Record<string, string> = {
  M: 'text-(--git-decoration-modified)',
  A: 'text-(--git-decoration-added)',
  D: 'text-(--git-decoration-deleted)',
  R: 'text-(--git-decoration-renamed)',
  '?': 'text-(--git-decoration-untracked)'
}
const NAMES: Record<string, string> = {
  M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', T: t('type changed'), U: 'conflicted', '?': 'new'
}

export const isStaged = (file: FileChange): boolean => file.index !== '.' && file.index !== '?' && file.index !== 'U'
export const isUnstaged = (file: FileChange): boolean => file.worktree !== '.'

function FileList({
  title,
  scope,
  files,
  selected,
  onSelect,
  onMove,
  onDiscard
}: {
  title: string
  scope: Scope
  files: FileChange[]
  selected: Selection
  onSelect: (selection: Selection) => void
  onMove: (scope: Scope, paths: string[]) => void
  onDiscard?: (files: FileChange[]) => void
}) {
  if (files.length === 0) {
    return null
  }
  const verb = scope === 'staged' ? t('Unstage') : t('Stage')
  const Icon = scope === 'staged' ? Minus : Plus
  return (
    <section aria-label={title}>
      <div className="flex h-7 items-center gap-1 pr-2 pl-3">
        <h3 className="flex-1 text-xs font-semibold text-muted-foreground">
          {title} <span className="font-normal tabular-nums">{files.length}</span>
        </h3>
        {onDiscard ? (
          <IconButton label={t('Discard all')} onClick={() => onDiscard(files.filter((f) => f.worktree !== 'U'))}><Undo2 /></IconButton>
        ) : null}
        <IconButton label={t`${verb} all`} onClick={() => onMove(scope, files.map((f) => f.path))}>
          <Icon />
        </IconButton>
      </div>
      <ul>
        {files.map((file) => {
          const letter = scope === 'staged' ? file.index : file.worktree
          const active = selected?.scope === scope && selected.path === file.path
          return (
            <li key={file.path} className={cn('group flex h-7 items-center pr-2 hover:bg-accent', active && 'bg-accent')}>
              <button
                type="button"
                aria-current={active ? 'true' : undefined}
                title={file.originalPath ? `${file.originalPath} → ${file.path}` : file.path}
                onClick={() => onSelect(active ? null : { scope, path: file.path })}
                className="flex h-full min-w-0 flex-1 items-center gap-2 pl-3 text-left text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <span aria-label={NAMES[letter] ?? letter} className={cn('w-3 shrink-0 font-mono', COLORS[letter])}>
                  {letter === '?' ? 'U' : letter === 'U' ? '!' : letter}
                </span>
                <span className="shrink-0">{baseName(file.path)}</span>
                <span className="truncate text-2xs text-muted-foreground">{dirName(file.path)}</span>
              </button>
              {onDiscard && file.worktree !== 'U' ? (
                <IconButton label={t`Discard ${file.path}`} className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100" onClick={() => onDiscard([file])}>
                  <Undo2 />
                </IconButton>
              ) : null}
              <IconButton
                label={`${verb} ${file.path}`}
                className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"
                onClick={() => onMove(scope, [file.path])}
              >
                <Icon />
              </IconButton>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function Log({ workspace, revision, shown, onShow }: { workspace: string; revision: number; shown?: string; onShow: (commit: Commit) => void }) {
  const log = useLoad(`log:${workspace}`, () => call<Commit[]>('git_log', { workspace, limit: 100 }))
  const { reload } = log
  useEffect(() => {
    if (revision > 0) {
      void reload()
    }
  }, [revision, reload])
  if (log.error) {
    return <ErrorNote retry={reload}>{log.error}</ErrorNote>
  }
  return (
    <ol className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto py-1">
      {log.data?.map((commit) => (
        <li key={commit.hash} title={commit.hash}>
          <button type="button" aria-current={shown === commit.hash ? 'true' : undefined} onClick={() => onShow(commit)}
            className={cn('block w-full px-3 py-1.5 text-left text-xs outline-none hover:bg-accent focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset', shown === commit.hash && 'bg-accent')}>
            <span className="block truncate">{commit.subject}</span>
            <span className="block truncate text-2xs text-muted-foreground">
              <span className="font-mono">{commit.short}</span> · {commit.author} · {timeAgo(commit.timestamp * 1000)}
            </span>
          </button>
        </li>
      ))}
      {log.data?.length === 0 ? <li className="p-3 text-xs text-muted-foreground">{t('No commits yet')}</li> : null}
    </ol>
  )
}

/** Talks to the remote. Nothing here forces a push or rewrites a commit. */
function SyncBar({ status, busy, sync, onMerge }: {
  status: GitStatus; busy: boolean; sync: (action: string) => void; onMerge: () => void
}) {
  const { upstream, ahead, behind, merging } = status
  return (
    <div className="border-b px-2 py-1 text-xs">
      <div className="flex items-center gap-1">
        <span className="min-w-0 flex-1 truncate px-1 text-2xs text-muted-foreground" title={upstream ?? undefined}>{upstream ?? t('Not on the remote yet')}</span>
        <IconButton label={t('Fetch')} disabled={busy} onClick={() => sync('fetch')}><RefreshCw className={cn(busy && 'animate-spin')} /></IconButton>
        <IconButton label={t('Merge a branch into this one')} disabled={busy || merging} onClick={onMerge}><GitMerge /></IconButton>
        <Button size="xs" variant="ghost" disabled={busy || !upstream || merging} onClick={() => sync('pull')}><ArrowDown />Pull{behind ? ` ${behind}` : ''}</Button>
        <Button size="xs" variant="ghost" disabled={busy || !!upstream && ahead === 0} onClick={() => sync('push')}><ArrowUp />{upstream ? t('Push') : t('Publish')}{ahead ? ` ${ahead}` : ''}</Button>
      </div>
      {merging ? (
        <p role="status" className="flex items-center gap-2 px-1 py-1 text-status-warning-text">
          <span className="flex-1">{t('A merge is not finished. Resolve the files marked with !, stage them and commit.')}</span>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => sync('abort')}>{t('Cancel the merge')}</Button>
        </p>
      ) : null}
    </div>
  )
}

function MergeDialog({ workspace, current, base, onClose, onMerge }: {
  workspace: string; current: string | null; base: string; onClose: () => void; onMerge: (branch: string) => void
}) {
  const [branch, setBranch] = useState(base === current ? '' : base)
  const branches = useLoad(`branches:${workspace}`, () => call<string[]>('git_branches', { workspace }))
  return (
    <FormDialog title={t`Merge into ${current ?? t('this branch')}`} submit={t('Merge')} disabled={!branch.trim()} onClose={onClose} onSubmit={() => onMerge(branch.trim())}
      description={t('Brings the commits of another branch here. The other branch stays as it is.')}>
      <Field label={t('Branch')}>
        <Input autoFocus value={branch} list="merge-branches" spellCheck={false} onChange={(event) => setBranch(event.target.value)} />
        <datalist id="merge-branches">{branches.data?.filter((name) => name !== current).map((name) => <option key={name} value={name} />)}</datalist>
      </Field>
    </FormDialog>
  )
}

export function GitPane({ workspace }: { workspace: string }) {
  const [view, setView] = useState<'changes' | 'log'>('changes')
  const [selected, setSelected] = useState<Selection>(null)
  const [message, write] = useState(() => messages.get(workspace) ?? '')
  const setMessage = (text: string): void => {
    messages.set(workspace, text || undefined)
    write(text)
  }
  const [against, setAgainst] = useState<Against | null>(null)
  const [merging, setMerging] = useState(false)
  const [discarding, setDiscarding] = useState<FileChange[] | null>(null)
  const base = useApp((state) => {
    const found = findWorktree(state.repos, workspace)
    return found?.tree.baseRef ?? found?.repo.worktrees.find((tree) => tree.isMain)?.branch ?? 'main'
  })
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const review = useReview(workspace)
  const status = useLoad(`status:${workspace}`, () => call<GitStatus>('git_status', { workspace }))
  const requested = useApp((state) => state.openDiff)
  useEffect(() => {
    if (requested?.workspace === workspace) {
      useApp.setState({ openDiff: null })
      setView('changes')
      setAgainst(null)
      setSelected({ scope: requested.staged ? 'staged' : 'unstaged', path: requested.path, asked: true })
      setRevision((n) => n + 1)
    }
  }, [requested, workspace])
  const files = status.data?.files ?? []
  const staged = files.filter(isStaged)
  const unstaged = files.filter(isUnstaged)
  const picked = selected && (selected.scope === 'staged' ? staged : unstaged).some((f) => f.path === selected.path)
  const shown = picked && !against ? selected : null
  const diff = useLoad(`diff:${workspace}:${against ? `${against.scope}:${against.reference}` : `${shown?.scope ?? 'all'}:${shown?.path ?? ''}`}`, () =>
    call<{ patch: string; truncated: boolean }>('git_diff', {
      workspace,
      scope: against?.scope ?? shown?.scope ?? 'all',
      file: shown?.path ?? null,
      ...(against && { reference: against.reference })
    })
  )
  const patch = diff.data?.patch
  const parsed = useMemo(() => (patch === undefined ? null : parsePatch(patch)), [patch])

  const { reload: reloadStatus } = status
  const { reload: reloadDiff } = diff
  useEffect(() => {
    if (revision > 0) {
      void reloadStatus()
      void reloadDiff()
    }
  }, [revision, reloadStatus, reloadDiff])
  useEffect(
    () => on('fs://changed', (event) => event.root === workspace && setRevision((n) => n + 1)),
    [workspace]
  )

  const act = async (what: string, work: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true)
    try {
      await work()
      return true
    } catch (error) {
      report(what, error)
      return false
    } finally {
      setBusy(false)
      setRevision((n) => n + 1)
      void refreshRepos()
    }
  }
  const move = (scope: Scope, paths: string[]): void => {
    void act(t('Could not change what is staged'), () =>
      scope === 'staged' ? call('git_unstage', { workspace, files: paths }) : call('git_stage', { workspace, files: paths })
    )
  }
  const select = (next: Selection): void => {
    setAgainst(null)
    setSelected(next)
  }
  const sync = async (action: string, branch?: string): Promise<void> => {
    const done = { fetch: t('Fetched'), pull: t('Pulled'), push: t('Pushed'), merge: t('Merged'), abort: t('Merge cancelled') }[action]
    if (await act(t`Could not ${action === 'abort' ? t('cancel the merge') : action}`, () => call('git_sync', { workspace, action, ...(branch && { branch }) })) && done) {
      toast.success(done)
    }
  }
  const commit = async (): Promise<void> => {
    if (await act(t('Could not commit'), () => call('git_commit', { workspace, message }))) {
      setMessage('')
      toast.success(t('Committed'))
    }
  }

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex w-72 shrink-0 flex-col border-r border-border bg-sidebar">
        <ContentHeader>
          <div role="tablist" aria-label="Git" className="flex">
            <PillTab active={view === 'changes'} onClick={() => {
              setView('changes')
              if (against?.scope === 'commit') setAgainst(null)
            }}>
              <GitCommitHorizontal />
              {t('Changes')}
            </PillTab>
            <PillTab active={view === 'log'} onClick={() => setView('log')}>
              <History />
              {t('Log')}
            </PillTab>
          </div>
        </ContentHeader>
        {status.data ? <SyncBar status={status.data} busy={busy} sync={(action) => void sync(action)} onMerge={() => setMerging(true)} /> : null}
        {view === 'log' ? (
          <Log workspace={workspace} revision={revision} shown={against?.scope === 'commit' ? against.reference : undefined}
            onShow={({ hash, subject }) => setAgainst({ scope: 'commit', reference: hash, subject })} />
        ) : (
          <>
            {status.error ? <ErrorNote retry={reloadStatus}>{status.error}</ErrorNote> : null}
            <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto py-1">
              <FileList title={t('Staged')} scope="staged" files={staged} selected={shown} onSelect={select} onMove={move} />
              <FileList title={t('Not staged')} scope="unstaged" files={unstaged} selected={shown} onSelect={select} onMove={move}
                onDiscard={(files) => files.length > 0 && setDiscarding(files)} />
              {status.data && files.length === 0 ? (
                <p className="p-3 text-xs text-muted-foreground">{t('No uncommitted changes')}</p>
              ) : null}
            </div>
            <form
              className="grid gap-2 border-t border-border p-2"
              onSubmit={(event) => {
                event.preventDefault()
                void commit()
              }}
            >
              <ImeTextarea
                value={message}
                onChange={(event) => setMessage(event.target.value)}
                aria-label={t('Commit message')}
                placeholder={t('Commit message')}
                rows={2}
                className="scrollbar-sleek field-sizing-content max-h-40 min-h-14 resize-none rounded-md border border-input bg-background px-2 py-1.5 text-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && isPrimaryMod(event) && message.trim() && staged.length > 0 && !busy) {
                    event.preventDefault()
                    void commit()
                  }
                }}
              />
              <Button type="submit" size="sm" variant="composer-primary" disabled={busy || !message.trim() || staged.length === 0}>
                {staged.length > 0 ? t`Commit ${staged.length} staged` : t('Commit')}
              </Button>
            </form>
          </>
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <ContentHeader className="px-3 text-xs text-muted-foreground">
          <span className="truncate">
            {against ? (against.scope === 'commit' ? `${against.reference.slice(0, 8)} · ${against.subject}` : t('Everything on this branch since'))
              : shown
              ? `${shown.path} (${shown.scope === 'staged' ? 'staged' : t('not staged')})`
              : t('All uncommitted changes')}
          </span>
          {against?.scope === 'base' ? <BaseField key={against.reference} workspace={workspace} value={against.reference} onChange={(reference) => setAgainst({ scope: 'base', reference })} /> : null}
          {shown || against ? (
            <Button size="xs" variant="ghost-muted" onClick={() => select(null)}>
              {against ? t('Show uncommitted changes') : t('Show all')}
            </Button>
          ) : null}
          <div className="flex-1" />
          {against?.scope === 'base' ? null : (
            <Button size="xs" variant="ghost" title={t('Every change of this branch, committed or not')} onClick={() => setAgainst({ scope: 'base', reference: base })}>
              <GitCompare /> {' '}{t`Compare with ${base}`}
            </Button>
          )}
        </ContentHeader>
        {selected?.asked && !picked && !against && status.data ? (
          <p role="status" className="px-3 pt-2 text-xs text-status-warning-text">
            {t`${selected.path} has no ${selected.scope} changes.`}
          </p>
        ) : null}
        {review.panel}
        {diff.error ? <ErrorNote retry={reloadDiff}>{diff.error}</ErrorNote> : null}
        {parsed && parsed.length === 0 ? (
          <Empty icon={<GitCommitHorizontal />} title={t('No changes to show')}>
            {against ? t('There is no difference.') : t('Edits in this worktree appear here as they are saved.')}
          </Empty>
        ) : (
          <div className="scrollbar-editor grid min-h-0 flex-1 auto-rows-max gap-3 overflow-y-auto p-3">
            {diff.data?.truncated ? (
              <p role="status" className="text-xs text-status-warning-text">
                {t('This diff is too large to show in full. Select a file to see its own diff.')}
              </p>
            ) : null}
            {parsed?.map((file) => (
              <DiffFileView key={file.path} file={file} review={review} />
            ))}
          </div>
        )}
      </div>
      {merging ? (
        <MergeDialog workspace={workspace} current={status.data?.branch ?? null} base={base} onClose={() => setMerging(false)}
          onMerge={(branch) => {
            setMerging(false)
            void sync('merge', branch)
          }} />
      ) : null}
      {discarding ? (
        <FormDialog title={discarding.length === 1 ? t`Discard changes in ${baseName(discarding[0].path)}?` : t`Discard changes in ${discarding.length} files?`}
          description={t('Edits that are not staged are lost for good. New files move to the recycle bin.')}
          submit={t('Discard')} destructive onClose={() => setDiscarding(null)}
          onSubmit={() => {
            const files = discarding.map((file) => file.path)
            setDiscarding(null)
            void act(t('Could not discard the changes'), () => call('git_restore', { workspace, files }))
          }}>
          <ul className="scrollbar-sleek max-h-40 overflow-y-auto font-mono text-2xs text-muted-foreground">
            {discarding.map((file) => <li key={file.path} className="truncate">{file.path}</li>)}
          </ul>
        </FormDialog>
      ) : null}
    </div>
  )
}

function BaseField({ workspace, value, onChange }: { workspace: string; value: string; onChange: (reference: string) => void }) {
  const [text, setText] = useState(value)
  const branches = useLoad(`branches:${workspace}`, () => call<string[]>('git_branches', { workspace }))
  const apply = (): void => { if (text.trim() && text.trim() !== value) onChange(text.trim()) }
  return (
    <>
      <Input density="compact" aria-label={t('Branch or commit to compare with')} value={text} list="base-branches" spellCheck={false} className="max-w-56"
        onChange={(event) => setText(event.target.value)} onBlur={apply}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
          event.preventDefault()
          apply()
        }} />
      <datalist id="base-branches">{branches.data?.map((name) => <option key={name} value={name} />)}</datalist>
    </>
  )
}
