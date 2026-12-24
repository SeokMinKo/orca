import { HooksBadge } from './HookReview'
import { useState } from 'react'
import { ChevronDown, ChevronRight, Ellipsis, FolderPlus, GitBranch, Lock, Plus, TriangleAlert } from 'lucide-react'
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
import { fileManager } from '@/lib/keyboard/shortcut-platform'
import { cn } from '@/lib/class-names'
import { baseName } from '@/lib/format'
import { call, report, type Repo, type Worktree } from '@/lib/ipc'
import { goTo, refreshRepos, useApp } from '@/store/app-store'
import { Empty, IconButton, SideHeading } from '../shell/common'

const openDialog = (dialog: ReturnType<typeof useApp.getState>['dialog']): void => useApp.setState({ dialog })

function CountBadge({ tree }: { tree: Worktree }) {
  const parts = [
    tree.ahead > 0 ? { text: `↑${tree.ahead}`, title: `${tree.ahead} commits ahead` } : null,
    tree.behind > 0 ? { text: `↓${tree.behind}`, title: `${tree.behind} commits behind` } : null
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
          title={`${tree.changes} changed files`}
          className="rounded bg-worktree-sidebar-foreground/8 px-1 text-2xs font-medium text-(--git-decoration-modified) tabular-nums"
        >
          {tree.changes}
        </span>
      ) : null}
    </>
  )
}

function WorktreeCard({ repo, tree }: { repo: Repo; tree: Worktree }) {
  const active = useApp((state) => state.settings.workspace === tree.path)
  const name = tree.branch ?? `detached at ${tree.head.slice(0, 8)}`
  const problem = tree.prunable ? 'Folder is missing' : tree.error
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
          <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{name}</span>
          {tree.locked ? <Lock aria-label="Locked" className="size-3 text-muted-foreground" /> : null}
          <CountBadge tree={tree} />
        </span>
        <span className="mt-0.5 flex items-center gap-1 pl-5 text-2xs text-muted-foreground">
          {problem ? <TriangleAlert className="size-3 shrink-0 text-status-warning" /> : null}
          <span className="truncate" title={problem ?? tree.path}>
            {problem ?? (tree.isMain ? 'Main checkout' : baseName(tree.path))}
          </span>
        </span>
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost-muted"
            size="icon-xs"
            aria-label={`Actions for ${name}`}
            className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 aria-expanded:opacity-100"
          >
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem
            disabled={tree.prunable}
            onSelect={() =>
              call('reveal', { workspace: tree.path, path: '' }).catch((e) => report(`Could not open ${fileManager()}`, e))
            }
          >
            Reveal in {fileManager()}
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() =>
              navigator.clipboard.writeText(tree.path).then(
                () => toast.success('Path copied'),
                (e) => report('Could not copy the path', e)
              )
            }
          >
            Copy path
          </DropdownMenuItem>
          {tree.isMain ? null : (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabled={tree.prunable}
                onSelect={() => openDialog({ kind: 'remove-worktree', repo, tree })}
              >
                Remove worktree…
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
      toast.success('Records of missing worktrees removed')
    } catch (error) {
      report('Could not clean up worktrees', error)
    }
  }
  return (
    <section aria-label={repo.name} className="pb-2">
      <div className="flex h-8 items-center gap-0.5 pr-2 pl-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-center gap-1 rounded text-left text-xs font-semibold text-muted-foreground/80 outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-worktree-sidebar-ring"
        >
          {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          <span className="truncate" title={repo.path}>
            {repo.name}
          </span>
        </button>
        {!repo.error && <HooksBadge repo={repo} />}
        <IconButton label="New worktree" disabled={!!repo.error} onClick={() => openDialog({ kind: 'add-worktree', repo })}>
          <Plus />
        </IconButton>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost-muted" size="icon-xs" aria-label={`Actions for ${repo.name}`}>
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem disabled={!repo.worktrees.some((tree) => tree.prunable)} onSelect={() => void prune()}>
              Clean up missing worktrees
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openDialog({ kind: 'remove-repo', repo })}>
              Remove from OrcaLite…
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
          <IconButton label="Add repository" onClick={() => openDialog({ kind: 'add-repo' })}>
            <FolderPlus />
          </IconButton>
        }
      >
        Repositories
      </SideHeading>
      <div className="worktree-sidebar-scrollbar min-h-0 flex-1 overflow-y-auto">
        {repos === null ? (
          <div className="flex justify-center p-6 text-muted-foreground">
            <LoadingSpinner className="size-4" />
          </div>
        ) : repos.length === 0 ? (
          <Empty title="No repositories">
            <Button size="sm" variant="outline" onClick={() => openDialog({ kind: 'add-repo' })}>
              Add repository
            </Button>
          </Empty>
        ) : (
          repos.map((repo) => <RepoSection key={repo.id} repo={repo} />)
        )}
      </div>
    </>
  )
}
