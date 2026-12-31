import '../../assets/sidecar.css'
import { useEffect, useState } from 'react'
import { PanelLeft, PanelRight, Pin, PinOff, X } from 'lucide-react'
import { call, on, onActionFailure, report, type ActionFailure } from '@/lib/ipc'
import { formatShortcut } from '@/lib/keyboard/shortcut-platform'
import { changeWindow, enabledSidecars, pickSidecar, sidecarView, useSidecars, useSidecarWindow } from '@/lib/sidecar'
import { readSettings, useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { ErrorNote } from '../shell/simple-controls'
import { SidecarAskBar } from './SidecarAskBar'
import { SidecarIconButton } from './SidecarIconButton'
import { SidecarContent, SidecarTabs } from './SidecarContent'

/** The whole page of the window beside the screen's edge. */
export function SidecarWindowApp({ onReady }: { onReady?: () => void }) {
  const sidecars = useSidecars()
  const state = useSidecarWindow()
  const [tab, setTab] = useState<string | null>(null)
  const [closing, setClosing] = useState(false)
  const [failure, setFailure] = useState<ActionFailure | null>(null)
  useEffect(() => onActionFailure(setFailure), [])
  useEffect(() => onReady?.(), [onReady])
  // The main window owns the settings; this one only follows them.
  useEffect(() => on('ui://changed', (settings) => useApp.setState({ settings: readSettings(settings) })), [])
  const all = enabledSidecars(sidecars.data ?? [])
  const sidecar = pickSidecar(all, tab ?? state?.tab ?? null)
  const left = state?.edge === 'left'
  const pinned = state?.alwaysOnTop ?? false
  return (
    <div className="flex h-screen flex-col overflow-hidden border border-border bg-background text-foreground">
      <header data-tauri-drag-region className="flex h-9 shrink-0 items-center gap-0.5 border-b border-border px-2 select-none">
        <span data-tauri-drag-region className="text-xs font-medium">{t('Sidecar')}</span>
        <span data-tauri-drag-region className="min-w-0 flex-1 truncate px-2 text-2xs text-muted-foreground"
          title={state?.shortcutError ?? t('Shows and hides this window from any program')}>
          {state?.shortcutError ? t('Shortcut unavailable') : state?.shortcut ? formatShortcut(state.shortcut) : null}
        </span>
        <SidecarIconButton label={left ? t('Move to the right edge') : t('Move to the left edge')}
          onClick={() => void changeWindow({ edge: left ? 'right' : 'left' })}>
          {left ? <PanelRight /> : <PanelLeft />}
        </SidecarIconButton>
        <SidecarIconButton label={t('Always on top')} aria-pressed={pinned} onClick={() => void changeWindow({ alwaysOnTop: !pinned })}>
          {pinned ? <PinOff /> : <Pin />}
        </SidecarIconButton>
        <SidecarIconButton label={t('Close sidecar window')} onClick={() => {
          setClosing(true)
          void call('sidecar_window_set', { change: { visible: false } }).catch((error) => {
            setClosing(false)
            report(t('Could not close the sidecar window'), error)
          })
        }}>
          <X />
        </SidecarIconButton>
      </header>
      {all.length > 1 ? (
        <div role="tablist" aria-label={t('Sidecars')} className="scrollbar-none flex h-9 shrink-0 items-center gap-1 overflow-x-auto border-b border-border px-1.5">
          <SidecarTabs all={all} active={sidecar?.id} onSelect={(id) => {
            setTab(id)
            void changeWindow({ tab: id })
          }} />
        </div>
      ) : null}
      {failure && <ErrorNote>
        <span className="flex items-start justify-between gap-2">
          <span><strong className="block font-medium">{failure.action}</strong>{failure.reason}</span>
          <SidecarIconButton label={t('Dismiss sidecar error')} onClick={() => setFailure(null)}><X /></SidecarIconButton>
        </span>
      </ErrorNote>}
      {sidecars.error ? <ErrorNote retry={sidecars.reload}>{sidecars.error}</ErrorNote> : null}
      {closing ? <div className="flex-1" /> : sidecar ? <SidecarContent key={`${sidecar.id}:${sidecar.sha256}`} sidecar={sidecar} onChanged={() => void sidecars.reload()} /> :
        sidecars.data ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
            <p className="text-sm font-medium">{t('No sidecars')}</p>
            <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">{t('Import a package in Settings.')}</p>
          </div>
        ) : <div className="flex-1" />}
      <SidecarAskBar preferred={sidecar?.botSlug ?? null} view={sidecarView(sidecar)} />
    </div>
  )
}
