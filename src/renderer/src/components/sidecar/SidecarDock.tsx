import { ExternalLink, PanelRightClose } from 'lucide-react'
import { formatShortcut } from '@/lib/keyboard/shortcut-platform'
import { changeWindow, SIDECAR_KEYS, enabledSidecars, pickSidecar, sidecarView, useSidecars, useSidecarWindow } from '@/lib/sidecar'
import { isRailTab, toggleRail, updateSettings, useApp } from '@/store/app-store'
import { ErrorNote, PillTab } from '../shell/primitives'
import { IconButton } from '../shell/IconButton'
import { ResizeHandle } from '../shell/ResizeHandle'
import { SidecarAskBar } from './SidecarAskBar'
import { SidecarContent, SidecarTabs } from './SidecarContent'
import { PANELS, QuickPanel, usePanelView } from './SidecarPanels'

/** What the chat keeps beside the dock, in pixels, so it can be read and nothing in it is cut off. */
const MIN_PAGE = 280
const MIN_PAGE_BROWSING = 224

/** The column right of the page. It sits beside the page, so opening it disturbs no chat or terminal. */
export function SidecarDock() {
  const width = useApp((state) => state.settings.sidecarWidth)
  const sidebarWidth = useApp((state) => state.settings.sidebarWidth)
  const wanted = useApp((state) => state.settings.sidecarTab)
  const sidecars = useSidecars()
  const floating = useSidecarWindow()
  const all = enabledSidecars(sidecars.data ?? [])
  const panel = PANELS.find(({ tab }) => tab === wanted) ?? (sidecars.data && all.length === 0 ? PANELS[0] : undefined)
  const sidecar = panel ? undefined : pickSidecar(all, wanted)
  const panelView = usePanelView(panel?.tab)
  const browsing = panel?.tab === ':browser'
  // Beside the page and not in its place, or the page would close.
  const select = (sidecarTab: string): void => (browsing && isRailTab(sidecarTab) ? toggleRail(sidecarTab) : updateSettings({ sidecarTab }))
  return (
    <aside aria-label="Sidecar" className="relative mb-(--shell-card-inset) ml-(--shell-card-inset) flex shrink-0 flex-col rounded-md border border-t-0 border-sidebar-border bg-background" style={{ width: browsing
      ? 'min(calc(100% - ' + (sidebarWidth + 40 + MIN_PAGE_BROWSING) + 'px), calc(' + width + 'px + var(--browser-chat-space, 0px)))' : width,
      maxWidth: browsing ? undefined : `calc(100% - ${sidebarWidth + 40 + MIN_PAGE}px)` }}>
      <ResizeHandle label="Resize sidecar" side="left" width={width} min={260} max={560} onResize={(sidecarWidth) => updateSettings({ sidecarWidth })} />
      <div className="flex min-h-9 shrink-0 items-start gap-1 py-1 border-b border-sidebar-border px-1.5 select-none">
        <div role="tablist" aria-label="Sidecars" className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          <SidecarTabs all={all} active={sidecar?.id} onSelect={select} />
          {PANELS.map(({ tab, label }) => (
            <PillTab key={tab} active={tab === panel?.tab} onClick={() => select(tab)}>{label}</PillTab>
          ))}
        </div>
        <IconButton label={floating?.visible ? 'Close sidecar window' : 'Open sidecar window'} side="bottom"
          onClick={() => void changeWindow({ visible: !floating?.visible, tab: sidecar?.id })}>
          <ExternalLink />
        </IconButton>
        <IconButton label={`Hide sidecar  ${formatShortcut(SIDECAR_KEYS)}`} side="bottom" onClick={() => updateSettings({ sidecarOpen: false })}>
          <PanelRightClose />
        </IconButton>
      </div>
      {sidecars.error ? <ErrorNote retry={sidecars.reload}>{sidecars.error}</ErrorNote> : null}
      {panel ? <QuickPanel tab={panel.tab} /> : null}
      {sidecar ? <SidecarContent key={`${sidecar.id}:${sidecar.sha256}`} sidecar={sidecar} onChanged={() => void sidecars.reload()} /> : null}
      {(panel && !isRailTab(panel.tab)) || sidecar ? <SidecarAskBar preferred={sidecar?.botSlug ?? null} view={panel ? panelView : sidecarView(sidecar)} /> : null}
    </aside>
  )
}
