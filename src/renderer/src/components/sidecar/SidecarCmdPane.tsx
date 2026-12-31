import { useCallback, useEffect, useRef, useState } from 'react'
import { LoaderCircle, RotateCcw, TriangleAlert, X } from 'lucide-react'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { errorText, log, report, type AccessMode, type SidecarCmdPendingApproval } from '@/lib/ipc'
import { sidecarCmd, type ShellKind, type SidecarCmdStatus } from '@/lib/sidecar-cmd'
import { encodeBase64, TerminalFeed } from '@/lib/terminal-feed'
import { TERMINAL_THEMES, useIsDark } from '@/lib/theme'
import { setCmdApprovals } from '@/lib/use-sidecar-cmd'
import { activePlace } from '@/lib/status-line'
import { chatFolder, useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { ErrorNote } from '../shell/common'
import { IconButton } from '../shell/IconButton'
import { clipboardKeys, TERMINAL_OPTIONS } from '../terminal/TerminalPane'

const SHELLS: Record<ShellKind, string> = { pwsh: 'pwsh', powershell: 'PowerShell', zsh: 'zsh', bash: 'bash', sh: 'sh' }
const ACCESS: Record<AccessMode, string> = { read: t('Read only'), ask: t('Ask'), edit: t('Workspace Edit'), full: t('Full access') }
const encoder = new TextEncoder()

/** Where a new session starts: the folder of the chat on screen. */
function startFolder(): string | null {
  const { slug, open } = activePlace(useApp.getState())
  return slug !== null ? chatFolder('bot', slug) : (open?.tree.path ?? null)
}

function Approval({ request }: { request: SidecarCmdPendingApproval }) {
  const { requestId, command, cwd, reason, accessMode, dangerous, dangerReasons, outOfWorkspace } = request
  const [busy, setBusy] = useState(false)
  const decide = async (act: (requestId: string) => Promise<unknown>): Promise<void> => {
    setBusy(true)
    try {
      await act(requestId)
    } catch (error) {
      report('이 요청에 답하지 못했습니다', error)
      setBusy(false)
      // It may have run out of time meanwhile.
      sidecarCmd.pendingApprovals().then(setCmdApprovals, (e) => log('warn', 'sidecar_cmd_approvals_unread', { reason: errorText(e) }))
    }
  }
  const risky = dangerous || outOfWorkspace
  return (
    <li className="grid min-w-0 gap-1.5 rounded-md border border-border bg-card p-2">
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        <strong className="mr-auto font-medium">AI가 명령을 실행하려고 합니다</strong>
        <Badge variant="compactMuted">{ACCESS[accessMode]}</Badge>
      </div>
      <pre tabIndex={0} aria-label="실행할 명령" className="scrollbar-sleek max-h-32 overflow-auto rounded-md bg-muted p-2 font-mono text-2xs wrap-anywhere whitespace-pre-wrap outline-none select-text focus-visible:ring-1 focus-visible:ring-ring">{command}</pre>
      {risky ? (
        <ul aria-label="경고" className="flex min-w-0 flex-wrap items-center gap-1 text-2xs text-status-warning-text">
          {[...(dangerous ? ['위험 명령', ...dangerReasons] : []), ...(outOfWorkspace ? ['작업 폴더 밖'] : [])].map((text) => (
            <li key={text} className="inline-flex min-w-0 items-center gap-1 rounded border border-current px-1.5 py-0.5 wrap-anywhere">
              <TriangleAlert className="size-3 shrink-0" aria-hidden="true" />{text}
            </li>
          ))}
        </ul>
      ) : null}
      <p className="wrap-anywhere text-muted-foreground"><span className="sr-only">실행 위치 </span><code>{cwd}</code></p>
      {reason ? <p className="wrap-anywhere text-muted-foreground">{reason}</p> : null}
      <div className="flex justify-end gap-1.5">
        <Button type="button" size="xs" variant="outline" aria-label="거절" disabled={busy} onClick={() => void decide(sidecarCmd.reject)}>거절</Button>
        <Button type="button" size="xs" variant={risky ? 'destructive' : 'default'} aria-label="실행 승인" disabled={busy} onClick={() => void decide(sidecarCmd.approve)}>실행 승인</Button>
      </div>
    </li>
  )
}

/** The one terminal that agents may use too. Leaving the tab only takes the screen away; its shell runs on. */
export default function SidecarCmdPane() {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<{ term: Terminal; fit: () => void; start: () => Promise<void> } | null>(null)
  const [status, setStatus] = useState<SidecarCmdStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const approvals = useApp((state) => state.cmdApprovals)
  const run = useApp((state) => state.cmdRun)
  const theme = TERMINAL_THEMES[useIsDark() ? 'dark' : 'light']
  const fontSize = useApp((state) => state.settings.terminalFontSize)

  useEffect(() => {
    const term = new Terminal({ ...TERMINAL_OPTIONS, theme, fontSize })
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.open(host.current!)
    term.attachCustomKeyEventHandler(clipboardKeys(term))
    const fit = (): void => {
      if (host.current?.offsetWidth) fitAddon.fit()
    }
    fit()
    let mounted = true
    /** The session on screen, or the one being read; events of any other are not for this screen. */
    let session: number | null = null
    let ended = false
    let feed: TerminalFeed | null = null
    const follow = async (id: number): Promise<void> => {
      session = id
      ended = false
      const mine = new TerminalFeed({ write: (bytes, done) => term.write(bytes, done), exited: () => undefined }, () => undefined)
      feed = mine
      try {
        const { sessionId, data, seq, cols, rows } = await sidecarCmd.scrollback()
        if (!mounted || feed !== mine) return
        if (sessionId !== id) {
          log('info', 'sidecar_cmd_session_changed', { wanted: id, found: sessionId })
          if (sessionId !== null) await follow(sessionId)
          return
        }
        term.reset()
        mine.attach({ backlog: data, end: seq, exit: null })
        setError(null)
        if (cols !== term.cols || rows !== term.rows) resize(term)
      } catch (e) {
        log('warn', 'sidecar_cmd_scrollback_failed', { session: id, reason: errorText(e) })
        if (mounted) setError(errorText(e))
      }
    }
    const start = async (): Promise<void> => {
      try {
        const next = await sidecarCmd.open({ cwd: startFolder(), cols: term.cols, rows: term.rows })
        if (!mounted) return
        setStatus(next)
        if (next.sessionId !== null && next.sessionId !== session) await follow(next.sessionId)
      } catch (e) {
        log('warn', 'sidecar_cmd_open_failed', { reason: errorText(e) })
        if (mounted) setError(errorText(e))
      }
    }
    const write = (bytes: Uint8Array): void => {
      if (!feed?.live || ended) return
      sidecarCmd.write(encodeBase64(bytes)).catch((e) => report('CMD 창에 입력하지 못했습니다', e))
    }
    const resize = ({ cols, rows }: { cols: number; rows: number }): void => {
      if (session === null || ended) return
      // Nothing for the user to do about it: the next change of size tries again.
      sidecarCmd.resize(cols, rows).catch((e) => log('warn', 'sidecar_cmd_resize_failed', { reason: errorText(e) }))
    }
    term.onData((text) => write(encoder.encode(text)))
    term.onBinary((text) => write(Uint8Array.from(text, (c) => c.charCodeAt(0))))
    term.onResize(resize)
    const stops = [
      sidecarCmd.onData(({ sessionId, data, seq }) => {
        if (sessionId === session) feed?.data({ end: seq, data })
      }),
      sidecarCmd.onExit(({ sessionId, exitCode, signal }) => {
        if (sessionId !== session || ended) return
        ended = true
        term.write(`\r\n\x1b[2m[${signal ? `ended by signal ${signal}` : `exited with code ${exitCode}`}]\x1b[0m\r\n`)
        setStatus((now) => now && { ...now, alive: false })
      }),
      sidecarCmd.onState((next) => {
        setStatus(next)
        // An agent starts a session of its own when the last one ended.
        if (next.alive && next.sessionId !== null && next.sessionId !== session) void follow(next.sessionId)
      })
    ]
    const observer = new ResizeObserver(fit)
    observer.observe(host.current!)
    view.current = { term, fit, start }
    void start()
    return () => {
      // The session stays: only its buttons end it.
      mounted = false
      stops.forEach((stop) => stop())
      observer.disconnect()
      term.dispose()
      view.current = null
    }
    // Theme and size are applied below without a new screen.
  }, [])

  useEffect(() => {
    if (!view.current) return
    view.current.term.options.theme = theme
    view.current.term.options.fontSize = fontSize
    view.current.fit()
  }, [theme, fontSize])

  const end = useCallback(async (again: boolean): Promise<void> => {
    setBusy(true)
    try {
      setStatus(await sidecarCmd.close())
      if (again) await view.current?.start()
    } catch (e) {
      report(again ? '세션을 다시 시작하지 못했습니다' : '세션을 닫지 못했습니다', e)
    } finally {
      setBusy(false)
    }
  }, [])

  const alive = status?.alive === true
  return (
    <section aria-label="CMD" className="flex min-h-0 min-w-0 flex-1 flex-col text-xs">
      <div className="flex min-h-8 min-w-0 shrink-0 items-center gap-1.5 border-b border-border px-2 text-2xs text-muted-foreground">
        {status ? <Badge variant="compactMuted" className="shrink-0" title={status.shell}>{SHELLS[status.shellKind]}</Badge> : null}
        <span className="min-w-0 flex-1 truncate" title={status?.cwd ?? undefined}>{status && !alive ? '세션 종료됨' : status?.cwd}</span>
        {run ? (
          <span role="status" title={run.command} className="flex max-w-[60%] min-w-0 items-center gap-1 rounded-md bg-accent px-1.5 py-0.5 text-accent-foreground">
            <LoaderCircle className="size-3 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            <span className="shrink-0 font-medium">AI 실행 중...</span>
            <code className="min-w-0 truncate">{run.command}</code>
          </span>
        ) : null}
        <IconButton label="세션 다시 시작" side="bottom" disabled={busy} onClick={() => void end(true)}><RotateCcw /></IconButton>
        <IconButton label="세션 닫기" side="bottom" disabled={busy || !alive} onClick={() => void end(false)}><X /></IconButton>
      </div>
      {approvals.length > 0 ? (
        <section aria-label="AI 명령 실행 승인" aria-live="polite" className="scrollbar-sleek max-h-[60%] shrink-0 overflow-y-auto border-b border-border p-2">
          <ul className="grid gap-2">{approvals.map((request) => <Approval key={request.requestId} request={request} />)}</ul>
        </section>
      ) : null}
      {error ? <ErrorNote retry={() => void view.current?.start()}>{error}</ErrorNote> : null}
      <div className="relative min-h-0 flex-1 overflow-hidden" style={{ background: theme.background }}>
        <div className="absolute inset-0 pt-2 pl-2"><div ref={host} className="size-full" data-terminal-id="cmd" /></div>
      </div>
    </section>
  )
}
