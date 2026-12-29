import { call, on, type TurnOptions } from './ipc'

export type BrowserState = {
  open: boolean
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  pickerEnabled: boolean
  blockedReason: string | null
  annotationCount: number
  rpcReady: boolean
  zoomFactor: number
}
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
export type PageContext = ExternalContent<{ text: string; annotations: Pick<BrowserAnnotation, 'id' | 'pin' | 'comment'>[] }>

export const browser = {
  setZoom: (factor: number) => call<{ zoomFactor: number }>('browser_set_zoom', { factor }),
  preferences: () => call<BrowserPrefs>('browser_preferences'),
  savePreferences: (prefs: Omit<BrowserPrefs, 'zoom_by_origin'>) => call('browser_preferences_save', { prefs }),
  bookmarks: (folder?: string, url?: string) => call<Bookmark[]>('browser_bookmarks_list', { folder, url }),
  saveBookmark: (input: BookmarkInput) => call<Bookmark>('browser_bookmark_save', { ...input }),
  removeBookmark: (id: string) => call('browser_bookmark_remove', { id }),
  openBookmark: (id: string) => call<BrowserState>('browser_bookmark_open', { id }),
  pageContext: (maxChars?: number) => call<PageContext>('browser_page_context', { maxChars }),
  chatSend: (threadId: number, message: string, includeContext: boolean, options?: Omit<TurnOptions, 'context' | 'includeContext'>, maxChars?: number) =>
    call<number>('browser_chat_send', { threadId, message, includeContext, maxChars, options }),
  vaultList: (origin?: string) => call<VaultEntryMeta[]>('browser_vault_list', { origin }),
  vaultMatch: (origin: string) => call<VaultEntryMeta[]>('browser_vault_match', { origin }),
  vaultAdd: (entry: VaultInput, password: string) => call<VaultEntryMeta>('browser_vault_add', { entry, password }),
  vaultUpdate: (id: string, entry: VaultInput, password?: string) =>
    call<VaultEntryMeta>('browser_vault_update', { id, entry, password }),
  vaultRemove: (id: string) => call('browser_vault_remove', { id }),
  fillLogin: (reference: string, expectedOrigin: string) => call<LoginResult>('browser_vault_fill_login', {
    ...(reference.startsWith('vault://') ? { credentialRef: reference } : { credentialId: reference }), expectedOrigin
  }),
  status: () => call<BrowserState>('browser_status'),
  open: (url?: string) => call<BrowserState>('browser_open', { url }),
  navigate: (url: string) => call<BrowserState>('browser_navigate', { url }),
  back: () => call<BrowserState>('browser_back'),
  forward: () => call<BrowserState>('browser_forward'),
  reload: () => call<BrowserState>('browser_reload'),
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
  onPinSelected: (handler: (pin: BrowserPin) => void) => on('browser:pin-selected', handler)
}
