import './assets/main.css'
import { Fragment, lazy, Suspense, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { FormDialog } from './components/shell/common'
import { Button } from './components/ui/button'
import { call, on, report, type TerminalInfo } from '@/lib/ipc'
import { useActionResults } from '@/lib/action-results'
import { useChatQueue } from '@/lib/chat-queue'
import { loadChatStates, useChatStateEvents, useChatStates } from '@/lib/chat-states'
import { useInterrupted } from '@/lib/interrupted'
import { formatShortcut, isMac } from '@/lib/keyboard/shortcut-platform'
import { LOCAL_KEYS, onShortcut, SHORTCUTS } from '@/lib/shortcuts'
import { useSidecarCmdEvents } from '@/lib/use-sidecar-cmd'
import { useAgentReports, useStatusLine } from '@/lib/status-line'
import { receiveHandoff } from '@/lib/chat-handoff'
import { askInChat, browserClosed, browserShown, refreshRepos, showFile, updateSettings, useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { WorkspacePage } from './components/workspace/WorkspacePage'

const BotsPage = lazy(() => import('./components/bots/BotsPage').then(({ BotsPage }) => ({ default: BotsPage })))
const CommandPalette = lazy(() => import('./components/shell/CommandPalette').then(({ CommandPalette }) => ({ default: CommandPalette })))
const RepoDialogs = lazy(() => import('./components/sidebar/RepoDialogs').then(({ RepoDialogs }) => ({ default: RepoDialogs })))
const SettingsPage = lazy(() => import('./components/settings/SettingsPage').then(({ SettingsPage }) => ({ default: SettingsPage })))
const SkillsPage = lazy(() => import('./components/skills/SkillsPage').then(({ SkillsPage }) => ({ default: SkillsPage })))

function ShortcutsDialog() {
  const close = () => useApp.setState({ shortcutsOpen: false })
  return (
    <FormDialog title={t('Keyboard shortcuts')} submit={t('Close')} onClose={close} onSubmit={close}
      description={isMac() ? undefined : t('A terminal keeps Ctrl+P, Ctrl+K, Ctrl+Q, Ctrl+\\ and Ctrl+/ for its programs. Ctrl+Shift+P works there too.')}>
      <dl className="scrollbar-sleek grid max-h-[60vh] grid-cols-[auto_1fr] items-center gap-x-4 gap-y-1.5 overflow-y-auto text-xs">
        {[...SHORTCUTS, ...LOCAL_KEYS].map(({ keys, label }) => (
          <Fragment key={keys + label}>
            <dt><kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-2xs">{formatShortcut(keys)}</kbd></dt>
            <dd>{label}</dd>
          </Fragment>
        ))}
      </dl>
    </FormDialog>
  )
}

function QuitDialog() {
  const [busy, setBusy] = useState(false)
  const replying = useChatStates((state) => state.chats).filter((chat) => chat.status === 'running')
  useEffect(() => void loadChatStates(), [])
  const close = () => useApp.setState({ quitting: false })
  const quit = async (terminate: boolean) => {
    setBusy(true)
    try {
      await call('settings_save', { settings: useApp.getState().settings })
      await (terminate ? call('shutdown_daemon') : call('detach_daemon'))
      close()
    } catch (e) {
      setBusy(false)
      report(t('Could not quit'), e)
    }
  }
  return (
    <FormDialog title={t('Quit OrcaLite?')} busy={busy} onClose={close}
      description={t('Keep terminal sessions and scheduled work available after closing, or stop the daemon and every running terminal and worker.')}
      submit={t('Keep sessions running')} onSubmit={() => void quit(false)}>
      {replying.length > 0 ? (
        <div role="alert" className="grid gap-1 rounded-lg border bg-muted p-3 text-xs">
          <strong className="text-status-warning-text">{t`Chat replies still running: ${replying.length}`}</strong>
          <p>{t('Both choices end them. You can resume them after the next start.')}</p>
          <ul className="text-muted-foreground">{replying.map((chat) => <li key={chat.threadId} className="truncate">{chat.title}</li>)}</ul>
        </div>
      ) : null}
      <Button type="button" variant="destructive" disabled={busy} onClick={() => void quit(true)}>
        {t('Terminate all sessions')}
      </Button>
    </FormDialog>
  )
}

export function App({ onReady }: { onReady?: () => void }) {
  const page = useApp((state) => state.settings.page)

  const paletteOpen = useApp((state) => state.paletteOpen)
  const dialogOpen = useApp((state) => state.dialog !== null)
  const quitting = useApp((state) => state.quitting)
  const shortcutsOpen = useApp((state) => state.shortcutsOpen)
  useEffect(() => {
    const stop = on('app://quit', () => useApp.setState({ quitting: true }))
    let active = true
    let pending: Set<number> | undefined = new Set()
    const exited = on('pty://exit', ({ id }) => {
      pending?.add(id)
      useApp.setState((state) => ({ reconnected: state.reconnected.filter((item) => item.id !== id) }))
    })
    void call<TerminalInfo[]>('pty_list').then((items) => {
      if (active) useApp.setState({ reconnected: items.filter((item) => !item.exit && !pending?.has(item.id)) })
    }).catch((e) => report(t('Could not reconnect to terminals'), e)).finally(() => { pending = undefined })
    const asked = on('sidecar://ask-bot', ({ bot, prompt, context, includeContext }) =>
      receiveHandoff(prompt, () => askInChat(bot, prompt, { context, includeContext })))
    let browserOpen = false
    const showBrowser = () => {
      const { sidecarOpen, sidecarTab } = useApp.getState().settings
      if (!sidecarOpen || sidecarTab !== ':browser') {
        updateSettings({ sidecarOpen: true, sidecarTab: ':browser' })
      }
    }
    const browserState = on('browser:state', ({ open }) => {
      if (!active || browserOpen === open) return
      browserOpen = open
      if (open) showBrowser()
      else browserClosed()
    })
    const browserRevealed = on('browser:reveal', () => {
      if (active) showBrowser()
    })
    // The browser itself says so while it is on screen.
    const downloaded = on('browser:download-finished', (event) => {
      if (browserShown(useApp.getState().settings) || event.status === 'cancelled') return
      if (event.status === 'completed') toast.success(`${event.filename} 저장됨`, { description: event.path ?? undefined })
      else toast.error(`${event.filename} 다운로드 실패`, { description: event.error ?? undefined })
    })
    const shown = on('file://request', (request) => void showFile(request))
    return () => { active = false; stop(); exited(); asked(); browserState(); browserRevealed(); downloaded(); shown() }
  }, [])
  useAgentReports()
  useStatusLine()
  useInterrupted()
  useChatQueue()
  useChatStateEvents()
  useActionResults()
  useSidecarCmdEvents()
  useEffect(() => onReady?.(), [onReady])
  useEffect(() => {
    // Capture, so the terminal and the editor do not see these first.
    window.addEventListener('keydown', onShortcut, { capture: true })
    return () => window.removeEventListener('keydown', onShortcut, { capture: true })
  }, [])
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = on('fs://changed', () => {
      timer ??= setTimeout(() => {
        timer = undefined
        void refreshRepos()
      }, 500)
    })
    // Other worktrees are not watched, so look again when the user comes back.
    const onFocus = (): void => void refreshRepos()
    window.addEventListener('focus', onFocus)
    return () => {
      stop()
      clearTimeout(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [])

  return (
    <TooltipProvider>
      <Suspense fallback={<p role="status" className="p-3 text-sm text-muted-foreground">{t('Loading page…')}</p>}>
        {page === 'workspaces' ? <WorkspacePage /> : null}
        {page === 'bots' ? <BotsPage /> : null}
        {page === 'skills' ? <SkillsPage /> : null}
        {page === 'settings' ? <SettingsPage /> : null}
      </Suspense>
      <Suspense fallback={null}>
        {paletteOpen && <CommandPalette />}
        {dialogOpen && <RepoDialogs />}
      </Suspense>
      {quitting && <QuitDialog />}
      {shortcutsOpen && <ShortcutsDialog />}
      <Toaster />
    </TooltipProvider>
  )
}
