import { httpAddress } from './sidecar'

/** Text marked in one chat, and where it is on screen. */
export type ChatSelection = { messageId: number; role: 'user' | 'assistant'; text: string; inCode: boolean; rect: DOMRect }

/** Fields keep their own selection and the menu of the system. */
export const EDITABLE = 'textarea, input, [contenteditable]:not([contenteditable="false"])'

const elementOf = (node: Node | null): Element | null => (node instanceof Element ? node : node?.parentElement ?? null)

/** Null for blanks, and for text in a field or outside of the messages in `list`. */
export function readSelection(list: HTMLElement | null): ChatSelection | null {
  const selection = window.getSelection()
  if (!list || !selection || selection.isCollapsed || selection.rangeCount === 0) return null
  const text = selection.toString().trim()
  const range = selection.getRangeAt(0)
  const within = elementOf(range.commonAncestorContainer)
  if (!text || !within || !list.contains(within)) return null
  const ends = [within, elementOf(selection.anchorNode), elementOf(selection.focusNode)]
  const focused = document.activeElement
  if (ends.some((end) => end?.closest(EDITABLE)) || (focused?.matches(EDITABLE) && list.contains(focused))) return null
  const message = ends.map((end) => end?.closest<HTMLElement>('[data-message-id]')).find((found) => found && list.contains(found))
  if (!message) return null
  // jsdom has no layout, and an empty box says nothing about the place.
  const marked = range.getBoundingClientRect?.()
  return {
    messageId: Number(message.dataset.messageId),
    role: message.dataset.role === 'user' ? 'user' : 'assistant',
    text,
    inCode: ends.some((end) => end?.closest('pre, code')),
    rect: marked && (marked.width > 0 || marked.height > 0) ? marked : message.getBoundingClientRect()
  }
}

export const quoted = (text: string): string => text.trim().split(/\r?\n/).map((line) => (line ? `> ${line}` : '>')).join('\n')

/** The text as an address the built-in browser may open: all of it, and only http(s). */
export function webAddress(text: string): string | null {
  const address = text.trim()
  return httpAddress(address) ? address : null
}

const COMMANDS = new Set(('git gh npm npx pnpm yarn node deno bun python python3 pip pip3 uv cargo rustc rustup go make cmake docker kubectl brew apt apt-get '
  + 'sudo ssh scp curl wget ls cd cat echo mkdir rm cp mv touch chmod chown grep rg sed awk find tar zip unzip kill ps head tail export source '
  + 'bash zsh sh pwsh powershell orca orca-lite claude codex gemini opencode dir copy move del type set winget choco dotnet java mvn gradle ruby gem bundle '
  + 'php composer swift xcodebuild tauri vite vitest tsc eslint prettier').split(' '))

/**
 * Whether to offer the terminal for this text.
 * ponytail: a guess by the first word, a path or a flag. A miss only hides or shows one menu item, for nothing here runs.
 */
export function looksLikeCommand(text: string, inCode = false): boolean {
  const line = text.trim().split(/\r?\n/)[0].replace(/^[$%>#]\s+/, '')
  if (!line || webAddress(text)) return false
  if (inCode) return true
  const [first] = line.split(/\s+/)
  return COMMANDS.has(first)
    || /^(\.{0,2}|~)\/[\w.@-]/.test(first) || /^[A-Za-z]:\\\S/.test(first) || /^[\w.@-]+(\/[\w.@-]+)*\/[\w@-]+\.\w+$/.test(line)
    || /\s--?[A-Za-z][\w-]*(\s|=|$)/.test(line) || /\S\s+(&&|\|\|)\s+\S/.test(line)
}
