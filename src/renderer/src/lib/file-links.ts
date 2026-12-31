export type FileLink = { path: string; line?: number; column?: number }

const SEGMENT = String.raw`[\p{L}\p{N}_.@()\[\]+~-]+`
// A folder or a line number has to be there, or every `Array.map` would become a link.
const PATH = String.raw`(?:[A-Za-z]:[\\/]|\.{0,2}[\\/])?(?:${SEGMENT}[\\/])*${SEGMENT}\.[A-Za-z][A-Za-z0-9]{0,9}`
const PLACE = String.raw`(?::(\d+)(?::(\d+))?(?:-\d+)?|#L(\d+)(?:-L?\d+)?|\((\d+)(?:,\s*(\d+))?\))?`
const WHOLE = new RegExp(`^(${PATH})${PLACE}$`, 'u')
const INSIDE = new RegExp(String.raw`(?<![\p{L}\p{N}_/\\.:@-])(?![([])(${PATH})${PLACE}(?![\p{L}\p{N}_/\\]|;\S)`, 'gu')

function linkOf(match: RegExpMatchArray): FileLink | null {
  const [, path, line, column, hash, paren, parenColumn] = match
  const at = line ?? hash ?? paren
  if (!at && !/[\\/]/.test(path)) return null
  const number = (text: string | undefined): number | undefined => (text === undefined ? undefined : Number(text))
  return { path, ...(at && { line: number(at) }), ...((column ?? parenColumn) && { column: number(column ?? parenColumn) }) }
}

/** The file a text names, when it names nothing else. */
export function fileLink(text: string): FileLink | null {
  const match = text.length <= 400 && !/^\w+:\/\//.test(text) ? WHOLE.exec(text.trim()) : null
  return match && linkOf(match)
}

/** A sentence in pieces, each file it names apart. */
export function splitFiles(text: string): (string | { text: string; link: FileLink })[] {
  const parts: (string | { text: string; link: FileLink })[] = []
  let at = 0
  for (const match of text.matchAll(INSIDE)) {
    const link = linkOf(match)
    if (!link) continue
    if (match.index > at) parts.push(text.slice(at, match.index))
    parts.push({ text: match[0], link })
    at = match.index + match[0].length
  }
  if (at < text.length) parts.push(text.slice(at))
  return parts
}

const slashed = (path: string): string => path.replaceAll('\\', '/')

/** The path from `root`, or null for a file elsewhere. Windows compares without case. */
export function insideOf(root: string, path: string): string | null {
  const [folder, file] = [slashed(root).replace(/^\/\/\?\//, '').replace(/\/+$/, ''), slashed(path)]
  if (!/^([A-Za-z]:|\/)/.test(file)) {
    const parts: string[] = []
    for (const part of file.split('/')) {
      if (part === '..') {
        if (parts.length === 0) return null
        parts.pop()
      } else if (part && part !== '.') parts.push(part)
    }
    return parts.join('/') || null
  }
  const windows = /^[A-Za-z]:/.test(folder)
  const same = windows ? file.toLowerCase().startsWith(`${folder.toLowerCase()}/`) : file.startsWith(`${folder}/`)
  return same ? file.slice(folder.length + 1) : null
}
