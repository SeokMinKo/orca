import { t } from '@/lib/i18n'
export function getShortcutPlatform(): NodeJS.Platform {
  if (navigator.userAgent.includes('Mac')) {
    return 'darwin'
  }
  return navigator.userAgent.includes('Windows') ? 'win32' : 'linux'
}

export const isMac = (): boolean => getShortcutPlatform() === 'darwin'

/** Command on a Mac, Control elsewhere; never both. */
export const isPrimaryMod = (event: { metaKey: boolean; ctrlKey: boolean }): boolean =>
  isMac() ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey

/** The letter as typed, or where it is on the keyboard while that types another script. */
export const isShortcutKey = (event: { key: string; code: string }, letter: string): boolean =>
  event.key.toLowerCase() === letter || !/^[\x20-\x7e]$/.test(event.key) && event.code === `Key${letter.toUpperCase()}`

export function chatEnter(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'isComposing'>): 'send' | 'steer' | undefined {
  if (event.key !== 'Enter' || event.shiftKey || event.metaKey || event.altKey || event.isComposing) return undefined
  return event.ctrlKey ? 'steer' : 'send'
}

export const thisComputer = (): string => (isMac() ? t('this Mac') : t('this computer'))
/** For a menu that says the same on every system. */
export const FILE_MANAGERS = 'Finder / 탐색기'
export const fileManager = (): string => (isMac() ? 'Finder' : t('File Explorer'))

const MAC_NAMES: Record<string, string> = { cmdorctrl: '⌘', cmd: '⌘', super: '⌘', shift: '⇧', alt: '⌥', ctrl: '⌃' }
const NAMES: Record<string, string> = { cmdorctrl: 'Ctrl', cmd: 'Win', super: 'Win', shift: 'Shift', alt: 'Alt', ctrl: 'Ctrl' }

/** `CmdOrCtrl+Shift+Space` as people on this system write it: `⌘⇧Space` or `Ctrl+Shift+Space`. */
export function formatShortcut(shortcut: string): string {
  const names = isMac() ? MAC_NAMES : NAMES
  return shortcut
    .split('+')
    .map((part) => names[part.toLowerCase()] ?? part.replace(/^(Key|Digit)(?=.$)/, ''))
    .join(isMac() ? '' : '+')
}

/** What was pressed, in the form the core registers. Null until a key joins a modifier that types nothing. */
export function shortcutOf(event: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'code'>): string | null {
  const held = [event.metaKey && 'Cmd', event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift'].filter(Boolean)
  const isKey = /^(Key[A-Z]|Digit\d|F\d{1,2}|Space|Arrow\w+|Comma|Period|Slash|Backslash|Semicolon|Quote|Minus|Equal|Backquote|Bracket\w+)$/
  if (!(event.metaKey || event.ctrlKey || event.altKey) || !isKey.test(event.code)) {
    return null
  }
  return [...held, event.code].join('+')
}
