import { call, on } from './ipc'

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

export const browser = {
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
