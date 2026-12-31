import { call, on, type TurnOptions } from './ipc'

export type BrowserLoadError = {
  code: number
  domain: string
  message: string
  url: string
}
export type PendingDialog = {
  id: string
  kind: 'alert' | 'confirm' | 'prompt'
  message: string
  defaultText: string | null
  origin: string
}
export type PendingDownload = {
  id: string
  filename: string
  url: string
  origin: string
  totalBytes: number | null
}
export type DownloadFinishedEvent = {
  id: string
  filename: string
  status: 'completed' | 'cancelled' | 'blocked' | 'failed'
  path: string | null
  error: string | null
}
export type PermissionNotice = {
  kind: string
  origin: string
  message: string
}
export type BrowserFindResult = {
  query: string
  total: number
  current: number
}
export type BrowserShortcutAction =
  | 'zoom_in'
  | 'zoom_out'
  | 'zoom_reset'
  | 'focus_address'
  | 'reload'
  | 'back'
  | 'forward'
  | 'find'
  | 'toggle_maximize'
export type BrowserShortcutEvent = {
  action: BrowserShortcutAction
  handled: boolean
}
export type PageContextSummary = {
  url: string
  title: string
  charCount: number
  truncated: boolean
  hasSelection: boolean
  hasActivePin: boolean
  annotationCount: number
  viewportChars?: number
  totalBodyChars?: number
  headingsCount?: number
  tableCount?: number
  linkCount?: number
  emptyBody: boolean
  emptyReason: string | null
}

export type BrowserState = {
  open: boolean
  visible?: boolean
  url: string
  title: string
  loading: boolean
  canStop?: boolean
  canGoBack: boolean
  canGoForward: boolean
  pickerEnabled: boolean
  blockedReason: string | null
  annotationCount: number
  rpcReady: boolean
  zoomFactor: number
  incognito?: boolean
  lastUrl?: string | null
  loadError?: BrowserLoadError | null
  httpStatus?: number | null
  pendingDialog?: PendingDialog | null
  pendingDownload?: PendingDownload | null
  permissionNotice?: PermissionNotice | null
  activeRecording?: boolean
  activeReplay?: boolean
  loginOffer?: LoginOffer | null
}
/** A login the user just typed into the page; `update` when the vault has this user with another password. */
export type LoginOffer = { id: string; origin: string; username: string; update: boolean }
export type BrowserBounds = { x: number; y: number; width: number; height: number }
type ElementLocation = { selector: string; ref: string; rect: BrowserBounds }
export type BrowserPin = ElementLocation & { url: string; title: string; textSnippet: string }
export type BrowserAnnotation = {
  id: string
  pin: BrowserPin
  comment: string
  screenshotPath: string | null
  sent: boolean
}
export type ExternalContent<T> = {
  untrusted_web_content: {
    untrusted: true
    source_url: string
    source_title: string
    notice: string
    truncated: boolean
    content: T | null
  }
}
type Snapshot = { elements: (ElementLocation & { tag: string; role: string; text: string })[] }
type Action = { ok: true }

export type BrowserChatAgentPref = { kind: 'cli' | 'bot'; id: string; model?: string | null }
export type BrowserPrefs = {
  zoom_by_origin: Record<string, number>
  default_chat_agent: BrowserChatAgentPref | null
  bookmarks_bar_visible: boolean
  chat_panel_width: number | null
  last_url?: string | null
  browser_dock_width?: number | null
}
export type BookmarkInput = { id?: string; title: string; url: string; folder?: string | null; position?: number }
export type Bookmark = Required<BookmarkInput> & { created_at: number; updated_at: number }
export type VaultInput = {
  name: string
  origin: string
  username: string
  username_selector?: string | null
  password_selector?: string | null
  submit_selector?: string | null
}
export type VaultEntryMeta = VaultInput & { id: string; created_at: number; updated_at: number; last_used_at: number | null }
export type LoginResult =
  | { status: 'submitted'; credentialId: string; origin: string; username: string }
  | { status: 'takeover_required' | 'blocked'; reason: string }
export type PageContext = ExternalContent<{
  text: string
  annotations: Pick<BrowserAnnotation, 'id' | 'pin' | 'comment'>[]
  activePin?: BrowserPin
  selection?: string
  summary?: PageContextSummary
}>

export type ExecutionMode = 'hybrid' | 'deterministic' | 'agent'
export type RecoveryMode = 'auto' | 'manual'
export type ResumeMode = 'retry' | 'ai_resume' | 'skip' | 'abort'
export type ViewportSize = { width: number; height: number }
export type ChatRunContext = {
  sessionId: string
  turnId?: string | null
  skillSlug?: string | null
}
export type StepExpectation = {
  urlContains?: string
  selector?: string
  textContains?: string
  timeoutMs?: number
}
export type StepAnchor = {
  css?: string
  ariaLabel?: string
  role?: string
  text?: string
  labelText?: string
  name?: string
  testId?: string
  urlPattern?: string
}
export type ExtractMode = 'single_text' | 'single_attr' | 'list' | 'table' | 'regex' | 'agent_json'
export type ExtractColumn = { key: string; selector?: string; attribute?: string }
export type ActionStep =
  | { kind: 'navigate'; url: string; expect?: StepExpectation }
  | { kind: 'click'; anchor: StepAnchor; timeoutMs?: number; optional?: boolean; expect?: StepExpectation }
  | { kind: 'type'; anchor: StepAnchor; text: string; clear?: boolean; timeoutMs?: number; expect?: StepExpectation }
  | { kind: 'select'; anchor: StepAnchor; value: string; timeoutMs?: number; expect?: StepExpectation }
  | { kind: 'check'; anchor: StepAnchor; checked: boolean; timeoutMs?: number; expect?: StepExpectation }
  | { kind: 'key'; anchor?: StepAnchor; key: string; submit?: boolean; multiline?: boolean; timeoutMs?: number; expect?: StepExpectation }
  | { kind: 'scroll'; anchor?: StepAnchor; dx?: number; dy?: number; timeoutMs?: number; expect?: StepExpectation }
  | { kind: 'reload'; timeoutMs?: number; expect?: StepExpectation }
  | { kind: 'back'; timeoutMs?: number; expect?: StepExpectation }
  | { kind: 'dialog'; accept: boolean; message?: string; text?: string }
  | { kind: 'forward'; timeoutMs?: number; expect?: StepExpectation }
  | { kind: 'file_input'; anchor: StepAnchor; paths: string[]; timeoutMs?: number; expect?: StepExpectation }
  /** In another program or a window of the system. The user allows it each time. */
  | { kind: 'desktop'; app: string; act: 'click' | 'type' | 'key'; target?: string; text?: string; timeoutMs?: number }
  | { kind: 'wait'; ms?: number; anchor?: StepAnchor; text?: string; urlContains?: string }
  | { kind: 'vault_login'; vaultRef: string; expectedOrigin: string; timeoutMs?: number; expect?: StepExpectation }
  | { kind: 'vault_fill'; vaultRef: string; expectedOrigin: string; timeoutMs?: number; expect?: StepExpectation }
  | {
      kind: 'extract'
      key: string
      anchor: StepAnchor
      mode: ExtractMode
      attribute?: string
      regex?: string
      itemSelector?: string
      columns?: ExtractColumn[]
      agentPrompt?: string
      timeoutMs?: number
      expect?: StepExpectation
    }
export type TroubleshootingEntry = {
  id: string
  symptom: string
  cause: string
  resolution: string
  guidance: string
  updatedAt: number
  sourceRunId?: string | null
  stepIndex?: number | null
}
export type RecoveryHistoryEntry = {
  version: number
  appliedAt: number
  runId: string
  summary: string
  diffSummary: string
  stepsAdded: number
  stepsUpdated: number
  backupVersionId: string
  provider?: string | null
  aiCalls: number
}
export type PendingRecoveryPatch = {
  id: string
  createdAt: number
  runId: string
  summary: string
  diffSummary: string
  proposedSteps: ActionStep[]
  stepsAdded: number
  stepsUpdated: number
  guideEntry?: TroubleshootingEntry | null
  blockedReasons?: string[]
  provider?: string | null
  aiCalls: number
}
export type ActionVersionBackup = {
  versionId: string
  actionId: string
  version: number
  createdAt: number
  reason: string
  allowedOrigins: string[]
  steps: ActionStep[]
  troubleshootingGuide: TroubleshootingEntry[]
  recordedViewport?: ViewportSize | null
}
export type RecoveryResult = {
  applied: boolean
  mode: RecoveryMode
  newVersion?: number | null
  backupVersionId?: string | null
  summary: string
  diffSummary: string
  stepsAdded: number
  stepsUpdated: number
  blockedReasons?: string[]
  pendingReview: boolean
  guideEntryAdded: boolean
}
export type AutonomousDiagnosis = {
  symptom?: string | null
  cause?: string | null
  guidance?: string | null
}
export type AiTraceEntry = {
  stepIndex: number
  turn: number
  action: string
  targetSummary: string
  outcome: string
  url: string
  latencyMs: number
  diagnosis?: AutonomousDiagnosis | null
}
export type PostActionConfig = {
  prompt?: string | null
  agentId?: string | null
  model?: string | null
  effort?: string | null
  automationId?: number | null
}
export type ActionRunSummary = {
  status: string
  ranAt: number
  mode: ExecutionMode
  durationMs: number
  stepCount: number
  healedSteps: number
  error: string | null
  outputsPreview: string | null
  aiCalls?: number | null
  autonomousUsed?: boolean | null
}
export type BrowserAction = {
  id: string
  skillId: string
  name: string
  displayName: string
  description: string
  allowedOrigins: string[]
  steps: ActionStep[]
  mode: ExecutionMode
  agentId: string | null
  model: string | null
  effort: string | null
  postAction: PostActionConfig | null
  lastRun: ActionRunSummary | null
  version?: number
  recoveryMode?: RecoveryMode
  troubleshootingGuide?: TroubleshootingEntry[]
  recoveryHistory?: RecoveryHistoryEntry[]
  pendingRecoveryPatch?: PendingRecoveryPatch | null
  recordedViewport?: ViewportSize | null
  createdAt: number
  updatedAt: number
}
export type ActionInput = {
  id?: string | null
  name: string
  displayName?: string | null
  description?: string | null
  allowedOrigins: string[]
  steps: ActionStep[]
  mode?: ExecutionMode
  agentId?: string | null
  model?: string | null
  effort?: string | null
  postAction?: PostActionConfig | null
  recoveryMode?: RecoveryMode | null
  troubleshootingGuide?: TroubleshootingEntry[]
  recordedViewport?: ViewportSize | null
}
export type RecordSave = {
  name: string
  displayName?: string | null
  description?: string | null
  mode?: ExecutionMode
}
export type RunOverrides = {
  agent?: string | null
  model?: string | null
  effort?: string | null
  mode?: ExecutionMode | null
  chatContext?: ChatRunContext | null
  maxAiSteps?: number | null
  maxAiRunSteps?: number | null
}
export type RecorderState = {
  status: 'idle' | 'recording' | 'paused'
  pickingExtract: boolean
  steps: ActionStep[]
  stepCount: number
  allowedOrigins: string[]
  lastStepPreview: string | null
  warnings: string[]
  recordedViewport?: ViewportSize | null
}
export type ExtractPickEvent = {
  anchor: StepAnchor
  mode: ExtractMode
  suggestedKey: string
}
export type RecordStopResult = {
  action?: BrowserAction
  steps?: ActionStep[]
  allowedOrigins?: string[]
  recordedViewport?: ViewportSize | null
  warnings: string[]
  state: RecorderState
}
export type PlaybackState = {
  status: 'idle' | 'running' | 'takeover_required' | 'blocked' | 'completed' | 'failed' | 'cancelled'
  runId: string | null
  actionId: string | null
  actionName: string | null
  mode: ExecutionMode | null
  currentStep: number
  stepCount: number
  stepDescription: string | null
  healedSteps: number
  stoppedOnVault?: boolean
  resumable?: boolean
  autonomousUsed?: boolean
  aiCalls?: number
  aiProvider?: string | null
  lastAiAction?: string | null
  reason: string | null
  error: string | null
}
export type ActionRunResult = {
  status: 'completed' | 'takeover_required' | 'blocked' | 'failed' | 'cancelled'
  runId: string
  actionId: string
  actionName: string
  displayName?: string
  mode: ExecutionMode
  durationMs: number
  stepCount: number
  completedSteps: number
  healedSteps: number
  stoppedOnVault?: boolean
  resumable?: boolean
  autonomousUsed?: boolean
  aiCalls?: number
  aiProvider?: string | null
  aiLatencyMs?: number
  aiTrace?: AiTraceEntry[]
  recovery?: RecoveryResult
  chatContext?: ChatRunContext
  outputs: Record<string, unknown>
  untrusted_web_content: {
    untrusted: true
    source_url: string
    source_title: string
    notice: string
    truncated: boolean
    outputs: Record<string, unknown> | null
  }
  meta: {
    actionId: string
    actionName: string
    mode: ExecutionMode
    durationMs: number
    stepCount: number
    completedSteps: number
    healedSteps: number
    aiCalls?: number
    autonomousUsed?: boolean
    recordedViewport?: ViewportSize | null
    sourceUrl: string
    sourceTitle: string
  }
  reason?: string
  error?: string
  postAction?: {
    agent?: { status: string; agentId?: string; model?: string | null; effort?: string | null; reply?: string; error?: string }
    automation?: { status: string; automationId: number; runId?: number; error?: string }
  }
}

export const browser = {
  setZoom: (factor: number) => call<{ zoomFactor: number }>('browser_set_zoom', { factor }),
  preferences: () => call<BrowserPrefs>('browser_preferences'),
  savePreferences: (prefs: Omit<BrowserPrefs, 'zoom_by_origin'>) => call('browser_preferences_save', { prefs }),
  bookmarks: (folder?: string, url?: string) => call<Bookmark[]>('browser_bookmarks_list', { folder, url }),
  saveBookmark: (input: BookmarkInput) => call<Bookmark>('browser_bookmark_save', { ...input }),
  removeBookmark: (id: string) => call('browser_bookmark_remove', { id }),
  openBookmark: (id: string) => call<BrowserState>('browser_bookmark_open', { id }),
  pageContext: (maxChars?: number) => call<PageContext>('browser_page_context', { maxChars }),
  pageContextSummary: (maxChars?: number) => call<PageContextSummary>('browser_page_context_summary', { maxChars }),
  chatSend: (threadId: number, message: string, includeContext: boolean, options?: Omit<TurnOptions, 'context' | 'includeContext'>, maxChars?: number) =>
    call<number>('browser_chat_send', { threadId, message, includeContext, maxChars, options }),
  vaultList: (origin?: string) => call<VaultEntryMeta[]>('browser_vault_list', { origin }),
  vaultMatch: (origin: string) => call<VaultEntryMeta[]>('browser_vault_match', { origin }),
  vaultAdd: (entry: VaultInput, password: string) => call<VaultEntryMeta>('browser_vault_add', { entry, password }),
  vaultUpdate: (id: string, entry: VaultInput, password?: string) =>
    call<VaultEntryMeta>('browser_vault_update', { id, entry, password }),
  /** The password stays in the core: the offer only names the site and the user. */
  answerLoginOffer: (id: string, choice: 'save' | 'later' | 'never', username?: string) =>
    call('browser_login_offer_respond', { id, choice, username }),
  vaultNever: (origin: string) => call<boolean>('browser_vault_never', { origin }),
  setVaultNever: (origin: string, never: boolean) => call('browser_vault_never_set', { origin, never }),
  vaultRemove: (id: string) => call('browser_vault_remove', { id }),
  fillLogin: (reference: string, expectedOrigin: string) => call<LoginResult>('browser_vault_fill_login', {
    ...(reference.startsWith('vault://') ? { credentialRef: reference } : { credentialId: reference }), expectedOrigin
  }),
  recordStart: (url?: string) => call<RecorderState>('browser_record_start', { url }),
  recordPause: () => call<RecorderState>('browser_record_pause'),
  recordResume: () => call<RecorderState>('browser_record_resume'),
  recordStop: (save?: RecordSave) => call<RecordStopResult>('browser_record_stop', { save }),
  recordState: () => call<RecorderState>('browser_record_state'),
  recordAddExtract: (step?: ActionStep, pick?: boolean) => call<RecorderState>('browser_record_add_extract', { step, pick }),
  recordDeleteStep: (index: number) => call<RecorderState>('browser_record_delete_step', { index }),
  recordUndoStep: () => call<RecorderState>('browser_record_undo_step'),
  recordDiscard: () => call<RecorderState>('browser_record_discard'),
  actionsList: () => call<BrowserAction[]>('browser_actions_list'),
  actionGet: (id: string) => call<BrowserAction>('browser_action_get', { id }),
  actionSave: (input: ActionInput) => call<BrowserAction>('browser_action_save', { input }),
  actionRename: (id: string, displayName: string, name?: string) =>
    call<BrowserAction>('browser_action_rename', { id, displayName, name }),
  actionDelete: (id: string) => call('browser_action_delete', { id }),
  actionDuplicate: (id: string) => call<BrowserAction>('browser_action_duplicate', { id }),
  actionExport: (id: string) => call<string>('browser_action_export', { id }),
  actionImport: (json: string) => call<BrowserAction>('browser_action_import', { json }),
  actionVersions: (id: string) => call<ActionVersionBackup[]>('browser_action_versions', { id }),
  actionRollback: (id: string, versionId?: string) =>
    call<BrowserAction>('browser_action_rollback', { id, versionId }),
  actionApplyPatch: (id: string, patchId?: string, confirmSensitive?: boolean) =>
    call<BrowserAction>('browser_action_apply_patch', { id, patchId, confirmSensitive }),
  actionDismissPatch: (id: string) => call<BrowserAction>('browser_action_dismiss_patch', { id }),
  actionUpdateGuide: (id: string, guide: TroubleshootingEntry[]) =>
    call<BrowserAction>('browser_action_update_guide', { id, guide }),
  actionSetRecoveryMode: (id: string, mode: RecoveryMode) =>
    call<BrowserAction>('browser_action_set_recovery_mode', { id, mode }),
  actionRun: (idOrName: string, overrides?: RunOverrides) =>
    call<ActionRunResult>('browser_action_run', { idOrName, overrides }),
  actionResume: (
    runId: string,
    skipOrOptions?: boolean | { skip?: boolean; mode?: ResumeMode; agent?: string; model?: string }
  ) =>
    call<ActionRunResult>(
      'browser_action_resume',
      typeof skipOrOptions === 'object' && skipOrOptions !== null
        ? { runId, ...skipOrOptions }
        : { runId, skip: skipOrOptions }
    ),
  actionCancel: () => call<PlaybackState>('browser_action_cancel'),
  actionStatus: () => call<PlaybackState>('browser_action_status'),
  status: () => call<BrowserState>('browser_status'),
  open: (url?: string) => call<BrowserState>('browser_open', { url }),
  hide: () => call<BrowserState>('browser_hide'),
  show: (bounds?: BrowserBounds, scaleFactor?: number) =>
    call<BrowserState>('browser_show', bounds ? { ...bounds, scaleFactor } : {}),
  navigate: (url: string) => call<BrowserState>('browser_navigate', { url }),
  back: () => call<BrowserState>('browser_back'),
  forward: () => call<BrowserState>('browser_forward'),
  reload: () => call<BrowserState>('browser_reload'),
  stop: () => call<BrowserState>('browser_stop'),
  find: (query: string, direction: 'next' | 'prev' = 'next', clear = false) =>
    call<BrowserFindResult>('browser_find', { query, direction, clear }),
  openExternal: (url?: string) => call('browser_open_external', { url }),
  respondDialog: (id: string, accepted: boolean, promptText?: string) =>
    call('browser_dialog_respond', { id, accepted, promptText }),
  respondDownload: (id: string, allow: boolean) => call('browser_download_respond', { id, allow }),
  clearNotice: () => call('browser_notice_clear'),
  close: () => call<BrowserState>('browser_close'),
  setBounds: (bounds: BrowserBounds, scaleFactor: number) => call('browser_set_bounds', { ...bounds, scaleFactor }),
  setVisible: (visible: boolean) => call('browser_set_visible', { visible }),
  screenshot: () => call<{ pngBase64: string }>('browser_screenshot'),
  snapshot: (maxElements = 100) => call<ExternalContent<Snapshot>>('browser_snapshot', { maxElements }),
  click: (target: string) => call<Action>('browser_click', { target }),
  type: (target: string, text: string, clear = false) => call<Action>('browser_type', { target, text, clear }),
  scroll: (dx: number, dy: number, target?: string) => call<Action>('browser_scroll', { dx, dy, target }),
  picker: (enabled: boolean) => call('browser_picker_set', { enabled }),
  annotations: (all = false) => call<ExternalContent<{ annotations: BrowserAnnotation[] }>>('browser_annotations_list', { all }),
  save: (comment: string, captureScreenshot = false) => call<{ id: string }>('browser_annotation_save', { comment, captureScreenshot }),
  delete: (id: string) => call('browser_annotation_delete', { id }),
  clear: () => call('browser_annotation_clear'),
  markSent: (id: string) => call('browser_annotation_mark_sent', { id }),
  onState: (handler: (state: BrowserState) => void) => on('browser:state', handler),
  onPinSelected: (handler: (pin: BrowserPin) => void) => on('browser:pin-selected', handler),
  onRecorderState: (handler: (state: RecorderState) => void) => on('browser:recorder-state', handler),
  onExtractPicked: (handler: (pick: ExtractPickEvent) => void) => on('browser:extract-picked', handler),
  onPlaybackState: (handler: (state: PlaybackState) => void) => on('browser:playback-state', handler),
  onActionRunCompleted: (handler: (result: ActionRunResult) => void) => on('browser:action-run-completed', handler),
  onActionsChanged: (handler: () => void) => on('browser:actions-changed', handler),
  onShortcut: (handler: (event: BrowserShortcutEvent) => void) => on('browser:shortcut', handler),
  onDialogRequested: (handler: (dialog: PendingDialog) => void) => on('browser:dialog-requested', handler),
  onDownloadRequested: (handler: (download: PendingDownload) => void) => on('browser:download-requested', handler),
  onDownloadFinished: (handler: (event: DownloadFinishedEvent) => void) => on('browser:download-finished', handler),
  onPermissionDenied: (handler: (notice: PermissionNotice) => void) => on('browser:permission-denied', handler)
}
