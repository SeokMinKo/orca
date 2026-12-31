import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { FileDiff, Folder, Globe, ListTodo, Terminal, type LucideIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { browser, type BrowserState } from '@/lib/browser'
import { parsePatch } from '@/lib/diff'
import { baseName } from '@/lib/format'
import { call, on, type BotItem } from '@/lib/ipc'
import type { View } from '@/lib/sidecar'
import { useLoad } from '@/lib/use-load'
import { findWorktree, isRailTab, openBot, openInEditor, useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { STATUSES } from '../bots/ItemBoard'
import { Directory, fileView } from '../files/FilesPane'
import { DiffFileView } from '../git/DiffView'
import { useReview } from '../git/Review'
import { RAIL_TABS, RailPanel } from '../chat/ChatRail'
import { Empty, ErrorNote } from '../shell/common'

function useRevision(workspace: string): number {
  const [revision, setRevision] = useState(0)
  useEffect(() => on('fs://changed', (event) => event.root === workspace && setRevision((n) => n + 1)), [workspace])
  return revision
}

function Files({ workspace }: { workspace: string }) {
  const revision = useRevision(workspace)
  const shown = useApp((state) => state.shownFiles[workspace])
  return (
    <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto py-1">
      <Directory workspace={workspace} path="" depth={0} selected={shown ?? null} revision={revision} onOpen={(path) => openInEditor(path)} />
    </div>
  )
}

const readDiff = (workspace: string) => call<{ patch: string; truncated: boolean }>('git_diff', { workspace, scope: 'all', file: null })

function Diff({ workspace }: { workspace: string }) {
  const revision = useRevision(workspace)
  const review = useReview(workspace)
  const diff = useLoad(`dock-diff:${workspace}`, () => readDiff(workspace))
  const { reload } = diff
  useEffect(() => {
    if (revision > 0) void reload()
  }, [revision, reload])
  const patch = diff.data?.patch
  const files = useMemo(() => (patch === undefined ? null : parsePatch(patch)), [patch])
  return (
    <>
      {diff.error ? <ErrorNote retry={reload}>{diff.error}</ErrorNote> : null}
      {files?.length === 0 ? <Empty title={t('No uncommitted changes')} /> : (
        <div className="scrollbar-editor grid min-h-0 flex-1 auto-rows-max gap-2 overflow-y-auto p-2">
          {diff.data?.truncated ? <p role="status" className="text-xs text-status-warning-text">{t('This diff is too large to show in full.')}</p> : null}
          {files?.map((file) => <DiffFileView key={file.path} file={file} review={review} />)}
        </div>
      )}
    </>
  )
}

const isOpen = ({ status }: BotItem): boolean => status !== 'done' && status !== 'cancelled'
const statusOf = ({ status }: BotItem): string => STATUSES.find((s) => s.status === status)?.label ?? status

function Items() {
  const items = useLoad('dock-items', () => call<BotItem[]>('items_list', { bot: null }))
  const { reload } = items
  useEffect(() => on('bots://changed', () => void reload()), [reload])
  useEffect(() => {
    // Bots also change their items through the command line.
    const timer = setInterval(() => void reload(), 5000)
    return () => clearInterval(timer)
  }, [reload])
  const open = items.data?.filter(isOpen)
  return (
    <>
      {items.error ? <ErrorNote retry={reload}>{items.error}</ErrorNote> : null}
      {open?.length === 0 ? <Empty title={t('No open items')} /> : (
        <ul className="scrollbar-sleek grid min-h-0 flex-1 auto-rows-max gap-1.5 overflow-y-auto p-3">
          {open?.map((item) => (
            <li key={item.id}>
              <button type="button" onClick={() => openBot(item.bot, 'items')}
                className="grid w-full gap-1 rounded-md border border-border bg-card p-2.5 text-left text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring">
                <span className="flex items-start gap-2">
                  <span className="min-w-0 flex-1 font-medium break-words">{item.title}</span>
                  <Badge variant="compactMuted">{statusOf(item)}</Badge>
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
const SidecarCmdPane = lazy(() => import('./SidecarCmdPane'))

export const PANELS: readonly { tab: string; label: string; icon: LucideIcon }[] = [
  { tab: ':files', label: t('Files'), icon: Folder },
  { tab: ':diff', label: t('Diff'), icon: FileDiff },
  { tab: ':items', label: t('Bot Items'), icon: ListTodo },
  { tab: ':browser', label: t('Browser'), icon: Globe },
  { tab: ':cmd', label: 'CMD', icon: Terminal },
  ...RAIL_TABS.map(({ tab, label, icon }) => ({ tab, label, icon }))
]

/** What a question about the open panel takes along. */
export function usePanelView(tab: string | undefined): View | null {
  const workspace = useApp((state) => findWorktree(state.repos, state.settings.workspace)?.tree.path)
  const path = useApp((state) => (workspace ? state.shownFiles[workspace] : undefined))
  const [page, setPage] = useState<BrowserState | null>(null)
  const browsing = tab === ':browser'
  useEffect(() => {
    if (!browsing) return
    let active = true
    const stop = browser.onState(setPage)
    // Without an answer the next change tells it.
    void browser.status().then((now) => active && setPage((known) => known ?? now), () => undefined)
    return () => {
      active = false
      stop()
      setPage(null)
    }
  }, [browsing])
  if (browsing) {
    if (!page?.open || !page.url || page.url === 'about:blank') return null
    const { url, title } = page
    return {
      label: title || url,
      read: async () => {
        // Read now: the page closes with the dock, which the chat may replace.
        const { source_url, source_title, truncated, content } = (await browser.pageContext()).untrusted_web_content
        return { kind: 'browser', label: source_title || source_url, url: source_url || url, title: source_title || title, truncated,
          content: content?.text ?? null, pinComments: content?.annotations.map(({ comment, pin }) => `${comment} (${pin.textSnippet || pin.selector})`) ?? [] }
      }
    }
  }
  if (tab === ':items') {
    return { label: t('Bot Items'), read: async () => ({ kind: 'other', label: t('Bot Items'), title: t('Bot Items'),
      content: (await call<BotItem[]>('items_list', { bot: null })).filter(isOpen).map((item) => `#${item.id} ${item.title} · ${statusOf(item)} · ${item.bot}`).join('\n') || t('No open items') }) }
  }
  if (!workspace) return null
  if (tab === ':files') return { label: path ? baseName(path) : t('Files'), read: () => fileView(workspace, path) }
  if (tab !== ':diff') return null
  return { label: t('Diff'), read: async () => {
    const { patch, truncated } = await readDiff(workspace)
    return { kind: 'diff', label: t('Diff'), title: t('Uncommitted changes'), cwd: workspace, language: 'diff', truncated, content: patch || t('No uncommitted changes') }
  } }
}

export function QuickPanel({ tab }: { tab: string }) {
  const repos = useApp((state) => state.repos)
  const wanted = useApp((state) => state.settings.workspace)
  const workspace = findWorktree(repos, wanted)?.tree.path
  if (tab === ':browser') {
    return <Suspense fallback={null}><SidecarBrowser /></Suspense>
  }
  if (tab === ':cmd') {
    return <Suspense fallback={null}><SidecarCmdPane /></Suspense>
  }
  if (tab === ':items') {
    return <Items />
  }
  if (isRailTab(tab)) {
    return <RailPanel tab={tab} />
  }
  if (!workspace) {
    return <Empty title={t('No worktree is open')} />
  }
  return tab === ':files' ? <Files key={workspace} workspace={workspace} /> : <Diff key={workspace} workspace={workspace} />
}
