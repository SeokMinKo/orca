import { useEffect } from 'react'
import { call, on, report } from './ipc'
import { useLoad } from './use-load'

export type SidecarMode = 'cards' | 'markdown' | 'html'
export type Sidecar = {
  id: string
  title: string
  icon?: string
  mode: SidecarMode
  dataFile: string
  refreshCommand?: string
  botSlug?: string
  refreshIntervalSec?: number
  defaultVisible?: boolean
  sample?: boolean
  sha256: string | null
  trusted: boolean
}
export type Card = {
  id?: string
  title: string
  subtitle?: string
  badge?: string
  time?: string
  url?: string
  promptForBot?: string
}
export type Cards = {
  updatedAt?: string | number
  summary?: string
  isSample?: boolean
  sections: { id?: string; title: string; icon?: string; items: Card[] }[]
}
export type SidecarData =
  | { mode: 'cards'; cards: Cards }
  | { mode: 'markdown'; markdown: string }
  | { mode: 'html'; html: string }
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
  const list = useLoad('sidecars', () => call<Sidecar[]>('sidecars_list'))
  const { reload } = list
  useEffect(() => on('sidecar://changed', () => void reload()), [reload])
  return list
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
  call('sidecar_window_set', { change }).catch((e) => report('Could not change the sidecar window', e))

/** Both windows ask through the core, so the main one comes to the front either way. */
export async function askBot(bot: string | null, prompt: string): Promise<boolean> {
  try {
    await call('sidecar_ask_bot', { bot, prompt })
    return true
  } catch (error) {
    report('Could not send this to a chat', error)
    return false
  }
}
