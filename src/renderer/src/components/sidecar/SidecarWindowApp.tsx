import '../../assets/sidecar.css'
import { useEffect, useState } from 'react'
import { PanelLeft, PanelRight, Pin, PinOff, SendHorizontal, X } from 'lucide-react'
import { NativeButton } from '@/components/ui/native-button'
import { call, on, onActionFailure, report, type ActionFailure, type Bot } from '@/lib/ipc'
import { formatShortcut } from '@/lib/keyboard/shortcut-platform'
import { askBot, changeWindow, enabledSidecars, pickSidecar, useSidecars, useSidecarWindow } from '@/lib/sidecar'
import { ImeTextarea } from '@/lib/text-input/ime/ime-text-field'
import { useLoad } from '@/lib/use-load'
import { readSettings, useApp } from '@/store/app-store'
import { ErrorNote } from '../shell/simple-controls'
import { SidecarIconButton } from './SidecarIconButton'
import { SidecarContent, SidecarTabs } from './SidecarContent'

const CHAT = ':chat'

function AskBar({ preferred }: { preferred: string | null }) {
  const bots = useLoad('sidecar-bots', () => call<Bot[]>('bots_list'))
  const [chosen, setChosen] = useState<string | null>(null)
  const [text, setText] = useState('')
  const known = (slug: string | null) => bots.data?.some((bot) => bot.slug === slug)
  const target = chosen ?? (known(preferred) ? preferred! : CHAT)
  const send = async (): Promise<void> => {
    const prompt = text.trim()
    if (prompt && await askBot(target === CHAT ? null : target, prompt)) {
      setText('')
    }
  }
  return (
    <form className="grid shrink-0 gap-1.5 border-t border-border p-2" onSubmit={(event) => {
      event.preventDefault()
      void send()
    }}>
      <ImeTextarea aria-label="Question" value={text} rows={2} placeholder="Ask about what you see here"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            void send()
          }
        }}
        className="scrollbar-sleek field-sizing-content max-h-32 min-h-12 resize-none rounded-md border border-input bg-background px-2 py-1.5 text-xs outline-none focus-visible:border-ring" />
      <div className="flex items-center gap-1.5">
        {/* The system's own menu; the styled one would add megabytes to this small window. */}
        <select aria-label="Send to" value={target} onChange={(event) => setChosen(event.target.value)}
          className="h-6 min-w-0 rounded-md border border-input bg-background px-1.5 text-xs outline-none focus-visible:border-ring">
          <option value={CHAT}>Worktree chat</option>
          {bots.data?.map((bot) => <option key={bot.slug} value={bot.slug}>{bot.name}</option>)}
        </select>
        <div className="flex-1" />
        <NativeButton type="submit" size="xs" disabled={!text.trim()}>
          <SendHorizontal />
          {target === CHAT ? 'Send to Chat' : 'Ask Bot'}
        </NativeButton>
      </div>
    </form>
  )
}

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
        <span data-tauri-drag-region className="text-xs font-medium">Sidecar</span>
        <span data-tauri-drag-region className="min-w-0 flex-1 truncate px-2 text-2xs text-muted-foreground"
          title={state?.shortcutError ?? 'Shows and hides this window from any program'}>
          {state?.shortcutError ? 'Shortcut unavailable' : state?.shortcut ? formatShortcut(state.shortcut) : null}
        </span>
        <SidecarIconButton label={left ? 'Move to the right edge' : 'Move to the left edge'}
          onClick={() => void changeWindow({ edge: left ? 'right' : 'left' })}>
          {left ? <PanelRight /> : <PanelLeft />}
        </SidecarIconButton>
        <SidecarIconButton label="Always on top" aria-pressed={pinned} onClick={() => void changeWindow({ alwaysOnTop: !pinned })}>
          {pinned ? <PinOff /> : <Pin />}
        </SidecarIconButton>
        <SidecarIconButton label="Close sidecar window" onClick={() => {
          setClosing(true)
          void call('sidecar_window_set', { change: { visible: false } }).catch((error) => {
            setClosing(false)
            report('Could not close the sidecar window', error)
          })
        }}>
          <X />
        </SidecarIconButton>
      </header>
      {all.length > 1 ? (
        <div role="tablist" aria-label="Sidecars" className="scrollbar-none flex h-9 shrink-0 items-center gap-1 overflow-x-auto border-b border-border px-1.5">
          <SidecarTabs all={all} active={sidecar?.id} onSelect={(id) => {
            setTab(id)
            void changeWindow({ tab: id })
          }} />
        </div>
      ) : null}
      {failure && <ErrorNote>
        <span className="flex items-start justify-between gap-2">
          <span><strong className="block font-medium">{failure.action}</strong>{failure.reason}</span>
          <SidecarIconButton label="Dismiss sidecar error" onClick={() => setFailure(null)}><X /></SidecarIconButton>
        </span>
      </ErrorNote>}
      {sidecars.error ? <ErrorNote retry={sidecars.reload}>{sidecars.error}</ErrorNote> : null}
      {closing ? <div className="flex-1" /> : sidecar ? <SidecarContent key={`${sidecar.id}:${sidecar.sha256}`} sidecar={sidecar} onChanged={() => void sidecars.reload()} /> :
        sidecars.data ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
            <p className="text-sm font-medium">No sidecars</p>
            <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">Import a package in Settings.</p>
          </div>
        ) : <div className="flex-1" />}
      <AskBar preferred={sidecar?.botSlug ?? null} />
    </div>
  )
}
