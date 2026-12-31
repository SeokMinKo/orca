import { HooksBadge } from './HookReview'
import { useState } from 'react'
import { ChevronDown, ChevronRight, CircleAlert, CircleCheck, CircleX, Ellipsis, FolderPlus, GitBranch, Lock, Plus, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { signalOf, useChatStates, type Signal } from '@/lib/chat-states'
import { fileManager } from '@/lib/keyboard/shortcut-platform'
import { cn } from '@/lib/class-names'
import { baseName } from '@/lib/format'
import { call, report, type Repo, type Worktree } from '@/lib/ipc'
import { goTo, refreshRepos, useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { Empty, IconButton, SideHeading } from '../shell/common'

const openDialog = (dialog: ReturnType<typeof useApp.getState>['dialog']): void => useApp.setState({ dialog })

function CountBadge({ tree }: { tree: Worktree }) {
  const parts = [
    tree.ahead > 0 ? { text: `↑${tree.ahead}`, title: t`${tree.ahead} commits ahead` } : null,
    tree.behind > 0 ? { text: `↓${tree.behind}`, title: t`${tree.behind} commits behind` } : null
  ].filter((part) => part !== null)
  return (
    <>
      {parts.map((part) => (
        <span key={part.text} title={part.title} className="text-2xs text-muted-foreground tabular-nums">
          {part.text}
        </span>
      ))}
      {tree.changes > 0 ? (
        <span
          title={t`${tree.changes} changed files`}
          className="rounded bg-worktree-sidebar-foreground/8 px-1 text-2xs font-medium text-(--git-decoration-modified) tabular-nums"
        >
          {tree.changes}
        </span>
      ) : null}
    </>
  )
}

const SIGNALS: Record<Exclude<Signal, 'running'>, { label: string; icon: typeof CircleAlert; color: string }> = {
  approval: { label: t('A plan waits for your approval'), icon: CircleAlert, color: 'text-status-warning' },
  failed: { label: t('The last reply failed'), icon: CircleX, color: 'text-destructive' },
  done: { label: t('New reply'), icon: CircleCheck, color: 'text-(--diff-added)' }
}

/** What the agents of a worktree are up to, in place of its branch icon. */
function AgentSignal({ path }: { path: string }) {
  const signal = useChatStates((state) => signalOf(state.chats, path))
  if (signal === null) return <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
  if (signal === 'running') return <span role="img" aria-label={t('Agent is working')} title={t('Agent is working')} className="shrink-0"><LoadingSpinner className="size-3.5" /></span>
  const { label, icon: Icon, color } = SIGNALS[signal]
  return <span role="img" aria-label={label} title={label} className="shrink-0"><Icon className={cn('size-3.5', color)} /></span>
}

function WorktreeCard({ repo, tree }: { repo: Repo; tree: Worktree }) {
  const active = useApp((state) => state.settings.workspace === tree.path)
  const name = tree.branch ?? `detached at ${tree.head.slice(0, 8)}`
  const problem = tree.prunable ? t('Folder is missing') : tree.error
  return (
    <div
      data-worktree-card-surface="true"
      data-worktree-card-active={active ? 'primary' : undefined}
      className={cn(
        'group relative mx-1 flex items-center rounded-lg border border-transparent pr-1',
        !active && 'worktree-sidebar-card-hover'
      )}
    >
      <button
        type="button"
        disabled={tree.prunable}
        aria-current={active ? 'true' : undefined}
        onClick={() => goTo({ workspace: tree.path })}
        className="min-w-0 flex-1 rounded-lg py-1.5 pl-2 text-left outline-none focus-visible:ring-1 focus-visible:ring-worktree-sidebar-ring disabled:opacity-60"
      >
        <span className="flex items-center gap-1.5 text-[13px]">
          <AgentSignal path={tree.path} />
          <span className="min-w-0 flex-1 truncate">{name}</span>
          {tree.locked ? <Lock aria-label={t('Locked')} className="size-3 text-muted-foreground" /> : null}
          <CountBadge tree={tree} />
        </span>
        <span className="mt-0.5 flex items-center gap-1 pl-5 text-2xs text-muted-foreground">
          {problem ? <TriangleAlert className="size-3 shrink-0 text-status-warning" /> : null}
          <span className="truncate" title={problem ?? tree.path}>
            {problem ?? (tree.isMain ? t('Main checkout') : baseName(tree.path))}
          </span>
        </span>
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost-muted"
            size="icon-xs"
            aria-label={t`Actions for ${name}`}
            className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 aria-expanded:opacity-100"
          >
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem
            disabled={tree.prunable}
            onSelect={() =>
              call('reveal', { workspace: tree.path, path: '' }).catch((e) => report(t`Could not open ${fileManager()}`, e))
            }
          >
            {t`Reveal in ${fileManager()}`}
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() =>
              navigator.clipboard.writeText(tree.path).then(
                () => toast.success(t('Path copied')),
                (e) => report(t('Could not copy the path'), e)
              )
            }
          >
            {t('Copy path')}
          </DropdownMenuItem>
          {tree.isMain ? null : (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabled={tree.prunable}
                onSelect={() => openDialog({ kind: 'remove-worktree', repo, tree })}
              >
                {t('Remove worktree…')}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

function RepoSection({ repo }: { repo: Repo }) {
  const [open, setOpen] = useState(true)
  const prune = async (): Promise<void> => {
    try {
      await call('worktree_prune', { repoId: repo.id })
      await refreshRepos()
      toast.success(t('Records of missing worktrees removed'))
    } catch (error) {
      report(t('Could not clean up worktrees'), error)
    }
  }
  return (
    <section aria-label={repo.name} className="pb-2">
      <div className="flex h-8 items-center gap-0.5 pr-2 pl-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-center gap-1 rounded text-left text-xs font-semibold text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-worktree-sidebar-ring"
        >
          {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          <span className="truncate" title={repo.path}>
            {repo.name}
          </span>
        </button>
        {!repo.error && <HooksBadge repo={repo} />}
        <IconButton label={t('New worktree')} disabled={!!repo.error} onClick={() => openDialog({ kind: 'add-worktree', repo })}>
          <Plus />
        </IconButton>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost-muted" size="icon-xs" aria-label={t`Actions for ${repo.name}`}>
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem disabled={!repo.worktrees.some((tree) => tree.prunable)} onSelect={() => void prune()}>
              {t('Clean up missing worktrees')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openDialog({ kind: 'remove-repo', repo })}>
              {t('Remove from OrcaLite…')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {open ? (
        <div className="grid gap-0.5">
          {repo.error ? <p className="px-4 py-1 text-2xs break-words text-destructive">{repo.error}</p> : null}
          {repo.worktrees.map((tree) => (
            <WorktreeCard key={tree.path} repo={repo} tree={tree} />
          ))}
        </div>
      ) : null}
    </section>
  )
}

export function WorkspaceSidebar() {
  const repos = useApp((state) => state.repos)
  return (
    <>
      <SideHeading
        actions={
          <IconButton label={t('Add repository')} onClick={() => openDialog({ kind: 'add-repo' })}>
            <FolderPlus />
          </IconButton>
        }
      >
        {t('Repositories')}
      </SideHeading>
      <div className="worktree-sidebar-scrollbar min-h-0 flex-1 overflow-y-auto">
        {repos === null ? (
          <div className="flex justify-center p-6 text-muted-foreground">
            <LoadingSpinner className="size-4" />
          </div>
        ) : repos.length === 0 ? (
          <Empty title={t('No repositories')}>
            <Button size="sm" variant="outline" onClick={() => openDialog({ kind: 'add-repo' })}>
              {t('Add repository')}
            </Button>
          </Empty>
        ) : (
          repos.map((repo) => <RepoSection key={repo.id} repo={repo} />)
        )}
      </div>
    </>
  )
}
