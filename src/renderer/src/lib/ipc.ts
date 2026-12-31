import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

export type Theme = 'system' | 'light' | 'dark'
/** `full` has no sandbox and asks nothing, so the user agrees to it each time and it is never a default. */
export type AccessMode = 'read' | 'ask' | 'edit' | 'full'

export type Worktree = {
  path: string
  head: string
  branch: string | null
  isMain: boolean
  locked: boolean
  prunable: boolean
  changes: number
  ahead: number
  behind: number
  baseRef: string | null
  error: string | null
}
export type Repo = {
  id: number
  path: string
  name: string
  worktrees: Worktree[]
  error: string | null
}
export type FileChange = {
  path: string
  originalPath: string | null
  index: string
  worktree: string
}
export type GitStatus = {
  branch: string | null
  upstream: string | null
  ahead: number
  behind: number
  merging?: boolean
  files: FileChange[]
}
export type Commit = {
  hash: string
  short: string
  author: string
  timestamp: number
  subject: string
}
export type Entry = { name: string; path: string; isDir: boolean }
export type FileContent = {
  path: string
  content: string | null
  reason: string | null
  version: string
}
export type Draft = { path: string; content: string; version: string }
export type SearchMatch = { path: string; line: number; before: string; hit: string; after: string }
export type SearchResult = {
  matches: SearchMatch[]
  truncated: boolean
  filesSearched: number
  elapsedMs: number
}
export type Exit = { code: number; signal: number | null }
export type TerminalInfo = {
  id: number
  pid: number
  cwd: string
  title: string
  cols: number
  rows: number
  exit: Exit | null
}
export type Agent = {
  id: string
  name: string
  command: string
  args: string[]
  path: string | null
  version: string | null
  custom: boolean
  mcp: McpSupport
  /** Why it cannot be started as it is set up, although it is installed. */
  error?: string
}
/** What a CLI can be told about MCP servers for one session. */
export type McpSupport = { stdio: boolean; http: boolean; sse: boolean; allowTools: boolean }
/** Whether prefill TPS came from an exact server timing or from client TTFT. */
export type PrefillTpsSource = 'exact' | 'ttft_estimate'
/** Honest per-turn throughput and cache-hit metrics. Null means unavailable (render as `—`). */
export type TurnPerfMetrics = {
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheCreationTokens: number | null
  totalPromptTokens: number | null
  cacheHitPct: number | null
  ttftMs: number | null
  prefillMs: number | null
  prefillTps: number | null
  prefillTpsSource: PrefillTpsSource | null
  decodeMs: number | null
  decodeTps: number | null
  totalDurationMs: number | null
  streaming: boolean
}
/** Live or persisted performance snapshot for one chat thread. */
export type SessionPerfSnapshot = {
  threadId: number
  messageId: number
  agentId: string | null
  model: string | null
  status: string
  metrics: TurnPerfMetrics
  updatedAt: number
}
/** Result of safely revealing a selected path or fallback directory in the host file manager. */
export type RevealResult = {
  ok: boolean
  blocked: boolean
  reason: string | null
  openedPath: string | null
  revealedFile: boolean
  fallbackUsed: boolean
  dryRun: boolean
}
export type ShellKind = 'pwsh' | 'powershell' | 'zsh' | 'bash' | 'sh'
export type PasteResult = {
  text: string
  stripped: boolean
  truncated: boolean
  writtenBytes: number
}
export type SidecarCmdPendingApproval = {
  requestId: string
  command: string
  cwd: string
  shellKind: ShellKind
  reason: string | null
  accessMode: AccessMode
  dangerous: boolean
  dangerReasons: string[]
  outOfWorkspace: boolean
  createdAt: number
}
export type SidecarCmdStatus = {
  open: boolean
  alive: boolean
  sessionId: number | null
  pid: number | null
  cwd: string | null
  shell: string
  shellKind: ShellKind
  cols: number
  rows: number
  busy: boolean
  pendingApprovals: SidecarCmdPendingApproval[]
}
export type SidecarCmdScrollback = {
  sessionId: number | null
  alive: boolean
  data: string
  seq: number
  cols: number
  rows: number
}
export type SidecarCmdExecStatus =
  | 'completed'
  | 'permission_denied'
  | 'rejected'
  | 'approval_timeout'
  | 'timed_out'
  | 'error'
export type SidecarCmdExecResult = {
  status: SidecarCmdExecStatus
  requestId: string
  accessMode: AccessMode
  shellKind: ShellKind
  cwd: string
  exitCode: number | null
  output: string
  truncated: boolean
  timedOut: boolean
  durationMs: number
  dangerous: boolean
  approvalRequired: boolean
  error: string | null
}
export type SidecarCmdActivityEvent = {
  sessionId: number | null
  kind: 'exec_started' | 'exec_completed' | 'exec_timed_out'
  requestId: string
  command: string
  cwd: string
  shellKind: ShellKind
  accessMode: AccessMode
  exitCode?: number | null
  durationMs?: number
  status?: SidecarCmdExecStatus
}
/** What a CLI reported. Null is a number nobody gave, never a guess. */
export type Usage = {
  agentId: string | null
  model: string | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  contextTokens: number | null
  contextWindow: number | null
  contextPercent: number | null
  costUsd: number | null
  serverPrefillMs?: number | null
  serverDecodeMs?: number | null
  perf?: TurnPerfMetrics | null
}
export type ThreadUsage = Pick<Usage, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'costUsd'> & {
  /** The latest reply that reported anything. */
  last: Usage
  replies: number
  repliesWithCost: number
}
/** Something the agent of a turn does without. */
export type Limit = {
  code: 'mcp_config_invalid' | 'no_sandbox' | 'session_mcp_unsupported' | 'transport_unsupported' | 'tools_disabled'
    | 'allow_tools_unsupported' | 'server_missing'
  agentId: string
  server: string | null
  transport: string | null
  message: string
}
export type ThreadKind = 'worktree' | 'bot'
export type Thread = {
  fenced?: boolean
  id: number
  kind: ThreadKind
  scope: string
  title: string
  agentId: string
  mode: AccessMode
  /** Chosen in this chat; null follows the bot and then the agent's default. */
  model?: string | null
  effort?: string | null
  sessionRef: string | null
  updatedAt: number
  usage?: ThreadUsage | null
}
export type BotSidebarThread = Thread & {
  createdAt: number
  lastReplyAt: number | null
  running: boolean
}
export type Message = {
  id: number
  threadId: number
  role: 'user' | 'assistant'
  content: string
  tools: string[]
  toolCalls?: { id: string; name: string; target: string; output?: string; durationMs?: number; startedAt?: number; status: string }[]
  /** How the reply came about: how long each text is, and what was done in between. */
  progress?: ({ text: number } | { tool: string } | { thinking: string; at: number; ms?: number })[]
  sessionId?: string | null
  decided?: boolean
  permissionMode?: AccessMode | null
  status: 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted'
  error: string | null
  durationMs: number | null
  createdAt: number
  fallback?: FallbackTrace | null
  usage?: Usage | null
}
/** An agent with the model and effort it should use; null leaves the CLI's own default. */
export type ModelTarget = { agentId: string; model?: string | null; effort?: string | null }
export type Effort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
/** An agent's defaults, and what its CLI takes. Without `supportsEffort` an effort is left out. */
export type AgentSettings = {
  agentId: string
  name: string
  custom: boolean
  supportsEffort: boolean
  supportedEfforts: { value: Effort; description: string }[]
  modelArgument: string
  effortArgument: string | null
  model: string | null
  effort: Effort | null
}
export type SkillScope = 'global' | 'user' | 'bot' | 'workspace'
export type SkillExecution =
  | { kind: 'prompt_markdown'; path: string }
  /** `vaultRefs` are `vault://<id>`, never a login itself. */
  | { kind: 'browser_action'; recordingId: string; stepsRef: string; allowedOrigins: string[]; vaultRefs: string[] }
export type UnifiedSkill = {
  id: string
  /** What is typed after `@`. */
  name: string
  displayName: string
  description: string
  source: 'bot' | 'workspace' | 'browser_action' | 'skill_md' | 'shared' | 'builtin'
  scope: SkillScope
  scopeId: string | null
  readonly: boolean
  enabled: boolean
  path: string | null
  execution: SkillExecution
  createdAt: number | null
  updatedAt: number | null
}
/** With `id` the next version of that skill. */
export type SkillInput = Pick<UnifiedSkill, 'name' | 'description' | 'scope'> & {
  id?: string
  displayName?: string
  scopeId?: string
  execution: Extract<SkillExecution, { kind: 'browser_action' }>
}
/** What the user sees in the sidecar. A plugin needs only its `sidecarId`; the core reads what it shows. */
export type SidecarViewContext = {
  kind: 'file' | 'diff' | 'terminal' | 'browser' | 'plugin' | 'preview' | 'card' | 'other'
  title?: string | null
  label?: string | null
  path?: string | null
  language?: string | null
  startLine?: number | null
  endLine?: number | null
  terminalId?: number | null
  cwd?: string | null
  url?: string | null
  sidecarId?: string | null
  metadata?: unknown
  content?: string | null
  pinComments?: string[]
  truncated?: boolean
}
export type SidecarContextPreview = {
  kind: SidecarViewContext['kind']; label: string; text: string; chars: number; truncated: boolean; redacted: boolean
}
export type SteerTarget = { replyId: number; turn: string }
export type WaitingRequest = {
  key: string
  message: string
  stage: 'waiting' | 'starting' | 'steering' | 'failed' | 'review' | 'settingsChanged'
  note: string | null
}
export type ChatQueue = { target: SteerTarget | null; entries: WaitingRequest[] }

/** What the composer adds to one message. `agentId` and `mode` are for a bot's chat, for this message only. */
export type TurnOptions = {
  agentId?: string
  mode?: AccessMode
  /** Ids of `UnifiedSkill`; an unknown one refuses the message. */
  skills?: string[]
  context?: SidecarViewContext
  includeContext?: boolean
}
export type FallbackTrace = {
  fellBack: boolean
  primary: ModelTarget
  /** Null when no agent answered. */
  actual: ModelTarget | null
  category: string
  attempts: (ModelTarget & { category: string; error: string; remainingMs?: number; reason?: string })[]
  /** What the agent that took over had to do without. */
  limits?: Limit[]
}
export type SkillPolicy = { mode: 'inherit' | 'allowlist'; allow?: string[]; overrides?: Record<string, boolean> }
export type McpRule = { enabled?: boolean; allowTools?: boolean }
/** Names servers only. How to start one, and its secrets, stay in the app's MCP list. */
export type McpPolicy = { inherit: boolean; servers?: Record<string, McpRule> }
export type BotMeta = ModelTarget & {
  name: string
  description: string
  mode: AccessMode
  fallbackModels?: ModelTarget[]
  skills?: SkillPolicy
  mcp?: McpPolicy
}
/** `workspace` is null while the bot works in its own folder. */
export type Bot = BotMeta & { slug: string; soul: string; memory: string; workspace?: string | null }
export type BotSkills = { bot: string; policy: SkillPolicy; skills: Omit<Skill, 'content' | 'assets'>[] }
export type BotMcp = {
  bot: string
  agentId: string
  policy: McpPolicy
  servers: { name: string; transport: string; appEnabled: boolean; enabled: boolean; allowTools: boolean; rule: McpRule | null }[]
  /** Servers the bot names that no longer exist. */
  missing: string[]
}
export type StatusLineConfig = { command: string; shell: 'system' | 'powershell' | 'direct'; args: string[]; timeoutMs: number }
export type StatusLineState = { config: StatusLineConfig | null; sha256: string | null; approved: boolean }
export type StatusLineRun = {
  approved: boolean
  stdout: string
  stderr: string
  exitCode: number | null
  timedOut: boolean
  truncated: boolean
  superseded: boolean
  durationMs: number
  error: string | null
}
export type ItemStatus = 'planned' | 'in_progress' | 'waiting' | 'needs_you' | 'done' | 'cancelled'
export type BotItem = {
  id: number
  bot: string
  title: string
  detail: string
  status: ItemStatus
  ask?: string | null
  askOptions?: string[]
  updatedAt: number
  comments: { id: number; author: string; body: string; createdAt: number }[]
}
export type Handoff = {
  id: number
  fromBot: string
  toBot: string
  title: string
  body: string
  itemId: number | null
  itemStatus: ItemStatus | null
  createdAt: number
}
export type Skill = {
  name: string
  description: string
  path: string
  content: string
  source: 'local' | 'builtin' | 'project' | 'bot' | 'shared'
  assets?: string[]
  enabled: boolean
}
export type McpServer = {
  type?: 'stdio' | 'http' | 'sse'
  url?: string
  headers?: Record<string, string>
  name: string
  command: string
  args: string[]
  env: Record<string, string>
  enabled: boolean
  allowTools?: boolean
}
export type McpStatus = McpServer & { path: string | null }
export type ProcessMemory = { pid: number; name: string; rssBytes: number; footprintBytes: number }
export type LogLine = { ts: number; level: string; event: string; data: unknown }
export type Diagnostics = {
  coldStartMs: number
  processes: ProcessMemory[]
  log: LogLine[]
  logPath: string
}

/** A reply that was cut off when its app or daemon ended; `id` is the reply's. */
export type Interruption = {
  fenced?: boolean
  id: number
  threadId: number
  kind: ThreadKind
  scope: string
  title: string
  agentId: string
  reason: 'shutdown' | 'crash'
  request: string
  /** The end of what was saved of the reply. */
  partial: string
  steps: number
  native: boolean
  createdAt: number
}

/** A file `orca-lite file` asks to show. The core has checked that it is in a registered worktree. */
export type FileRequest = {
  kind: 'open' | 'diff'
  workspace: string
  path: string
  line: number | null
  column: number | null
  staged: boolean
}

type Events = {
  'browser:zoom-key': -1 | 0 | 1
  'browser:state': import('./browser').BrowserState
  'browser:reveal': null
  'browser:pin-selected': import('./browser').BrowserPin
  'browser:recorder-state': import('./browser').RecorderState
  'browser:extract-picked': import('./browser').ExtractPickEvent
  'browser:playback-state': import('./browser').PlaybackState
  'browser:action-run-completed': import('./browser').ActionRunResult
  'browser:actions-changed': { actionId?: string; skillId?: string }
  'browser:shortcut': import('./browser').BrowserShortcutEvent
  'browser:dialog-requested': import('./browser').PendingDialog
  'browser:dialog-auto-handled': { kind: 'alert' | 'confirm' | 'prompt'; message: string; origin: string; defaultOutcome: 'ok' | 'cancel' }
  'browser:download-requested': import('./browser').PendingDownload
  'browser:download-finished': import('./browser').DownloadFinishedEvent
  'browser:permission-denied': import('./browser').PermissionNotice
  'file://request': FileRequest
  'interrupted://changed': null
  'app://quit': null
  'app://trust': number
  /** With `fallback`, of an agent that took over during the turn. */
  'agent://limits': { thread: number; limits: string[]; details: Limit[]; messageId?: number; fallback?: boolean }
  'agent://usage': { threadId: number; messageId: number; usage: Usage }
  'turn:perf-metrics': SessionPerfSnapshot
  'sidecar_cmd:data': { sessionId: number; data: string; seq: number }
  'sidecar_cmd:exit': { sessionId: number; exitCode: number; signal: number | null }
  'sidecar_cmd:state': SidecarCmdStatus
  'sidecar_cmd:activity': SidecarCmdActivityEvent
  'sidecar_cmd:reveal': { reason: string; command: string | null; requestId: string | null }
  'sidecar_cmd:approval-needed': SidecarCmdPendingApproval
  'sidecar_cmd:approval-resolved': { requestId: string; status: 'approved' | 'rejected' | 'timed_out' | 'cancelled' }
  'worktree://hook': { phase: 'setup' | 'archive'; workspace: string; status: string; output: string }
  'pty://data': { id: number; end: number; data: string }
  'pty://exit': { id: number; exit: Exit }
  'fs://changed': { root: string; paths: string[]; git: boolean; overflow: boolean }
  'agent://chunk': { threadId: number; messageId: number; text?: string; tool?: string; step?: true }
  'agent://queue': { threadId: number; steered: boolean }
  'agent://steering': { threadId: number; messageId: number; ready: boolean }
  'agent://done': { threadId: number; messageId: number; status: string; error: string | null }
  'agent://fallback': { threadId: number; messageId: number; from: ModelTarget; to: ModelTarget; category: string }
  'group:changed': { roomId: number }
  'group:chunk': { roomId: number; messageId: number; text?: string; tool?: string }
  'side-chat:chunk': { mainThreadId: number; messageId: number; text?: string; tool?: string }
  'side-chat:state': {
    mainThreadId: number
    messageId?: number | null
    state: 'idle' | 'running' | 'confirm' | 'done' | 'failed' | 'cancelled' | 'interrupted'
    error?: string | null
    toolIssues?: { kind: string; id: string; name: string }[]
  }
  'side-chat:done': {
    mainThreadId: number
    messageId: number
    status: string
    error: string | null
    toolIssues?: { kind: string; id: string; name: string }[]
  }
  'side-chat:usage': { mainThreadId: number; messageId: number; usage: Usage }
  'side-chat:limits': { mainThreadId: number; limits: string[]; details: Limit[] }
  'bots://changed': { item: number }
  'sidecar://changed': { ids: string[]; all: boolean; error?: string; disabled?: string | null; invalidated?: string[]; checkAll?: boolean }
  'sidecar://window': unknown
  'sidecar://ask-bot': { bot: string | null; prompt: string; context?: SidecarViewContext; includeContext?: boolean }
  'ui://changed': Record<string, unknown>
}

export const call = <T = void>(command: string, args?: Record<string, unknown>): Promise<T> =>
  invoke<T>(command, args)

export const errorText = (error: unknown): string =>
  error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
    ? error.message : String(error)

export function log(
  level: 'info' | 'warn' | 'error',
  event: string,
  data: Record<string, unknown> = {}
): void {
  call('log_event', { level, event, data }).catch((error) => console.warn('log_event', error))
}

export type ActionFailure = { action: string; reason: string }
const ACTION_FAILURE = 'orca:action-failure'

/** A window with inline feedback consumes the event before the default toast. */
export function onActionFailure(handler: (failure: ActionFailure) => void): () => void {
  const listener = (event: Event) => {
    const failure = event as CustomEvent<ActionFailure>
    event.preventDefault()
    handler(failure.detail)
  }
  window.addEventListener(ACTION_FAILURE, listener)
  return () => window.removeEventListener(ACTION_FAILURE, listener)
}

/** Shows a failed action to the user and keeps it in the log. */
export function report(action: string, error: unknown): void {
  const reason = errorText(error)
  log('warn', 'action_failed', { action, reason })
  if (window.dispatchEvent(new CustomEvent<ActionFailure>(ACTION_FAILURE, { detail: { action, reason }, cancelable: true }))) {
    void import('sonner').then(({ toast }) => toast.error(action, { description: reason }))
      .catch((failure) => log('warn', 'action_notification_failed', { action, reason: errorText(failure) }))
  }
}

/** Subscribes until the returned function runs, even when that is before the subscription settles. */
export function on<K extends keyof Events>(
  event: K,
  handler: (payload: Events[K]) => void
): () => void {
  let active = true
  const pending = listen<Events[K]>(event, ({ payload }) => active && handler(payload))
  pending.catch((error) => log('error', 'listen_failed', { event, reason: errorText(error) }))
  return () => {
    active = false
    pending.then((stop) => stop()).catch(() => undefined)
  }
}
