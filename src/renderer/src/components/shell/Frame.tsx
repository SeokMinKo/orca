import { useRef, type PointerEvent, type ReactNode } from 'react'
import { Search } from 'lucide-react'
import { goTo, updateSettings, useApp } from '@/store/app-store'
import { AppRail, PAGE_LABELS } from './AppRail'
import { IconButton } from './common'

function ResizeHandle() {
  const width = useApp((state) => state.settings.sidebarWidth)
  const drag = useRef<{ x: number; width: number } | null>(null)
  const move = (event: PointerEvent): void => {
    if (drag.current) {
      updateSettings({ sidebarWidth: drag.current.width + event.clientX - drag.current.x })
    }
  }
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      aria-valuenow={width}
      aria-valuemin={200}
      aria-valuemax={420}
      tabIndex={0}
      className="absolute inset-y-0 -right-1 z-20 w-2 cursor-col-resize outline-none focus-visible:bg-ring/50"
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { x: event.clientX, width }
      }}
      onPointerMove={move}
      onPointerUp={() => (drag.current = null)}
      onPointerCancel={() => (drag.current = null)}
      onKeyDown={(event) => {
        const step = { ArrowLeft: -16, ArrowRight: 16 }[event.key]
        if (step) {
          updateSettings({ sidebarWidth: width + step })
        }
      }}
    />
  )
}

/** Every page is the same three columns: rail, its own sidebar, and one content card. */
export function Frame({ sidebar, children }: { sidebar: ReactNode; children: ReactNode }) {
  const width = useApp((state) => state.settings.sidebarWidth)
  const restored = useApp((state) => state.reconnected)
  const page = useApp((state) => state.settings.page)
  return (
    <div className="app-layout flex h-screen flex-col overflow-hidden bg-background text-foreground">
      <div className="app-shell-frame flex min-h-0 flex-1" data-shell-card data-shell-card-no-status-bar>
        <div className="relative flex shrink-0 flex-col bg-worktree-sidebar text-worktree-sidebar-foreground" style={{ width: width + 40 }}>
          <div className="titlebar-left" data-tauri-drag-region>
            <div className="titlebar-traffic-light-pad" data-tauri-drag-region />
            <span data-tauri-drag-region className="min-w-0 flex-1 truncate text-xs font-medium">
              {PAGE_LABELS[page].label}
            </span>
            {restored.length > 0 && (
              <button className="mr-2 rounded-md bg-muted px-2 py-1 text-2xs" title="Reconnected terminals"
                onClick={() => {
                  const { id, cwd } = restored[0]
                  useApp.setState({ openTerminal: id })
                  goTo({ page: 'workspaces', tab: 'terminal', workspace: cwd })
                }}>
                {restored.length} restored
              </button>
            )}
            <IconButton
              label="Search and commands  ⌘K"
              side="bottom"
              className="mr-2"
              onClick={() => useApp.setState({ paletteOpen: true })}
            >
              <Search />
            </IconButton>
          </div>
          <div className="flex min-h-0 flex-1">
            <AppRail />
            <aside className="flex min-w-0 flex-1 flex-col" aria-label={PAGE_LABELS[page].label}>
              {sidebar}
            </aside>
          </div>
          <ResizeHandle />
        </div>
        <main data-workspace-shell-content className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {children}
        </main>
      </div>
    </div>
  )
}
