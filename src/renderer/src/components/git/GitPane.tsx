import { useEffect, useMemo, useState } from 'react'
import { GitCommitHorizontal, History, Minus, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { isPrimaryMod } from '@/lib/keyboard/shortcut-platform'
import { cn } from '@/lib/class-names'
import { parsePatch } from '@/lib/diff'
import { baseName, dirName, timeAgo } from '@/lib/format'
import { call, on, report, type Commit, type FileChange, type GitStatus } from '@/lib/ipc'
import { ImeTextarea } from '@/lib/text-input/ime/ime-text-field'
import { useLoad } from '@/lib/use-load'
import { refreshRepos, useApp } from '@/store/app-store'
import { ContentHeader, Empty, ErrorNote, IconButton, PillTab } from '../shell/common'
import { useReview } from './Review'
import { DiffFileView } from './DiffView'

type Scope = 'staged' | 'unstaged'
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
  M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', T: 'type changed', U: 'conflicted', '?': 'new'
}

export const isStaged = (file: FileChange): boolean => file.index !== '.' && file.index !== '?' && file.index !== 'U'
export const isUnstaged = (file: FileChange): boolean => file.worktree !== '.'

function FileList({
  title,
  scope,
  files,
  selected,
  onSelect,
  onMove
}: {
  title: string
  scope: Scope
  files: FileChange[]
  selected: Selection
  onSelect: (selection: Selection) => void
  onMove: (scope: Scope, paths: string[]) => void
}) {
  if (files.length === 0) {
    return null
  }
  const verb = scope === 'staged' ? 'Unstage' : 'Stage'
  const Icon = scope === 'staged' ? Minus : Plus
  return (
    <section aria-label={title}>
      <div className="flex h-7 items-center gap-1 pr-2 pl-3">
        <h3 className="flex-1 text-xs font-semibold text-muted-foreground">
          {title} <span className="font-normal tabular-nums">{files.length}</span>
        </h3>
        <IconButton label={`${verb} all`} onClick={() => onMove(scope, files.map((f) => f.path))}>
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

function Log({ workspace, revision }: { workspace: string; revision: number }) {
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
        <li key={commit.hash} className="px-3 py-1.5 text-xs select-text" title={commit.hash}>
          <p className="truncate">{commit.subject}</p>
          <p className="truncate text-2xs text-muted-foreground">
            <span className="font-mono">{commit.short}</span> · {commit.author} · {timeAgo(commit.timestamp * 1000)}
          </p>
        </li>
      ))}
      {log.data?.length === 0 ? <li className="p-3 text-xs text-muted-foreground">No commits yet</li> : null}
    </ol>
  )
}

export function GitPane({ workspace }: { workspace: string }) {
  const [view, setView] = useState<'changes' | 'log'>('changes')
  const [selected, setSelected] = useState<Selection>(null)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const review = useReview(workspace)
  const status = useLoad(`status:${workspace}`, () => call<GitStatus>('git_status', { workspace }))
  const requested = useApp((state) => state.openDiff)
  useEffect(() => {
    if (requested?.workspace === workspace) {
      useApp.setState({ openDiff: null })
      setView('changes')
      setSelected({ scope: requested.staged ? 'staged' : 'unstaged', path: requested.path, asked: true })
      setRevision((n) => n + 1)
    }
  }, [requested, workspace])
  const files = status.data?.files ?? []
  const staged = files.filter(isStaged)
  const unstaged = files.filter(isUnstaged)
  const picked = selected && (selected.scope === 'staged' ? staged : unstaged).some((f) => f.path === selected.path)
  const shown = picked ? selected : null
  const diff = useLoad(`diff:${workspace}:${shown?.scope ?? 'all'}:${shown?.path ?? ''}`, () =>
    call<{ patch: string; truncated: boolean }>('git_diff', {
      workspace,
      scope: shown?.scope ?? 'all',
      file: shown?.path ?? null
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
    void act('Could not change what is staged', () =>
      scope === 'staged' ? call('git_unstage', { workspace, files: paths }) : call('git_stage', { workspace, files: paths })
    )
  }
  const commit = async (): Promise<void> => {
    if (await act('Could not commit', () => call('git_commit', { workspace, message }))) {
      setMessage('')
      toast.success('Committed')
    }
  }

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex w-72 shrink-0 flex-col border-r border-border bg-sidebar">
        <ContentHeader>
          <div role="tablist" aria-label="Git" className="flex">
            <PillTab active={view === 'changes'} onClick={() => setView('changes')}>
              <GitCommitHorizontal />
              Changes
            </PillTab>
            <PillTab active={view === 'log'} onClick={() => setView('log')}>
              <History />
              Log
            </PillTab>
          </div>
        </ContentHeader>
        {view === 'log' ? (
          <Log workspace={workspace} revision={revision} />
        ) : (
          <>
            {status.error ? <ErrorNote retry={reloadStatus}>{status.error}</ErrorNote> : null}
            <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto py-1">
              <FileList title="Staged" scope="staged" files={staged} selected={shown} onSelect={setSelected} onMove={move} />
              <FileList title="Not staged" scope="unstaged" files={unstaged} selected={shown} onSelect={setSelected} onMove={move} />
              {status.data && files.length === 0 ? (
                <p className="p-3 text-xs text-muted-foreground">No uncommitted changes</p>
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
                aria-label="Commit message"
                placeholder="Commit message"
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
                Commit {staged.length > 0 ? `${staged.length} staged` : ''}
              </Button>
            </form>
          </>
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <ContentHeader className="px-3 text-xs text-muted-foreground">
          <span className="truncate">
            {shown
              ? `${shown.path} (${shown.scope === 'staged' ? 'staged' : 'not staged'})`
              : 'All uncommitted changes'}
          </span>
          {shown ? (
            <Button size="xs" variant="ghost-muted" onClick={() => setSelected(null)}>
              Show all
            </Button>
          ) : null}
        </ContentHeader>
        {selected?.asked && !picked && status.data ? (
          <p role="status" className="px-3 pt-2 text-xs text-status-warning-text">
            {selected.path} has no {selected.scope} changes.
          </p>
        ) : null}
        {review.panel}
        {diff.error ? <ErrorNote retry={reloadDiff}>{diff.error}</ErrorNote> : null}
        {parsed && parsed.length === 0 ? (
          <Empty icon={<GitCommitHorizontal />} title="No changes to show">
            Edits in this worktree appear here as they are saved.
          </Empty>
        ) : (
          <div className="scrollbar-editor grid min-h-0 flex-1 auto-rows-max gap-3 overflow-y-auto p-3">
            {diff.data?.truncated ? (
              <p role="status" className="text-xs text-status-warning-text">
                This diff is too large to show in full. Select a file to see its own diff.
              </p>
            ) : null}
            {parsed?.map((file) => (
              <DiffFileView key={file.path} file={file} review={review} />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
