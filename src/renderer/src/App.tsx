import { useEffect } from 'react'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { on } from '@/lib/ipc'
import { goTo, refreshRepos, useApp } from '@/store/app-store'
import { BotsPage } from './components/bots/BotsPage'
import { CommandPalette } from './components/shell/CommandPalette'
import { RepoDialogs } from './components/sidebar/RepoDialogs'
import { SettingsPage } from './components/settings/SettingsPage'
import { SkillsPage } from './components/skills/SkillsPage'
import { TAB_LABELS } from './components/workspace/tab-labels'
import { WorkspacePage } from './components/workspace/WorkspacePage'

function onShortcut(event: KeyboardEvent): void {
  if (!event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
    return
  }
  const key = event.key.toLowerCase()
  const tab = TAB_LABELS[Number(key) - 1]
  if (key === 'k' || key === 'p') {
    useApp.setState(({ paletteOpen }) => ({ paletteOpen: !paletteOpen }))
  } else if (key === ',') {
    goTo({ page: 'settings' })
  } else if (tab) {
    goTo({ page: 'workspaces', tab: tab.tab })
  } else {
    return
  }
  event.preventDefault()
  event.stopPropagation()
}

export function App({ onReady }: { onReady?: () => void }) {
  const page = useApp((state) => state.settings.page)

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
      {page === 'workspaces' ? <WorkspacePage /> : null}
      {page === 'bots' ? <BotsPage /> : null}
      {page === 'skills' ? <SkillsPage /> : null}
      {page === 'settings' ? <SettingsPage /> : null}
      <CommandPalette />
      <RepoDialogs />
      <Toaster />
    </TooltipProvider>
  )
}
