import { Blocks, Bot, FolderGit2, Settings2, type LucideIcon } from 'lucide-react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/class-names'
import { goTo, useApp, type Page } from '@/store/app-store'
import { t } from '@/lib/i18n'

export const PAGE_LABELS: Record<Page, { label: string; icon: LucideIcon; heading?: string }> = {
  workspaces: { label: t('Workspaces'), icon: FolderGit2 },
  bots: { label: t('Local Bots'), icon: Bot },
  skills: { label: t('Skills & MCP'), icon: Blocks },
  settings: { label: t('Settings & Diagnostics'), heading: t('Settings'), icon: Settings2 }
}

function RailButton({ page }: { page: Page }) {
  const active = useApp((state) => state.settings.page === page)
  const { label, icon: Icon } = PAGE_LABELS[page]
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          aria-current={active ? 'page' : undefined}
          onClick={() => goTo({ page })}
          className={cn(
            'flex size-7 items-center justify-center rounded-md outline-none focus-visible:ring-1 focus-visible:ring-worktree-sidebar-ring',
            active
              ? 'bg-worktree-sidebar-foreground/10 text-foreground'
              : 'text-muted-foreground hover:bg-worktree-sidebar-foreground/6 hover:text-foreground'
          )}
        >
          <Icon className="size-[15px]" strokeWidth={1.75} />
        </button>
      </TooltipTrigger>
      <TooltipContent side="right" sideOffset={4}>
        {label}
      </TooltipContent>
    </Tooltip>
  )
}

export function AppRail() {
  return (
    <nav aria-label={t('App')} className="flex w-10 shrink-0 flex-col items-center gap-1 bg-worktree-sidebar pt-1 pb-2">
      <RailButton page="workspaces" />
      <RailButton page="bots" />
      <RailButton page="skills" />
      <div className="flex-1" />
      <RailButton page="settings" />
    </nav>
  )
}
