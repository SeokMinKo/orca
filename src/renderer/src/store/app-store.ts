import { create } from 'zustand'
import type { ActionResult } from '@/lib/action-results'
import type { SideChatQuote } from '@/lib/sideChat'
import {
  call,
  errorText,
  log,
  report,
  type AccessMode,
  type Agent,
  type Bot,
  type FileRequest,
  type Interruption,
  type Limit,
  type ModelTarget,
  type Repo,
  type SessionPerfSnapshot,
  type SidecarCmdPendingApproval,
  type SidecarViewContext,
  type StatusLineRun,
  type StatusLineState,
  type Theme,
  type ThreadKind,
  type ThreadUsage,
  type TurnOptions,
  type Worktree
} from '@/lib/ipc'
import { t } from '@/lib/i18n'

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
  sidecarOpen: boolean
  sidecarWidth: number
  /** A sidecar's id, or a built-in panel such as `:files`. */
  sidecarTab: string | null
  statusBar: boolean
  /** Seconds between two runs of the custom status line without an event; 0 is off. */
  statusLinePoll: number
  /** Show Prefill TPS metric in the default status bar (defaults to true). */
  showPrefillTps: boolean
  /** Show Decode TPS metric in the default status bar (defaults to true). */
  showDecodeTps: boolean
  /** Show Cache Hit amount & percentage in the default status bar (defaults to true). */
  showCacheHit: boolean
}

export const DEFAULT_SETTINGS: Settings = {
  theme: 'system',
  page: 'workspaces',
  tab: 'chat',
  workspace: null,
  agentId: null,
  mode: 'read',
  terminalFontSize: 13,
  sidebarWidth: 260,
  sidecarOpen: false,
  sidecarWidth: 340,
  sidecarTab: null,
  statusBar: true,
  statusLinePoll: 0,
  showPrefillTps: true,
  showDecodeTps: true,
  showCacheHit: true
}

export const MIN_STATUS_LINE_POLL = 5

export const DEFAULT_BROWSER_WIDTH = 640
export const MIN_BROWSER_WIDTH = 320
const BROWSER_WIDTH_KEY = 'orca-lite:browser-width'
/** The dock of the browser may take all but this much of the window, unlike the narrow panels. */
export const maxBrowserWidth = (): number => Math.max(560, window.innerWidth - MIN_BROWSER_WIDTH)

/** The chat last on screen, for the status bar. */
export type ActiveChat = {
  kind: ThreadKind
  scope: string
  threadId: number | null
  agentId: string
  mode: AccessMode
  fallback: { from: string; to: ModelTarget; category: string } | null
}
export type SettingsSection = 'appearance' | 'status' | 'agents' | 'accounts' | 'browser' | 'events' | 'computer' | 'diagnostics'

export type Dialog =
  | { kind: 'add-repo' }
  | { kind: 'add-worktree'; repo: Repo }
  | { kind: 'remove-worktree'; repo: Repo; tree: Worktree }
  | { kind: 'remove-repo'; repo: Repo }
  | null

/** What shows beside the chat. While the browser is open it goes next to its page, so that stays open. */
export type RailTab = ':navigator' | ':side-chat'
export const isRailTab = (tab: string | null | undefined): tab is RailTab => tab === ':navigator' || tab === ':side-chat'

type State = {
  settings: Settings
  /** What is docked beside the page of the built-in browser. */
  browserRail: 'page' | RailTab | null
  /** The browser fills the window; the sidebar and the page stay mounted, only hidden. */
  browserMaximized: boolean
  /** Its dock's width, apart from the width of the other panels. */
  browserWidth: number
  /** A page question takes the page along, until the user leaves it out. */
  browserPageContext: boolean
  /** A search result to show, until its chat has it on screen. */
  chatJump: { threadId: number; messageId: number; query: string; caseSensitive: boolean; tool: boolean } | null
  /** The search over all chats wants the caret. */
  chatSearchFocus: boolean
  /** A quote from the main chat asking to open the side chat with it attached. With a prompt it is asked at once. */
  sideChatQuote: { threadId: number; quote: SideChatQuote; prompt?: string; nonce: number } | null
  /** Text sent from the side chat to append into the main chat's composer (never auto-sent). */
  mainComposerInsert: { threadId: number; text: string; nonce: number } | null
  /** By chat: how browser actions ended that had stopped on the way. */
  actionResults: Record<number, ActionResult[]>
  dataDir: string
  version: string
  repos: Repo[] | null
  agents: Agent[] | null
  paletteOpen: boolean
  dialog: Dialog
  /** A file another panel asked the editor to open. */
  openFile: { path: string; line?: number; column?: number; workspace?: string } | null
  /** A file whose changes the command line asked to show. */
  openDiff: { workspace: string; path: string; staged: boolean } | null
  /** A terminal another panel started and wants shown. */
  openTerminal: number | null
  /** The worktree or bot that shall begin a new chat, and the worktree that shall open a terminal. */
  wantChat: string | null
  wantTerminal: string | null
  shortcutsOpen: boolean
  skillsSection: 'skills' | 'mcp'
  openChat: { workspace: string; id: number } | null
  showBot: { slug: string; view: 'chat' | 'items' | 'memory'; item?: number; document?: string } | null
  /** The bot on screen, while the page of bots shows one. */
  activeBot: string | null
  /** The bot last on screen. */
  shownBot: Bot | null
  chat: ActiveChat | null
  /** By chat, as last reported. */
  usage: Record<number, ThreadUsage | null>
  /** By chat, latest streaming or finalized throughput and cache-hit metrics. */
  perfMetrics: Record<number, SessionPerfSnapshot | null>
  /** Commands of agents that wait for a yes, oldest first. */
  cmdApprovals: SidecarCmdPendingApproval[]
  /** The command an agent runs in the terminal of the sidecar right now. */
  cmdRun: { requestId: string; command: string } | null
  /** By chat: what the agents of its latest turn do without. */
  limits: Record<number, Limit[]>
  statusLine: StatusLineState | null
  /** The latest finished run; a superseded one never gets here. */
  statusLineRun: StatusLineRun | null
  settingsSection: SettingsSection
  /** A question from a sidecar with what the user saw there, until the chat it is for sends it. */
  ask: { kind: ThreadKind; scope: string; prompt: string; context?: SidecarViewContext; approvedContext?: true } | null
  /** By chat of a bot: the agent and access picked there instead of the bot's own, until the app closes. */
  picks: Record<number, { agentId: string; mode: AccessMode }>
  /** Goes up with every turn begun here, for lists that show who is working. */
  chatRevision: number
  /** What was open in each worktree, so coming back shows it again. */
  shownFiles: Record<string, string>
  reconnected: { id: number; cwd: string; pid: number }[]
  quitting: boolean
  /** Replies an earlier run left unfinished, newest first. */
  interrupted: Interruption[]
  /** Of these, the ones being resumed or dismissed right now. */
  deciding: number[]
}

/** Null when this window never had one. */
export function keptBrowserWidth(): number | null {
  try {
    const kept = Number(localStorage.getItem(BROWSER_WIDTH_KEY))
    return kept >= MIN_BROWSER_WIDTH ? Math.round(kept) : null
  } catch (error) {
    log('warn', 'browser_width_unreadable', { reason: errorText(error) })
    return null
  }
}

export const useApp = create<State>(() => ({
  settings: DEFAULT_SETTINGS,
  browserRail: null,
  browserMaximized: false,
  browserWidth: keptBrowserWidth() ?? DEFAULT_BROWSER_WIDTH,
  browserPageContext: true,
  chatJump: null,
  chatSearchFocus: false,
  sideChatQuote: null,
  mainComposerInsert: null,
  actionResults: {},
  dataDir: '',
  version: '',
  repos: null,
  agents: null,
  paletteOpen: false,
  dialog: null,
  openFile: null,
  openDiff: null,
  openTerminal: null,
  wantChat: null,
  wantTerminal: null,
  shortcutsOpen: false,
  skillsSection: 'skills',
  openChat: null,
  showBot: null,
  activeBot: null,
  shownBot: null,
  chat: null,
  usage: {},
  perfMetrics: {},
  cmdApprovals: [],
  cmdRun: null,
  limits: {},
  statusLine: null,
  statusLineRun: null,
  settingsSection: 'appearance',
  ask: null,
  picks: {},
  chatRevision: 0,
  shownFiles: {},
  reconnected: [],
  quitting: false,
  interrupted: [],
  deciding: []
}))

const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(value as T) ? (value as T) : fallback

const clamp = (value: unknown, low: number, high: number, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.min(high, Math.max(low, Math.round(value)))
    : fallback

/** Off, or at least the lower limit, so a typo cannot start a program many times a second. */
export const pollSeconds = (value: unknown): number =>
  typeof value === 'number' && value > 0 ? clamp(value, MIN_STATUS_LINE_POLL, 3600, 0) : 0

/** Stored settings may come from another version, so every field is checked. */
export function readSettings(raw: Record<string, unknown>): Settings {
  const d = DEFAULT_SETTINGS
  return {
    theme: pick(raw.theme, ['system', 'light', 'dark'] as const, d.theme),
    page: pick(raw.page, PAGES, d.page),
    tab: pick(raw.tab, TABS, d.tab),
    workspace: typeof raw.workspace === 'string' ? raw.workspace : null,
    agentId: typeof raw.agentId === 'string' ? raw.agentId : null,
    // Full access belongs to one chat or bot; new chats never start with it.
    mode: pick(raw.mode, ['read', 'ask', 'edit'] as const, d.mode),
    terminalFontSize: clamp(raw.terminalFontSize, 9, 24, d.terminalFontSize),
    sidebarWidth: clamp(raw.sidebarWidth, 200, 420, d.sidebarWidth),
    sidecarOpen: raw.sidecarOpen === true,
    sidecarWidth: clamp(raw.sidecarWidth, 260, 560, d.sidecarWidth),
    sidecarTab: typeof raw.sidecarTab === 'string' ? raw.sidecarTab : null,
    statusBar: raw.statusBar !== false,
    statusLinePoll: pollSeconds(raw.statusLinePoll),
    showPrefillTps: raw.showPrefillTps !== false,
    showDecodeTps: raw.showDecodeTps !== false,
    showCacheHit: raw.showCacheHit !== false
  }
}

let saveTimer: ReturnType<typeof setTimeout> | undefined

export function updateSettings(patch: Partial<Settings>): void {
  useApp.setState(({ settings }) => ({ settings: readSettings({ ...settings, ...patch }) }))
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    call('settings_save', { settings: useApp.getState().settings }).catch((error) =>
      report(t('Could not save settings'), error)
    )
  }, 150)
}

export const turnBegan = (): void => useApp.setState(({ chatRevision }) => ({ chatRevision: chatRevision + 1 }))

export const goTo = (patch: Partial<Pick<Settings, 'page' | 'tab' | 'workspace'>>): void => {
  // Whoever goes to a page wants to see it.
  useApp.setState({ browserMaximized: false })
  updateSettings(patch)
}

export const browserShown = ({ sidecarOpen, sidecarTab }: Settings): boolean => sidecarOpen && sidecarTab === ':browser'

export const browserFills = ({ settings, browserMaximized }: Pick<State, 'settings' | 'browserMaximized'>): boolean =>
  browserMaximized && browserShown(settings)

export function setBrowserMaximized(browserMaximized: boolean): void {
  log('info', 'browser_maximized', { on: browserMaximized })
  useApp.setState({ browserMaximized })
}

export const toggleBrowserMaximized = (): void => setBrowserMaximized(!useApp.getState().browserMaximized)

export function setBrowserWidth(width: number): void {
  const browserWidth = clamp(width, MIN_BROWSER_WIDTH, maxBrowserWidth(), DEFAULT_BROWSER_WIDTH)
  useApp.setState({ browserWidth })
  try {
    localStorage.setItem(BROWSER_WIDTH_KEY, String(browserWidth))
  } catch (error) {
    log('warn', 'browser_width_not_saved', { reason: errorText(error) })
  }
}

/** After the browser was closed for good: what was beside its page takes the dock, else the dock closes. */
export function browserClosed(): void {
  const { settings, browserRail } = useApp.getState()
  useApp.setState({ browserRail: null, browserMaximized: false })
  if (browserShown(settings)) updateSettings(isRailTab(browserRail) ? { sidecarTab: browserRail } : { sidecarOpen: false, sidecarTab: null })
}

export const railShown = ({ settings, browserRail }: Pick<State, 'settings' | 'browserRail'>, tab: RailTab): boolean =>
  browserShown(settings) ? browserRail === tab : settings.sidecarOpen && settings.sidecarTab === tab

export function openRail(tab: RailTab): void {
  const state = useApp.getState()
  if (browserShown(state.settings)) useApp.setState({ browserRail: tab })
  else updateSettings({ sidecarOpen: true, sidecarTab: tab })
}

export function toggleRail(tab: RailTab): void {
  const state = useApp.getState()
  const shown = railShown(state, tab)
  if (browserShown(state.settings)) useApp.setState({ browserRail: shown ? null : tab })
  else updateSettings(shown ? { sidecarOpen: false } : { sidecarOpen: true, sidecarTab: tab })
}

export function askInSideChat(threadId: number, quote: SideChatQuote, prompt?: string): void {
  useApp.setState({ sideChatQuote: { threadId, quote, ...(prompt && { prompt }), nonce: Date.now() + Math.random() } })
  openRail(':side-chat')
}

export function insertIntoMainComposer(threadId: number, text: string): void {
  useApp.setState({ mainComposerInsert: { threadId, text, nonce: Date.now() + Math.random() } })
}

/** Where a chat works: its worktree, the workspace of its bot, or the home of a bot without one. */
export function chatFolder(kind: ThreadKind, scope: string): string {
  const { dataDir, shownBot } = useApp.getState()
  return kind === 'worktree' ? scope : (shownBot?.slug === scope && shownBot.workspace) || `${dataDir}/bots/${scope}`
}

export const openInEditor = (path: string, line?: number): void => {
  useApp.setState({ openFile: { path, line } })
  goTo({ page: 'workspaces', tab: 'files' })
}

/** Shows what `orca-lite file` asked for, in the worktree the file is in. */
export async function showFile({ kind, workspace, path, line, column, staged }: FileRequest): Promise<void> {
  if (!findWorktree(useApp.getState().repos, workspace)) {
    // Made a moment ago, perhaps by the command line itself.
    await refreshRepos()
  }
  if (!findWorktree(useApp.getState().repos, workspace)) {
    report(t('Could not show the file'), `${workspace} is not in the list of worktrees`)
    return
  }
  useApp.setState(kind === 'diff'
    ? { openDiff: { workspace, path, staged } }
    : { openFile: { workspace, path, line: line ?? undefined, column: column ?? undefined } })
  goTo({ page: 'workspaces', tab: kind === 'diff' ? 'changes' : 'files', workspace })
}

export const openBot = (slug: string, view: 'chat' | 'items'): void => {
  useApp.setState({ showBot: { slug, view } })
  goTo({ page: 'bots' })
}

/**
 * Brings the chat of the wanted bot, else of the open worktree, else of the bot on screen to the
 * front; that chat then sends the question.
 */
export function askInChat(wanted: string | null, prompt: string, view: Pick<TurnOptions, 'context' | 'includeContext'> = {}): void {
  const { repos, settings, activeBot } = useApp.getState()
  const worktree = findWorktree(repos, settings.workspace)?.tree.path
  const bot = wanted ?? (worktree ? null : activeBot)
  const scope = bot ?? worktree
  if (!scope) {
    report(t('Could not send this to a chat'), t('Open a worktree or choose a bot first'))
    return
  }
  const context = view.includeContext === false ? undefined : view.context
  if (view.includeContext && !context) {
    report(t('Could not send this to a chat'), t('What you saw in the sidecar did not come with the question'))
    return
  }
  useApp.setState({ ask: { kind: bot ? 'bot' : 'worktree', approvedContext: true, scope, prompt, context } })
  if (bot) {
    openBot(bot, 'chat')
  } else {
    goTo({ page: 'workspaces', tab: 'chat' })
  }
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
        report(t('Could not read your repositories'), error)
        useApp.setState(({ repos }) => ({ repos: repos ?? [] }))
      }
    } while (refreshAgain)
    refreshing = undefined
  })()
  return refreshing
}

let agentRun = 0

export async function refreshAgents(): Promise<void> {
  const run = ++agentRun
  try {
    const agents = await call<Agent[]>('agents_list')
    // Asking every CLI for its version takes a while; a slower, older answer counts for nothing.
    if (run === agentRun) useApp.setState({ agents })
  } catch (error) {
    if (run !== agentRun) return
    report(t('Could not look for agent CLIs'), error)
    useApp.setState(({ agents }) => ({ agents: agents ?? [] }))
  }
}

export const installedAgents = (agents: Agent[] | null): Agent[] =>
  (agents ?? []).filter((agent) => agent.path)

export function preferredAgent(agents: Agent[] | null, wanted: string | null): Agent | undefined {
  const installed = installedAgents(agents)
  return installed.find((agent) => agent.id === wanted) ?? installed[0]
}

/** `lists` is false for a window that shows neither repositories nor agents. */
export async function bootstrap(lists = true): Promise<void> {
  try {
    const boot = await call<{ settings: Record<string, unknown>; dataDir: string; version: string }>(
      'bootstrap'
    )
    const settings = readSettings(boot.settings)
    useApp.setState({
      settings,
      dataDir: boot.dataDir,
      version: boot.version
    })
  } catch (error) {
    log('error', 'bootstrap_failed', { reason: errorText(error) })
    throw error
  }
  if (lists) {
    void refreshRepos()
    void refreshAgents()
  }
}
