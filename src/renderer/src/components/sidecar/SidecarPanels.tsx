import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { parsePatch } from '@/lib/diff'
import { call, on, type BotItem } from '@/lib/ipc'
import { useLoad } from '@/lib/use-load'
import { findWorktree, openBot, openInEditor, useApp } from '@/store/app-store'
import { STATUSES } from '../bots/ItemBoard'
import { Directory } from '../files/FilesPane'
import { DiffFileView } from '../git/DiffView'
import { useReview } from '../git/Review'
import { Empty, ErrorNote } from '../shell/common'

function useRevision(workspace: string): number {
  const [revision, setRevision] = useState(0)
  useEffect(() => on('fs://changed', (event) => event.root === workspace && setRevision((n) => n + 1)), [workspace])
  return revision
}

function Files({ workspace }: { workspace: string }) {
  const revision = useRevision(workspace)
  return (
    <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto py-1">
      <Directory workspace={workspace} path="" depth={0} selected={null} revision={revision} onOpen={(path) => openInEditor(path)} />
    </div>
  )
}

function Diff({ workspace }: { workspace: string }) {
  const revision = useRevision(workspace)
  const review = useReview(workspace)
  const diff = useLoad(`dock-diff:${workspace}`, () =>
    call<{ patch: string; truncated: boolean }>('git_diff', { workspace, scope: 'all', file: null }))
  const { reload } = diff
  useEffect(() => {
    if (revision > 0) void reload()
  }, [revision, reload])
  const patch = diff.data?.patch
  const files = useMemo(() => (patch === undefined ? null : parsePatch(patch)), [patch])
  return (
    <>
      {diff.error ? <ErrorNote retry={reload}>{diff.error}</ErrorNote> : null}
      {files?.length === 0 ? <Empty title="No uncommitted changes" /> : (
        <div className="scrollbar-editor grid min-h-0 flex-1 auto-rows-max gap-2 overflow-y-auto p-2">
          {diff.data?.truncated ? <p role="status" className="text-xs text-status-warning-text">This diff is too large to show in full.</p> : null}
          {files?.map((file) => <DiffFileView key={file.path} file={file} review={review} />)}
        </div>
      )}
    </>
  )
}

function Items() {
  const items = useLoad('dock-items', () => call<BotItem[]>('items_list', { bot: null }))
  const { reload } = items
  useEffect(() => on('bots://changed', () => void reload()), [reload])
  useEffect(() => {
    // Bots also change their items through the command line.
    const timer = setInterval(() => void reload(), 5000)
    return () => clearInterval(timer)
  }, [reload])
  const open = items.data?.filter((item) => item.status !== 'done' && item.status !== 'cancelled')
  return (
    <>
      {items.error ? <ErrorNote retry={reload}>{items.error}</ErrorNote> : null}
      {open?.length === 0 ? <Empty title="No open items" /> : (
        <ul className="scrollbar-sleek grid min-h-0 flex-1 auto-rows-max gap-1.5 overflow-y-auto p-3">
          {open?.map((item) => (
            <li key={item.id}>
              <button type="button" onClick={() => openBot(item.bot, 'items')}
                className="grid w-full gap-1 rounded-md border border-border bg-card p-2.5 text-left text-xs shadow-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
                <span className="flex items-start gap-2">
                  <span className="min-w-0 flex-1 font-medium break-words">{item.title}</span>
                  <Badge variant="compactMuted">{STATUSES.find((s) => s.status === item.status)?.label ?? item.status}</Badge>
                </span>
                <span className="text-2xs text-muted-foreground">{item.bot}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

const SidecarBrowser = lazy(() => import('./SidecarBrowser'))

export const PANELS = [
  { tab: ':files', label: 'Files' },
  { tab: ':diff', label: 'Diff' },
  { tab: ':items', label: 'Bot Items' },
  { tab: ':browser', label: 'Browser' }
] as const

export function QuickPanel({ tab }: { tab: string }) {
  const repos = useApp((state) => state.repos)
  const wanted = useApp((state) => state.settings.workspace)
  const workspace = findWorktree(repos, wanted)?.tree.path
  if (tab === ':browser') {
    return <Suspense fallback={null}><SidecarBrowser /></Suspense>
  }
  if (tab === ':items') {
    return <Items />
  }
  if (!workspace) {
    return <Empty title="No worktree is open" />
  }
  return tab === ':files' ? <Files key={workspace} workspace={workspace} /> : <Diff key={workspace} workspace={workspace} />
}
