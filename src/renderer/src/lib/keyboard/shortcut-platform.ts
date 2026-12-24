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

export const thisComputer = (): string => (isMac() ? 'this Mac' : 'this computer')
export const fileManager = (): string => (isMac() ? 'Finder' : 'File Explorer')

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
