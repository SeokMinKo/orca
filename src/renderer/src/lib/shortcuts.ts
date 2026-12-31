import { allWorktrees, goTo, toggleRail, updateSettings, useApp } from '@/store/app-store'
import { isMac, isPrimaryMod, isShortcutKey } from './keyboard/shortcut-platform'
import { t } from './i18n'

type Shortcut = {
  keys: string
  label: string
  match: (event: KeyboardEvent) => boolean
  run: () => void
  /** Shells and editors use this key themselves, so a terminal keeps it. Not on a Mac, where the app has a key of its own. */
  shell?: boolean
}

const letter = (key: string, shift = false) => (event: KeyboardEvent): boolean => event.shiftKey === shift && isShortcutKey(event, key)
const code = (name: string, shift = false) => (event: KeyboardEvent): boolean => event.shiftKey === shift && event.code === name
const togglePalette = (): void => useApp.setState(({ paletteOpen }) => ({ paletteOpen: !paletteOpen }))

/** The worktree before or after the open one, in the order of the sidebar. */
export function stepWorktree(step: 1 | -1): void {
  const { repos, settings } = useApp.getState()
  const trees = allWorktrees(repos).filter(({ tree }) => !tree.prunable)
  if (trees.length === 0) return
  const at = trees.findIndex(({ tree }) => tree.path === settings.workspace)
  goTo({ page: 'workspaces', workspace: trees[(at + step + trees.length) % trees.length].tree.path })
}

function newChat(): void {
  const { settings, activeBot } = useApp.getState()
  const scope = settings.page === 'bots' ? activeBot : settings.workspace
  if (!scope) return
  if (settings.page !== 'bots') goTo({ page: 'workspaces', tab: 'chat' })
  useApp.setState({ wantChat: scope })
}

function newTerminal(): void {
  const { workspace } = useApp.getState().settings
  if (!workspace) return
  goTo({ page: 'workspaces', tab: 'terminal' })
  useApp.setState({ wantTerminal: workspace })
}

const tabKey = (n: number) => (event: KeyboardEvent): boolean => !event.shiftKey && event.key === String(n)

export const SHORTCUTS: Shortcut[] = [
  { keys: 'CmdOrCtrl+Shift+KeyP', label: t('Search and commands'), match: letter('p', true), run: togglePalette },
  { keys: 'CmdOrCtrl+KeyP', label: t('Search and commands'), match: letter('p'), run: togglePalette, shell: true },
  { keys: 'CmdOrCtrl+KeyK', label: t('Search and commands'), match: letter('k'), run: togglePalette, shell: true },
  { keys: 'CmdOrCtrl+Shift+KeyN', label: t('New chat'), match: letter('n', true), run: newChat },
  { keys: 'CmdOrCtrl+Shift+KeyT', label: t('New terminal'), match: letter('t', true), run: newTerminal },
  { keys: 'CmdOrCtrl+Shift+]', label: t('Next worktree'), match: code('BracketRight', true), run: () => stepWorktree(1) },
  { keys: 'CmdOrCtrl+Shift+[', label: t('Previous worktree'), match: code('BracketLeft', true), run: () => stepWorktree(-1) },
  { keys: 'CmdOrCtrl+1', label: t('Chat'), match: tabKey(1), run: () => goTo({ page: 'workspaces', tab: 'chat' }) },
  { keys: 'CmdOrCtrl+2', label: t('Terminal'), match: tabKey(2), run: () => goTo({ page: 'workspaces', tab: 'terminal' }) },
  { keys: 'CmdOrCtrl+3', label: t('Files'), match: tabKey(3), run: () => goTo({ page: 'workspaces', tab: 'files' }) },
  { keys: 'CmdOrCtrl+4', label: t('Changes'), match: tabKey(4), run: () => goTo({ page: 'workspaces', tab: 'changes' }) },
  { keys: 'CmdOrCtrl+Shift+KeyF', label: t('Search all chats'), match: letter('f', true), run: () => useApp.setState({ chatSearchFocus: true }) },
  { keys: 'CmdOrCtrl+Shift+KeyO', label: t('Chat outline'), match: letter('o', true), run: () => toggleRail(':navigator') },
  { keys: 'CmdOrCtrl+.', label: t('Side chat'), match: (event) => !event.shiftKey && (event.key === '.' || event.code === 'Period'), run: () => toggleRail(':side-chat') },
  { keys: 'CmdOrCtrl+Shift+KeyS', label: t('Side chat'), match: letter('s', true), run: () => toggleRail(':side-chat') },
  { keys: 'CmdOrCtrl+\\', label: t('Toggle sidecar'), match: (event) => !event.shiftKey && (event.key === '\\' || event.code === 'Backslash'), shell: true,
    run: () => updateSettings({ sidecarOpen: !useApp.getState().settings.sidecarOpen }) },
  { keys: 'CmdOrCtrl+,', label: t('Settings'), match: (event) => !event.shiftKey && event.key === ',', run: () => goTo({ page: 'settings' }) },
  { keys: 'CmdOrCtrl+/', label: t('Keyboard shortcuts'), match: code('Slash'), run: () => useApp.setState({ shortcutsOpen: true }), shell: true },
  { keys: 'CmdOrCtrl+KeyQ', label: t('Quit'), match: letter('q'), run: () => useApp.setState({ quitting: true }), shell: true }
]

/** Keys that belong to one part of the window, only for the list. */
export const LOCAL_KEYS: { keys: string; label: string }[] = [
  { keys: 'Enter', label: t('Send, or wait for the running reply') },
  { keys: 'CmdOrCtrl+Enter', label: t('Steer the running reply now') },
  { keys: 'Shift+Enter', label: t('New line') },
  { keys: 'CmdOrCtrl+KeyF', label: t('Find in this chat or file') },
  { keys: 'CmdOrCtrl+KeyS', label: t('Save the open file') },
  { keys: 'CmdOrCtrl+Shift+KeyF', label: t('Find in the terminal, while it has the focus') }
]

export function onShortcut(event: KeyboardEvent): void {
  if (!isPrimaryMod(event) || event.altKey) return
  const found = SHORTCUTS.find(({ match }) => match(event))
  const inTerminal = event.target instanceof Element && !!event.target.closest('.xterm')
  if (!found || inTerminal && (found.shell && !isMac() || letter('f', true)(event))) return
  found.run()
  event.preventDefault()
  event.stopPropagation()
}
