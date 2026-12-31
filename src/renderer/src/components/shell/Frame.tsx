import { lazy, Suspense, type CSSProperties, type ReactNode } from 'react'
import { PanelRight, Search } from 'lucide-react'
import { formatShortcut } from '@/lib/keyboard/shortcut-platform'
import { browserFills, goTo, updateSettings, useApp } from '@/store/app-store'
import { ChatSearch } from '../chat/ChatSearch'
import { AppRail, PAGE_LABELS } from './AppRail'
import { SIDECAR_KEYS } from '@/lib/sidecar'
import { t } from '@/lib/i18n'
import { IconButton } from './IconButton'
import { InterruptedBanner } from './Interrupted'
import { ResizeHandle } from './ResizeHandle'
import { StatusBar } from './StatusBar'

const SidecarDock = lazy(() => import('../sidecar/SidecarDock').then(({ SidecarDock }) => ({ default: SidecarDock })))

/** Every page is the same three columns: rail, its own sidebar, and one content card. The sidecar is a fourth. */
export function Frame({ sidebar, children }: { sidebar: ReactNode; children: ReactNode }) {
  const width = useApp((state) => state.settings.sidebarWidth)
  const restored = useApp((state) => state.reconnected)
  const page = useApp((state) => state.settings.page)
  const sidecarOpen = useApp((state) => state.settings.sidecarOpen)
  const statusBar = useApp((state) => state.settings.statusBar)
  const maximized = useApp(browserFills)
  return (
    <div className="app-layout flex h-screen flex-col overflow-hidden bg-background text-foreground">
      <div className="app-shell-frame flex min-h-0 flex-1" data-shell-card data-shell-card-no-status-bar={statusBar ? undefined : ''}
        data-sidecar-open={sidecarOpen ? '' : undefined} style={{ '--sidebar-width': `${width + 40}px`, ...(maximized && { paddingRight: 0 }) } as CSSProperties}>
        <div hidden={maximized} className="relative flex w-(--effective-sidebar-width) shrink-0 flex-col bg-worktree-sidebar text-worktree-sidebar-foreground">
          <div className="titlebar-left" data-tauri-drag-region>
            <div className="titlebar-traffic-light-pad" data-tauri-drag-region />
            <span data-tauri-drag-region title={PAGE_LABELS[page].label} className="min-w-0 flex-1 truncate text-xs font-medium">
              {PAGE_LABELS[page].heading ?? PAGE_LABELS[page].label}
            </span>
            {restored.length > 0 && (
              <button className="mr-2 shrink-0 whitespace-nowrap rounded-md bg-muted px-2 py-1 text-2xs" title={t('Reconnected terminals')}
                onClick={() => {
                  const { id, cwd } = restored[0]
                  useApp.setState({ openTerminal: id })
                  goTo({ page: 'workspaces', tab: 'terminal', workspace: cwd })
                }}>
                {t`${restored.length} restored`}
              </button>
            )}
            <IconButton
              label={t`Search and commands  ${formatShortcut('CmdOrCtrl+K')}`}
              side="bottom"
              onClick={() => useApp.setState({ paletteOpen: true })}
            >
              <Search />
            </IconButton>
            <IconButton
              label={t`Toggle sidecar  ${formatShortcut(SIDECAR_KEYS)}`}
              side="bottom"
              className="mr-2"
              aria-pressed={sidecarOpen}
              onClick={() => updateSettings({ sidecarOpen: !sidecarOpen })}
            >
              <PanelRight />
            </IconButton>
          </div>
          <div className="flex min-h-0 flex-1">
            <AppRail />
            <aside className="flex min-w-0 flex-1 flex-col" aria-label={PAGE_LABELS[page].label}>
              <ChatSearch>{sidebar}</ChatSearch>
            </aside>
          </div>
          <ResizeHandle label={t('Resize sidebar')} side="right" width={width} min={200} max={420} onResize={(sidebarWidth) => updateSettings({ sidebarWidth })} />
        </div>
        <main data-workspace-shell-content className="flex min-w-0 flex-1 flex-col overflow-hidden" hidden={maximized}>
          <InterruptedBanner />
          {children}
        </main>
        {sidecarOpen && <Suspense fallback={null}><SidecarDock /></Suspense>}
      </div>
      {statusBar ? <StatusBar /> : null}
    </div>
  )
}
