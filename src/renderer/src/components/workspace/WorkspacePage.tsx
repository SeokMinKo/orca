import { HookHistory } from '../sidebar/HookReview'
import { lazy, Suspense, useEffect, useState } from 'react'
import { FolderGit2, GitBranch, Link, Network } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { formatShortcut } from '@/lib/keyboard/shortcut-platform'
import { call, report } from '@/lib/ipc'
import { findWorktree, goTo, updateSettings, useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { ChatPane } from '../chat/ChatPane'
import { ContentHeader, Empty, IconButton, PillTab } from '../shell/common'
import { Frame } from '../shell/Frame'
import { SidecarToggle } from '../shell/SidecarToggle'
import { WorkspaceSidebar } from '../sidebar/WorkspaceSidebar'
import { TAB_LABELS } from './tab-labels'

const FilesPane = lazy(() => import('../files/FilesPane').then(({ FilesPane }) => ({ default: FilesPane })))
const GitPane = lazy(() => import('../git/GitPane').then(({ GitPane }) => ({ default: GitPane })))
const LinkDialog = lazy(() => import('./WorkspaceLinks').then(({ LinkDialog }) => ({ default: LinkDialog })))
const ReferenceStrip = lazy(() => import('./WorkspaceLinks').then(({ ReferenceStrip }) => ({ default: ReferenceStrip })))
const TerminalPane = lazy(() => import('../terminal/TerminalPane').then(({ TerminalPane }) => ({ default: TerminalPane })))

function Workspace({ path, repo, branch, changes }: { path: string; repo: string; branch: string; changes: number }) {
  const tab = useApp((state) => state.settings.tab)
  // Kept once opened, so a running program keeps its screen while another tab shows.
  const [terminalUsed, setTerminalUsed] = useState(false)
  const [linking, setLinking] = useState<'reference' | 'ports' | null>(null)
  const [linked, setLinked] = useState(0)
  const restored = useApp((state) => state.reconnected.some((term) => term.cwd === path))
  if (tab === 'terminal' && !terminalUsed) {
    setTerminalUsed(true)
  }
  useEffect(() => {
    call('watch_start', { workspace: path }).catch((e) => report(t('Could not watch this worktree'), e))
  }, [path])
  return (
    <>
      <ContentHeader>
        <div role="tablist" aria-label={t('Worktree')} className="flex min-w-0 flex-wrap items-center gap-1">
          {TAB_LABELS.map(({ tab: id, label, icon: Icon }, index) => (
            <PillTab key={id} active={tab === id} title={formatShortcut(`CmdOrCtrl+${index + 1}`)} onClick={() => goTo({ tab: id })}>
              <Icon />
              {label}
              {id === 'changes' && changes > 0 ? (
                <span className="text-2xs text-muted-foreground tabular-nums">{changes}</span>
              ) : null}
            </PillTab>
          ))}
        </div>
        <div className="min-w-0 flex-1 self-stretch" data-tauri-drag-region />
        <IconButton label={t('Link an issue or pull request')} side="bottom" onClick={() => setLinking('reference')}><Link /></IconButton>
        <IconButton label={t('Ports of this worktree')} side="bottom" onClick={() => setLinking('ports')}><Network /></IconButton>
        {/* One piece, so a narrow header does not put the button on a line of its own. */}
        <div className="ml-auto flex max-w-full min-w-0 items-center">
          <span className="flex max-w-full min-w-0 items-center gap-1.5 px-2 text-xs text-muted-foreground" title={path}>
            <span className="truncate">{repo}</span>
            <GitBranch className="size-3.5 shrink-0" />
            <span className="truncate text-foreground">{branch}</span>
          </span>
          <SidecarToggle />
        </div>
      </ContentHeader>
      <HookHistory workspace={path} />
      <Suspense fallback={null}>
        <ReferenceStrip workspace={path} revision={linked} />
        {linking ? (
          <LinkDialog kind={linking} workspace={path} onClose={() => setLinking(null)} onAdded={() => {
            setLinking(null)
            setLinked((n) => n + 1)
          }} />
        ) : null}
      </Suspense>
      {tab === 'chat' ? <ChatPane kind="worktree" scope={path} placeholder={t`Ask about ${repo} (${branch})`} /> : null}
      <Suspense fallback={tab === 'terminal' ? <p role="status" className="p-3 text-sm text-muted-foreground">{t('Loading terminal…')}</p> : null}>
        {terminalUsed || restored ? <TerminalPane workspace={path} visible={tab === 'terminal'} /> : null}
      </Suspense>
      <Suspense fallback={<p role="status" className="p-3 text-sm text-muted-foreground">{t('Loading worktree view…')}</p>}>
        {tab === 'files' ? <FilesPane workspace={path} /> : null}
        {tab === 'changes' ? <GitPane workspace={path} /> : null}
      </Suspense>
    </>
  )
}

export function WorkspacePage() {
  const repos = useApp((state) => state.repos)
  const wanted = useApp((state) => state.settings.workspace)
  const found = findWorktree(repos, wanted)
  const first = repos?.flatMap((repo) => repo.worktrees).find((tree) => !tree.prunable)?.path

  // The open worktree was removed, here or elsewhere: show another one.
  useEffect(() => {
    if (repos && !found && (first ?? null) !== wanted) {
      updateSettings({ workspace: first ?? null })
    }
  }, [repos, found, first, wanted])

  return (
    <Frame sidebar={<WorkspaceSidebar />}>
      {found ? (
        <Workspace
          key={found.tree.path}
          path={found.tree.path}
          repo={found.repo.name}
          branch={found.tree.branch ?? found.tree.head.slice(0, 8)}
          changes={found.tree.changes}
        />
      ) : repos ? (
        <>
          <ContentHeader>{null}</ContentHeader>
          <Empty icon={<FolderGit2 />} title={t('Open a Git repository')}>
            <div className="grid justify-items-center gap-3">
              {t('Work on several branches at once: each worktree has its own chat, terminals, files and changes.')}
              <Button size="sm" onClick={() => useApp.setState({ dialog: { kind: 'add-repo' } })}>
                {t('Add repository')}
              </Button>
            </div>
          </Empty>
        </>
      ) : null}
    </Frame>
  )
}
