import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown, MessageCircleQuestion, Plus, SquareTerminal, X } from 'lucide-react'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/class-names'
import { call, on, report, type TerminalInfo } from '@/lib/ipc'
import type { View } from '@/lib/sidecar'
import { encodeBase64, openTerminal } from '@/lib/terminal-feed'
import { screenText, type Screen } from '@/lib/terminal-text'
import { TERMINAL_THEMES, useIsDark } from '@/lib/theme'
import { useLoad } from '@/lib/use-load'
import { local } from '@/lib/local'
import { goTo, installedAgents, useApp } from '@/store/app-store'
import { ContentHeader, Empty, ErrorNote, FormDialog, IconButton, PillTab } from '../shell/common'
import { SidecarAskBar } from '../sidecar/SidecarAskBar'

/** What every terminal of the app has in common. */
export const TERMINAL_OPTIONS = {
  fontFamily: "'SF Mono', Menlo, 'Orca Nerd Font Symbols', monospace",
  fontWeight: 400,
  fontWeightBold: 600,
  cursorBlink: true,
  scrollback: 5000,
  macOptionIsMeta: true,
  minimumContrastRatio: 4.5
} as const
const encoder = new TextEncoder()
const screens = new Map<number, Screen>()

const terminalView = ({ id, title, cwd }: TerminalInfo): View => ({
  label: `${title} ${id}`,
  read: () => {
    const screen = screens.get(id)
    if (!screen) throw new Error('This terminal is not on screen')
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
    const write = (bytes: Uint8Array): void => {
      call('pty_write', { id, data: encodeBase64(bytes) }).catch((e) => report('Could not type into the terminal', e))
    }
    const { feed, close } = openTerminal(id, {
      write: (bytes, done) => term.write(bytes, done),
      exited: ({ code, signal }) =>
        term.write(`\r\n\x1b[2m[${signal ? `ended by signal ${signal}` : `exited with code ${code}`}]\x1b[0m\r\n`)
    })
    term.onData((text) => feed.live && write(encoder.encode(text)))
    term.onBinary((text) => feed.live && write(Uint8Array.from(text, (c) => c.charCodeAt(0))))
    term.onResize(({ cols, rows }) => {
      call('pty_resize', { id, cols, rows }).catch((e) => report('Could not resize the terminal', e))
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
        report('Could not open a terminal', error)
      }
    },
    [workspace, reload]
  )

  const kill = async (terminal: TerminalInfo): Promise<void> => {
    setClosing(null)
    try {
      await call('pty_kill', { id: terminal.id })
    } catch (error) {
      report('Could not close the terminal', error)
    }
    await reload()
  }

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col', !visible && 'hidden')}>
      <ContentHeader>
        <div role="tablist" aria-label="Terminals" className="scrollbar-none flex min-w-0 items-center gap-1 overflow-x-auto">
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
                aria-label={`Close ${terminal.title} ${terminal.id}`}
                className="absolute right-1 rounded p-0.5 text-muted-foreground outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
                onClick={() => (terminal.exit ? void kill(terminal) : setClosing(terminal))}
              >
                <X className="size-3" />
              </button>
            </div>
          ))}
        </div>
        {current && restored.some((s) => s.id === current.id && s.pid === current.pid) &&
          <span className="text-2xs text-muted-foreground">Reconnected</span>}
        {current && <Button size="xs" variant="ghost" onClick={() => {
          void local.toChat(current.id).then((chat) => {
            useApp.setState({ openChat: { workspace: chat.scope, id: chat.id } })
            goTo({ workspace: chat.scope, tab: 'chat' })
          }).catch((e) => report('Cannot return to chat', e))
        }}>Return to Chat</Button>}
        {current && <IconButton label="Ask about what you see here" side="bottom" aria-pressed={asking}
          className="aria-pressed:bg-accent aria-pressed:text-accent-foreground" onClick={() => setAsking(!asking)}>
          <MessageCircleQuestion />
        </IconButton>}
        <IconButton label="New terminal" side="bottom" onClick={() => void create(null)}>
          <Plus />
        </IconButton>
        {installedAgents(agents).length > 0 ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost-muted" size="icon-xs" aria-label="New agent terminal">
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
      {terminals.length > 0 ? (
        <div className="relative min-h-0 flex-1 overflow-hidden">
          {terminals.map((terminal) => (
            <TerminalView key={terminal.id} id={terminal.id} visible={visible && terminal.id === current?.id} />
          ))}
        </div>
      ) : list.data ? (
        <Empty icon={<SquareTerminal />} title="No open terminals">
          <Button size="sm" variant="outline" onClick={() => void create(null)}>
            New terminal
          </Button>
        </Empty>
      ) : null}
      {asking && current ? <SidecarAskBar preferred={null} view={terminalView(current)} /> : null}
      {closing ? (
        <FormDialog
          title={`Close ${closing.title} ${closing.id}?`}
          description="Anything running in it stops."
          submit="Close terminal"
          destructive
          onClose={() => setClosing(null)}
          onSubmit={() => void kill(closing)}
        />
      ) : null}
    </div>
  )
}
