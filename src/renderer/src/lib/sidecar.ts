import { useEffect, useRef, useState } from 'react'
import { call, on, report, type SidecarViewContext, type TurnOptions } from './ipc'
import { useLoad } from './use-load'
import { t } from './i18n'

export type SidecarMode = 'cards' | 'markdown' | 'html' | 'panel'
export type SidecarPermissions = {
  exec: boolean
  network: boolean
  envAllow: string[]
  askBot: boolean
  openUrl: boolean
  actions: string[]
}
export type ActionKind = 'open_url' | 'ask_bot' | 'run_action'
export type SidecarAction = { id: string; label: string; icon?: string; kind: ActionKind }
export type Sidecar = {
  id: string
  title: string
  icon?: string
  mode?: SidecarMode
  dataFile?: string
  schemaVersion?: number
  version?: string
  author?: string
  description?: string
  enabled: boolean
  order?: number
  needsTrust?: boolean
  permissions?: SidecarPermissions
  actions?: SidecarAction[]
  reason?: string
  problem?: string
  checking?: boolean
  refreshCommand?: string
  refresh?: object
  botSlug?: string
  defaultVisible?: boolean
  sample?: boolean
  sha256: string | null
  trusted: boolean
}
export type TrustDetails = {
  sha256: string
  filesCount: number
  files: string[]
  totalBytes: number
  command?: string
  permissions: SidecarPermissions
  reason: string
}
export type Cell = string | number | boolean | null
export type Metric = { label: string; value: Cell; unit?: string; trend?: 'up' | 'down' | 'flat'; tone?: string }
export type Card = {
  id?: string
  title: string
  subtitle?: string
  badge?: string
  time?: string
  url?: string
  promptForBot?: string
  fields?: Metric[]
  tags?: string[]
  actions?: string[]
}
export type CardSection = {
  id?: string; title: string; icon?: string; items: Card[]; collapsed?: boolean
  metrics?: Metric[]; table?: { columns: string[]; rows: Cell[][] }
}
export type Cards = {
  updatedAt?: string | number
  summary?: string
  isSample?: boolean
  search?: boolean
  filters?: boolean
  metrics?: Metric[]
  actions?: string[]
  sections: CardSection[]
}
export type SidecarData =
  | { mode: 'cards'; cards: Cards }
  | { mode: 'markdown'; markdown: string }
  | { mode: 'html'; html: string }
  | { mode: 'panel'; data: unknown }
export type ActionResult =
  | { kind: 'open_url'; url: string }
  | { kind: 'ask_bot'; bot: string | null; prompt: string }
  | { kind: 'run_action'; output?: string; durationMs?: number }

export const SIDECAR_KEYS = 'CmdOrCtrl+\\'
export const PANEL_PROTOCOL = 'orca-sidecar-panel/v1'
export const sidecarBlocked = (sidecar: Sidecar): boolean =>
  sidecar.reason === 'unapproved' || sidecar.reason === 'changed' || (sidecar.needsTrust === true && !sidecar.trusted)

export function httpAddress(value: unknown): value is string {
  if (typeof value !== 'string' || !/^https?:\/\/[^/\\\s]/.test(value) || /[\s\\]/.test(value)) return false
  try {
    return Boolean(new URL(value).hostname)
  } catch {
    return false
  }
}

export function botPrompt(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim()) && new TextEncoder().encode(value).byteLength <= 8192
}

export const enabledSidecars = (all: Sidecar[]): Sidecar[] =>
  all.filter((sidecar) => sidecar.enabled === true).sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity))

export function allowedAction(sidecar: Sidecar, id: string): SidecarAction | undefined {
  if (sidecar.enabled !== true || !sidecar.trusted || sidecarBlocked(sidecar) || !sidecar.permissions?.actions.includes(id)) return
  const action = sidecar.actions?.find((action) => action.id === id)
  if (action?.kind === 'open_url' && sidecar.permissions.openUrl ||
      action?.kind === 'ask_bot' && sidecar.permissions.askBot ||
      action?.kind === 'run_action' && sidecar.permissions.exec) return action
}

export async function runSidecarAction(sidecar: Sidecar, id: string): Promise<ActionResult> {
  const allowed = allowedAction(sidecar, id)
  if (!allowed || !sidecar.sha256) throw new Error(t('The package has no permission for this action'))
  const result = await call<ActionResult>('sidecar_run_action', { id: sidecar.id, actionId: id, sha256: sidecar.sha256 })
  if (result.kind !== allowed.kind) throw new Error(t('The action changed. Review the package again.'))
  return result
}

export type WindowState = {
  visible: boolean
  edge: 'left' | 'right'
  alwaysOnTop: boolean
  width: number
  tab: string | null
  shortcut: string
  shortcutError: string | null
}
export type WindowChange = Partial<Pick<WindowState, 'visible' | 'edge' | 'alwaysOnTop' | 'tab'>>

export function useSidecars() {
  const revision = useRef(0)
  const list = useLoad('sidecars', async () => {
    const readAt = revision.current
    return { readAt, plugins: await call<Sidecar[]>('sidecar_list') }
  })
  const { reload } = list
  const [pending, setPending] = useState({ at: 0, disabled: new Set<string>(), invalidated: new Set<string>(), checkAll: false })
  useEffect(() => on('sidecar://changed', (change) => {
    const at = ++revision.current
    if (change.disabled || change.invalidated?.length || change.checkAll) {
      setPending((old) => ({
        at,
        disabled: new Set([...old.disabled, ...(change.disabled ? [change.disabled] : [])]),
        invalidated: new Set([...old.invalidated, ...(change.invalidated ?? [])]),
        checkAll: old.checkAll || change.checkAll === true
      }))
    }
    void reload()
  }), [reload])
  const readAt = list.data?.readAt ?? 0
  useEffect(() => {
    if (pending.at && readAt >= pending.at) {
      setPending((latest) => latest.at <= readAt
        ? { at: 0, disabled: new Set(), invalidated: new Set(), checkAll: false }
        : latest)
    }
  }, [readAt, pending.at])
  return {
    ...list,
    data: list.data?.plugins?.map((sidecar) => readAt < pending.at ? {
      ...sidecar,
      enabled: sidecar.enabled && !pending.disabled.has(sidecar.id),
      checking: pending.checkAll || pending.invalidated.has(sidecar.id)
    } : sidecar) ?? null
  }
}

/** The sidecar to show: the chosen one, else one that asks to be seen first. */
export const pickSidecar = (all: Sidecar[], wanted: string | null): Sidecar | undefined =>
  all.find((s) => s.id === wanted) ?? all.find((s) => s.defaultVisible) ?? all[0]

export function useSidecarWindow() {
  const state = useLoad('sidecar-window', () => call<WindowState>('sidecar_window_state'))
  const { reload } = state
  useEffect(() => on('sidecar://window', () => void reload()), [reload])
  return state.data
}

export const changeWindow = (change: WindowChange): Promise<void> =>
  call('sidecar_window_set', { change }).catch((e) => report(t('Could not change the sidecar window'), e))

/** Something on screen that a question can take along. `read` runs when it is sent or previewed, so it is what shows then. */
export type View = { label: string; read: () => SidecarViewContext | Promise<SidecarViewContext> }

/** The core reads what a sidecar shows, so its id is enough. None while the page shows no data of it. */
export function sidecarView(sidecar: Sidecar | undefined): View | null {
  if (!sidecar || sidecar.checking || sidecar.problem || sidecar.mode === 'panel' && (sidecarBlocked(sidecar) || !sidecar.trusted)) return null
  const { id, title, mode } = sidecar
  return {
    label: title,
    read: () => ({ kind: mode === 'panel' ? 'plugin' : mode === 'markdown' || mode === 'html' ? 'preview' : 'card', sidecarId: id, title, label: title })
  }
}

/** Both windows ask through the core, so the main one comes to the front either way. */
export async function askBot(bot: string | null, prompt: string, view?: Pick<TurnOptions, 'context' | 'includeContext'>): Promise<boolean> {
  try {
    await call('sidecar_ask_bot', { bot, prompt, ...view })
    return true
  } catch (error) {
    report(t('Could not send this to a chat'), error)
    return false
  }
}
