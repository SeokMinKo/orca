export type DiffLine = {
  kind: 'context' | 'added' | 'removed' | 'note'
  text: string
  oldLine: number | null
  newLine: number | null
}
export type DiffHunk = { header: string; lines: DiffLine[] }
export type DiffFile = {
  path: string
  oldPath: string | null
  change: 'modified' | 'added' | 'deleted' | 'renamed'
  binary: boolean
  added: number
  removed: number
  hunks: DiffHunk[]
}

const ESCAPES: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11 }

/** Git quotes unusual names as C strings, with each byte outside ASCII in octal. */
export function unquotePath(raw: string): string {
  const path = raw.replace(/\t$/, '')
  if (!path.startsWith('"') || !path.endsWith('"')) {
    return path
  }
  const bytes: number[] = []
  const encoder = new TextEncoder()
  for (const token of path.slice(1, -1).match(/\\[0-7]{3}|\\.|[^\\]+/g) ?? []) {
    if (/^\\[0-7]{3}$/.test(token)) {
      bytes.push(parseInt(token.slice(1), 8))
    } else if (token.startsWith('\\')) {
      bytes.push(ESCAPES[token[1]] ?? token.charCodeAt(1))
    } else {
      bytes.push(...encoder.encode(token))
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}

const side = (raw: string): string | null => {
  const path = unquotePath(raw)
  return path === '/dev/null' ? null : path.replace(/^[ab]\//, '')
}

/** "a/x b/x": without a rename both halves are equal, which finds the split even with spaces. */
function headerPath(rest: string): string {
  if (rest.startsWith('"')) {
    return side(rest.slice(0, rest.indexOf('" ') + 1)) ?? rest
  }
  return rest.slice(0, (rest.length - 1) / 2).replace(/^a\//, '')
}

export function parsePatch(patch: string): DiffFile[] {
  const files: DiffFile[] = []
  let file: DiffFile | undefined
  let hunk: DiffHunk | undefined
  let oldLeft = 0
  let newLeft = 0
  let oldLine = 0
  let newLine = 0
  for (const line of patch.split('\n')) {
    // Counts from the hunk header decide what is content: a removed "-- x" line looks like a file header.
    if (file && hunk && (oldLeft > 0 || newLeft > 0) && !line.startsWith('\\')) {
      const mark = line[0]
      const text = line.slice(1)
      if (mark === '+') {
        hunk.lines.push({ kind: 'added', text, oldLine: null, newLine: newLine++ })
        file.added++
        newLeft--
      } else if (mark === '-') {
        hunk.lines.push({ kind: 'removed', text, oldLine: oldLine++, newLine: null })
        file.removed++
        oldLeft--
      } else {
        hunk.lines.push({ kind: 'context', text, oldLine: oldLine++, newLine: newLine++ })
        oldLeft--
        newLeft--
      }
      continue
    }
    if (line.startsWith('diff --git ')) {
      file = {
        path: headerPath(line.slice(11)),
        oldPath: null,
        change: 'modified',
        binary: false,
        added: 0,
        removed: 0,
        hunks: []
      }
      hunk = undefined
      files.push(file)
      continue
    }
    if (!file) {
      continue
    }
    const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (range) {
      oldLine = Number(range[1])
      oldLeft = Number(range[2] ?? 1)
      newLine = Number(range[3])
      newLeft = Number(range[4] ?? 1)
      hunk = { header: line, lines: [] }
      file.hunks.push(hunk)
    } else if (line.startsWith('\\') && hunk) {
      hunk.lines.push({ kind: 'note', text: line.slice(2), oldLine: null, newLine: null })
    } else if (line.startsWith('new file')) {
      file.change = 'added'
    } else if (line.startsWith('deleted file')) {
      file.change = 'deleted'
    } else if (line.startsWith('rename from ')) {
      file.change = 'renamed'
      file.oldPath = unquotePath(line.slice(12))
    } else if (line.startsWith('rename to ')) {
      file.path = unquotePath(line.slice(10))
    } else if (line.startsWith('--- ')) {
      file.path = side(line.slice(4)) ?? file.path
    } else if (line.startsWith('+++ ')) {
      file.path = side(line.slice(4)) ?? file.path
    } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      file.binary = true
    }
  }
  return files
}
