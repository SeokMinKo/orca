import { useCallback, useEffect, useRef, useState } from 'react'
import { ExternalLink, PanelRightClose } from 'lucide-react'
import { formatShortcut } from '@/lib/keyboard/shortcut-platform'
import { changeWindow, SIDECAR_KEYS, enabledSidecars, pickSidecar, sidecarView, useSidecars, useSidecarWindow } from '@/lib/sidecar'
import { browserFills, isRailTab, maxBrowserWidth, MIN_BROWSER_WIDTH, setBrowserWidth, toggleRail, updateSettings, useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { ErrorNote, PillTab } from '../shell/primitives'
import { IconButton } from '../shell/IconButton'
import { ResizeHandle } from '../shell/ResizeHandle'
import { SidecarAskBar } from './SidecarAskBar'
import { SidecarContent, SidecarTabs } from './SidecarContent'
import { PANELS, QuickPanel, usePanelView } from './SidecarPanels'

/** What the chat keeps beside the dock, in pixels, so it can be read and nothing in it is cut off. */
const MIN_PAGE = 360
const MIN_PAGE_BROWSING = 260
/** All the dock may take. The sidebar's width comes from main.css, which narrows it in a small window. */
const room = (page: number): string => `calc(100% - var(--effective-sidebar-width) - var(--shell-card-inset) - ${page}px)`

/** The column right of the page. It sits beside the page, so opening it disturbs no chat or terminal. */
export function SidecarDock() {
  const width = useApp((state) => state.settings.sidecarWidth)
  const browserWidth = Math.min(useApp((state) => state.browserWidth), maxBrowserWidth())
  const maximized = useApp(browserFills)
  const wanted = useApp((state) => state.settings.sidecarTab)
  const waiting = useApp((state) => state.cmdApprovals.length > 0)
  const sidecars = useSidecars()
  const floating = useSidecarWindow()
  const all = enabledSidecars(sidecars.data ?? [])
  const panel = PANELS.find(({ tab }) => tab === wanted) ?? (sidecars.data && all.length === 0 ? PANELS[0] : undefined)
  const sidecar = panel ? undefined : pickSidecar(all, wanted)
  const panelView = usePanelView(panel?.tab)
  const browsing = panel?.tab === ':browser'
  const tabs = useRef<HTMLDivElement>(null)
  const [fade, setFade] = useState({ left: false, right: false })
  const syncFade = useCallback(() => {
    const bar = tabs.current
    if (!bar) return
    const left = bar.scrollLeft > 1
    const right = bar.scrollLeft + bar.clientWidth < bar.scrollWidth - 1
    setFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }))
  }, [])
  const shown = panel?.tab ?? sidecar?.id
  // The open tab stays in view: also once the plugins before it are loaded, and when the window gets narrower.
  useEffect(() => {
    const bar = tabs.current
    if (!bar) return
    const show = (): void => {
      bar.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      syncFade()
    }
    show()
    const watch = new ResizeObserver(show)
    watch.observe(bar)
    return () => watch.disconnect()
  }, [shown, all.length, syncFade])
  const tabMask = fade.left && fade.right
    ? 'linear-gradient(to right, transparent 0, black 16px, black calc(100% - 16px), transparent 100%)'
    : fade.left
      ? 'linear-gradient(to right, transparent 0, black 16px, black 100%)'
      : fade.right
        ? 'linear-gradient(to right, black 0, black calc(100% - 16px), transparent 100%)'
        : undefined
  // Beside the page and not in its place, or the page would close.
  const select = (sidecarTab: string): void => (browsing && isRailTab(sidecarTab) ? toggleRail(sidecarTab) : updateSettings({ sidecarTab }))
  return (
    <aside data-sidecar-dock aria-label={t('Sidecar')} className="relative mb-(--shell-card-inset) ml-(--shell-card-inset) flex shrink-0 flex-col overflow-x-hidden rounded-md border border-t-0 border-sidebar-border bg-background"
      style={maximized ? { flex: '1 1 0%', minWidth: 0, margin: 0, borderWidth: 0, borderRadius: 0 }
        : browsing ? { width: `calc(${browserWidth}px + var(--browser-chat-space, 0px))`, maxWidth: room(MIN_PAGE_BROWSING) }
        : { width, maxWidth: `min(var(--sidecar-max-width), ${room(MIN_PAGE)})` }}>
      {maximized ? null : browsing
        ? <ResizeHandle key="browser" label={t('Resize sidecar')} side="left" width={browserWidth} min={MIN_BROWSER_WIDTH} max={maxBrowserWidth()} onResize={setBrowserWidth} />
        : <ResizeHandle label={t('Resize sidecar')} side="left" width={width} min={260} max={560} onResize={(sidecarWidth) => updateSettings({ sidecarWidth })} />}
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-sidebar-border px-1.5 select-none"
        data-tauri-drag-region={maximized ? '' : undefined}>
        {maximized && <div className="titlebar-traffic-light-pad h-full" data-tauri-drag-region />}
        {/* A plain mouse wheel only scrolls down, and the bar shows no scrollbar to drag. */}
        <div ref={tabs} role="tablist" aria-label={t('Sidecars')}
          data-tauri-drag-region={maximized ? '' : undefined}
          className="scrollbar-none flex h-full min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto px-px"
          style={tabMask ? { maskImage: tabMask, WebkitMaskImage: tabMask } : undefined}
          onScroll={syncFade}
          onWheel={(event) => { event.currentTarget.scrollLeft += event.deltaY }}>
          <SidecarTabs all={all} active={sidecar?.id} onSelect={select} />
          {PANELS.map(({ tab, label, icon: Icon }) => (
            <PillTab key={tab} active={tab === panel?.tab} onClick={() => select(tab)}>
              {Icon ? <Icon aria-hidden="true" /> : null}
              {label}
              {tab === ':cmd' && waiting && tab !== panel?.tab ? <span className="text-2xs text-status-warning-text">승인 대기</span> : null}
            </PillTab>
          ))}
        </div>
        <IconButton label={floating?.visible ? t('Close sidecar window') : t('Open sidecar window')} side="bottom"
          onClick={() => void changeWindow({ visible: !floating?.visible, tab: sidecar?.id })}>
          <ExternalLink />
        </IconButton>
        <IconButton label={t`Hide sidecar  ${formatShortcut(SIDECAR_KEYS)}`} side="bottom" onClick={() => updateSettings({ sidecarOpen: false })}>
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
