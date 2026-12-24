import { create } from 'zustand'
import {
  call,
  errorText,
  log,
  report,
  type AccessMode,
  type Agent,
  type Repo,
  type Theme,
  type Worktree
} from '@/lib/ipc'

export const PAGES = ['workspaces', 'bots', 'skills', 'settings'] as const
export const TABS = ['chat', 'terminal', 'files', 'changes'] as const
export type Page = (typeof PAGES)[number]
export type Tab = (typeof TABS)[number]

export type Settings = {
  theme: Theme
  page: Page
  tab: Tab
  workspace: string | null
  agentId: string | null
  mode: AccessMode
  terminalFontSize: number
  sidebarWidth: number
}

export const DEFAULT_SETTINGS: Settings = {
  theme: 'system',
  page: 'workspaces',
  tab: 'chat',
  workspace: null,
  agentId: null,
  mode: 'read',
  terminalFontSize: 13,
  sidebarWidth: 260
}

export type Dialog =
  | { kind: 'add-repo' }
  | { kind: 'add-worktree'; repo: Repo }
  | { kind: 'remove-worktree'; repo: Repo; tree: Worktree }
  | { kind: 'remove-repo'; repo: Repo }
  | null

type State = {
  settings: Settings
  dataDir: string
  version: string
  repos: Repo[] | null
  agents: Agent[] | null
  paletteOpen: boolean
  dialog: Dialog
  /** A file another panel asked the editor to open. */
  openFile: { path: string; line?: number } | null
  /** A terminal another panel started and wants shown. */
  openTerminal: number | null
  openChat: { workspace: string; id: number } | null
  reconnected: { id: number; cwd: string; pid: number }[]
  quitting: boolean
}

export const useApp = create<State>(() => ({
  settings: DEFAULT_SETTINGS,
  dataDir: '',
  version: '',
  repos: null,
  agents: null,
  paletteOpen: false,
  dialog: null,
  openFile: null,
  openTerminal: null,
  openChat: null,
  reconnected: [],
  quitting: false
}))

const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(value as T) ? (value as T) : fallback

const clamp = (value: unknown, low: number, high: number, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.min(high, Math.max(low, Math.round(value)))
    : fallback

/** Stored settings may come from another version, so every field is checked. */
export function readSettings(raw: Record<string, unknown>): Settings {
  const d = DEFAULT_SETTINGS
  return {
    theme: pick(raw.theme, ['system', 'light', 'dark'] as const, d.theme),
    page: pick(raw.page, PAGES, d.page),
    tab: pick(raw.tab, TABS, d.tab),
    workspace: typeof raw.workspace === 'string' ? raw.workspace : null,
    agentId: typeof raw.agentId === 'string' ? raw.agentId : null,
    mode: pick(raw.mode, ['read', 'ask', 'edit'] as const, d.mode),
    terminalFontSize: clamp(raw.terminalFontSize, 9, 24, d.terminalFontSize),
    sidebarWidth: clamp(raw.sidebarWidth, 200, 420, d.sidebarWidth)
  }
}

let saveTimer: ReturnType<typeof setTimeout> | undefined

export function updateSettings(patch: Partial<Settings>): void {
  useApp.setState(({ settings }) => ({ settings: readSettings({ ...settings, ...patch }) }))
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    call('settings_save', { settings: useApp.getState().settings }).catch((error) =>
      report('Could not save settings', error)
    )
  }, 150)
}

export const goTo = (patch: Partial<Pick<Settings, 'page' | 'tab' | 'workspace'>>): void =>
  updateSettings(patch)

export const openInEditor = (path: string, line?: number): void => {
  useApp.setState({ openFile: { path, line } })
  goTo({ page: 'workspaces', tab: 'files' })
}

export const allWorktrees = (repos: Repo[] | null): { repo: Repo; tree: Worktree }[] =>
  (repos ?? []).flatMap((repo) => repo.worktrees.map((tree) => ({ repo, tree })))

export const findWorktree = (
  repos: Repo[] | null,
  path: string | null
): { repo: Repo; tree: Worktree } | undefined =>
  allWorktrees(repos).find(({ tree }) => tree.path === path && !tree.prunable)

let refreshing: Promise<void> | undefined
let refreshAgain = false

/** Overlapping calls share one run, plus one more so the last change is always seen. */
export function refreshRepos(): Promise<void> {
  if (refreshing) {
    refreshAgain = true
    return refreshing
  }
  refreshing = (async () => {
    do {
      refreshAgain = false
      try {
        useApp.setState({ repos: await call<Repo[]>('repos_list') })
      } catch (error) {
        report('Could not read your repositories', error)
        useApp.setState(({ repos }) => ({ repos: repos ?? [] }))
      }
    } while (refreshAgain)
    refreshing = undefined
  })()
  return refreshing
}

export async function refreshAgents(): Promise<void> {
  try {
    useApp.setState({ agents: await call<Agent[]>('agents_list') })
  } catch (error) {
    report('Could not look for agent CLIs', error)
    useApp.setState(({ agents }) => ({ agents: agents ?? [] }))
  }
}

export const installedAgents = (agents: Agent[] | null): Agent[] =>
  (agents ?? []).filter((agent) => agent.path)

export function preferredAgent(agents: Agent[] | null, wanted: string | null): Agent | undefined {
  const installed = installedAgents(agents)
  return installed.find((agent) => agent.id === wanted) ?? installed[0]
}

export async function bootstrap(): Promise<void> {
  try {
    const boot = await call<{ settings: Record<string, unknown>; dataDir: string; version: string }>(
      'bootstrap'
    )
    useApp.setState({
      settings: readSettings(boot.settings),
      dataDir: boot.dataDir,
      version: boot.version
    })
  } catch (error) {
    log('error', 'bootstrap_failed', { reason: errorText(error) })
    throw error
  }
  void refreshRepos()
  void refreshAgents()
}
