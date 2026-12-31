import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, MessageCircleQuestion, Plus, Search, SquareTerminal, X } from 'lucide-react'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/class-names'
import { call, on, report, type TerminalInfo } from '@/lib/ipc'
import { formatShortcut, isMac, isPrimaryMod, isShortcutKey } from '@/lib/keyboard/shortcut-platform'
import type { View } from '@/lib/sidecar'
import { findInTerminal } from '@/lib/terminal-search'
import { encodeBase64, openTerminal } from '@/lib/terminal-feed'
import { screenText, type Screen } from '@/lib/terminal-text'
import { TERMINAL_THEMES, useIsDark } from '@/lib/theme'
import { useLoad } from '@/lib/use-load'
import { local } from '@/lib/local'
import { goTo, installedAgents, useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { ContentHeader, Empty, ErrorNote, FormDialog, IconButton, PillTab } from '../shell/common'
import { SidecarAskBar } from '../sidecar/SidecarAskBar'

/** What every terminal of the app has in common. */
export const TERMINAL_OPTIONS = {
  fontFamily: "'SF Mono', Menlo, 'Cascadia Mono', Consolas, 'Orca Nerd Font Symbols', D2Coding, 'Malgun Gothic', monospace",
  fontWeight: 400,
  fontWeightBold: 600,
  cursorBlink: true,
  scrollback: 5000,
  macOptionIsMeta: true,
  minimumContrastRatio: 4.5
} as const
const encoder = new TextEncoder()
const screens = new Map<number, Terminal>()

/**
 * Copy and paste as Windows Terminal has them: Ctrl+C copies a selection and stops a program without one,
 * Ctrl+V pastes. With Shift both always mean the clipboard.
 */
export function clipboardKeys(term: Terminal): (event: KeyboardEvent) => boolean {
  return (event) => {
    if (isMac() || !isPrimaryMod(event) || event.altKey) return true
    if (isShortcutKey(event, 'c') && (event.shiftKey || term.hasSelection())) {
      event.preventDefault()
      if (event.type === 'keydown' && term.hasSelection()) {
        navigator.clipboard.writeText(term.getSelection()).then(() => term.clearSelection(), (e) => report(t('Could not copy'), e))
      }
      return false
    }
    // Left to the page, which pastes into the terminal by itself.
    return !isShortcutKey(event, 'v')
  }
}

function TerminalFind({ id, onClose }: { id: number; onClose: () => void }) {
  const [query, setQuery] = useState('')
  const [place, setPlace] = useState({ at: 0, total: 0 })
  /** Reads the screen each time, for a program goes on writing. The newest line is the first hit. */
  const go = (text: string, at: number): void => {
    const term = screens.get(id)
    if (!term) return
    const hits = findInTerminal(term.buffer.active, text, term.cols).reverse()
    if (hits.length === 0) {
      term.clearSelection()
      return setPlace({ at: 0, total: 0 })
    }
    const index = (at + hits.length) % hits.length
    const { row, column, length } = hits[index]
    term.select(column, row, length)
    term.scrollToLine(Math.max(0, row - Math.floor(term.rows / 2)))
    setPlace({ at: index, total: hits.length })
  }
  return (
    <div role="search" aria-label={t('Find in terminal')} className="flex items-center gap-1 border-b bg-background px-2 py-1 text-xs">
      <Input autoFocus density="compact" aria-label={t('Find in terminal')} placeholder={t('Find in terminal')} value={query} spellCheck={false} className="max-w-72"
        onChange={(event) => {
          setQuery(event.target.value)
          go(event.target.value, 0)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') onClose()
          else if (event.key === 'Enter' && !event.nativeEvent.isComposing) go(query, place.at + (event.shiftKey ? -1 : 1))
          else return
          event.preventDefault()
        }} />
      <span role="status" className="min-w-12 text-center text-muted-foreground tabular-nums">{place.total ? place.at + 1 : 0} / {place.total}</span>
      <IconButton label={t('Older match')} side="bottom" disabled={!place.total} onClick={() => go(query, place.at + 1)}><ChevronUp /></IconButton>
      <IconButton label={t('Newer match')} side="bottom" disabled={!place.total} onClick={() => go(query, place.at - 1)}><ChevronDown /></IconButton>
      <IconButton label={t('Close search')} side="bottom" onClick={onClose}><X /></IconButton>
    </div>
  )
}

const terminalView = ({ id, title, cwd }: TerminalInfo): View => ({
  label: `${title} ${id}`,
  read: () => {
    const screen: Screen | undefined = screens.get(id)
    if (!screen) throw new Error(t('This terminal is not on screen'))
    return { kind: 'terminal', label: `${title} ${id}`, title, terminalId: id, cwd, content: screenText(screen) || '(no output yet)' }
  }
})

function TerminalView({ id, visible }: { id: number; visible: boolean }) {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<{ term: Terminal; fit: () => void } | null>(null)
  const dark = useIsDark()
  const theme = TERMINAL_THEMES[dark ? 'dark' : 'light']
  const fontSize = useApp((state) => state.settings.terminalFontSize)

  useEffect(() => {
    const term = new Terminal({ ...TERMINAL_OPTIONS, theme, fontSize })
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.open(host.current!)
    term.attachCustomKeyEventHandler(clipboardKeys(term))
    const write = (bytes: Uint8Array): void => {
      call('pty_write', { id, data: encodeBase64(bytes) }).catch((e) => report(t('Could not type into the terminal'), e))
    }
    const { feed, close } = openTerminal(id, {
      write: (bytes, done) => term.write(bytes, done),
      exited: ({ code, signal }) =>
        term.write(`\r\n\x1b[2m[${signal ? `ended by signal ${signal}` : `exited with code ${code}`}]\x1b[0m\r\n`)
    })
    term.onData((text) => feed.live && write(encoder.encode(text)))
    term.onBinary((text) => feed.live && write(Uint8Array.from(text, (c) => c.charCodeAt(0))))
    term.onResize(({ cols, rows }) => {
      call('pty_resize', { id, cols, rows }).catch((e) => report(t('Could not resize the terminal'), e))
    })
    const fit = (): void => {
      if (host.current?.offsetWidth) {
        fitAddon.fit()
      }
    }
    const observer = new ResizeObserver(fit)
    observer.observe(host.current!)
    view.current = { term, fit }
    screens.set(id, term)
    return () => {
      screens.delete(id)
      observer.disconnect()
      close()
      term.dispose()
      view.current = null
    }
    // Theme and size changes are applied below without losing the session.
  }, [id])

  useEffect(() => {
    if (view.current) {
      view.current.term.options.theme = theme
      view.current.term.options.fontSize = fontSize
      view.current.fit()
    }
  }, [theme, fontSize])

  useEffect(() => {
    if (visible) {
      view.current?.fit()
      view.current?.term.focus()
    }
  }, [visible])

  return (
    <div
      className={cn('absolute inset-0 pt-2 pl-3', !visible && 'invisible')}
      style={{ background: theme.background }}
      aria-hidden={!visible}
    >
      <div ref={host} className="size-full" data-terminal-id={id} />
    </div>
  )
}

export function TerminalPane({ workspace, visible }: { workspace: string; visible: boolean }) {
  const agents = useApp((state) => state.agents)
  const list = useLoad(`terminals:${workspace}`, async () =>
    (await call<TerminalInfo[]>('pty_list')).filter((terminal) => terminal.cwd === workspace)
  )
  const [active, setActive] = useState<number | null>(null)
  const [closing, setClosing] = useState<TerminalInfo | null>(null)
  const [asking, setAsking] = useState(false)
  const [finding, setFinding] = useState(false)
  const requested = useApp((state) => state.openTerminal)
  const { reload } = list
  const terminals = list.data ?? []
  const restored = useApp((state) => state.reconnected)
  const current = terminals.find((terminal) => terminal.id === active) ?? terminals.at(-1)

  useEffect(() => on('pty://exit', () => void reload()), [reload])
  useEffect(() => {
    if (requested !== null) {
      useApp.setState({ openTerminal: null })
      setActive(requested)
      void reload()
    }
  }, [requested, reload])

  const create = useCallback(
    async (agentId: string | null) => {
      try {
        const terminal = await call<TerminalInfo>('pty_create', { workspace, cols: 100, rows: 30, agentId })
        await reload()
        setActive(terminal.id)
      } catch (error) {
        report(t('Could not open a terminal'), error)
      }
    },
    [workspace, reload]
  )

  const wanted = useApp((state) => state.wantTerminal === workspace)
  useEffect(() => {
    if (!wanted) return
    useApp.setState({ wantTerminal: null })
    void create(null)
  }, [wanted, create])

  const kill = async (terminal: TerminalInfo): Promise<void> => {
    setClosing(null)
    try {
      await call('pty_kill', { id: terminal.id })
    } catch (error) {
      report(t('Could not close the terminal'), error)
    }
    await reload()
  }

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col', !visible && 'hidden')} onKeyDownCapture={(event) => {
      if (!isPrimaryMod(event) || !event.shiftKey || event.altKey || !isShortcutKey(event.nativeEvent, 'f') || !current) return
      event.preventDefault()
      event.stopPropagation()
      setFinding(true)
    }}>
      <ContentHeader>
        <div role="tablist" aria-label={t('Terminals')} className="scrollbar-none flex min-w-0 items-center gap-1 overflow-x-auto">
          {terminals.map((terminal) => (
            <div key={terminal.id} className="relative flex shrink-0 items-center">
              <PillTab active={terminal.id === current?.id} onClick={() => setActive(terminal.id)}>
                <SquareTerminal />
                <span className={cn('pr-5', terminal.exit && 'line-through opacity-70')}>
                  {terminal.title} {terminal.id}
                </span>
              </PillTab>
              <button
                type="button"
                aria-label={t`Close ${terminal.title} ${terminal.id}`}
                className="absolute right-1 rounded p-0.5 text-muted-foreground outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
                onClick={() => (terminal.exit ? void kill(terminal) : setClosing(terminal))}
              >
                <X className="size-3" />
              </button>
            </div>
          ))}
        </div>
        {current && restored.some((s) => s.id === current.id && s.pid === current.pid) &&
          <span className="text-2xs text-muted-foreground">{t('Reconnected')}</span>}
        {current && <Button size="xs" variant="ghost" onClick={() => {
          void local.toChat(current.id).then((chat) => {
            useApp.setState({ openChat: { workspace: chat.scope, id: chat.id } })
            goTo({ workspace: chat.scope, tab: 'chat' })
          }).catch((e) => report(t('Cannot return to chat'), e))
        }}>{t('Return to Chat')}</Button>}
        {current && <IconButton label={t('Ask about what you see here')} side="bottom" aria-pressed={asking}
          className="aria-pressed:bg-accent aria-pressed:text-accent-foreground" onClick={() => setAsking(!asking)}>
          <MessageCircleQuestion />
        </IconButton>}
        {current && <IconButton label={t`Find in terminal  ${formatShortcut('CmdOrCtrl+Shift+KeyF')}`} side="bottom" aria-pressed={finding}
          className="aria-pressed:bg-accent aria-pressed:text-accent-foreground" onClick={() => setFinding(!finding)}>
          <Search />
        </IconButton>}
        <IconButton label={t('New terminal')} side="bottom" onClick={() => void create(null)}>
          <Plus />
        </IconButton>
        {installedAgents(agents).length > 0 ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost-muted" size="icon-xs" aria-label={t('New agent terminal')}>
                <ChevronDown />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {installedAgents(agents).map((agent) => (
                <DropdownMenuItem key={agent.id} onSelect={() => void create(agent.id)}>
                  {agent.name}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </ContentHeader>
      {list.error ? <ErrorNote retry={reload}>{list.error}</ErrorNote> : null}
      {finding && current ? (
        <TerminalFind key={current.id} id={current.id} onClose={() => {
          setFinding(false)
          screens.get(current.id)?.focus()
        }} />
      ) : null}
      {terminals.length > 0 ? (
        <div className="relative min-h-0 flex-1 overflow-hidden">
          {terminals.map((terminal) => (
            <TerminalView key={terminal.id} id={terminal.id} visible={visible && terminal.id === current?.id} />
          ))}
        </div>
      ) : list.data ? (
        <Empty icon={<SquareTerminal />} title={t('No open terminals')}>
          <Button size="sm" variant="outline" onClick={() => void create(null)}>
            {t('New terminal')}
          </Button>
        </Empty>
      ) : null}
      {asking && current ? <SidecarAskBar preferred={null} view={terminalView(current)} /> : null}
      {closing ? (
        <FormDialog
          title={t`Close ${closing.title} ${closing.id}?`}
          description={t('Anything running in it stops.')}
          submit={t('Close terminal')}
          destructive
          onClose={() => setClosing(null)}
          onSubmit={() => void kill(closing)}
        />
      ) : null}
    </div>
  )
}
