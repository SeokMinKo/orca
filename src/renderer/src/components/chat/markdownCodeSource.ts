type MarkdownNode = {
  type: string
  children?: MarkdownNode[]
  value?: string
  position?: { start: { offset?: number }; end: { offset?: number } }
}

export type CodeSource = { version: symbol; text: string }
export type CodeSources = Map<number, CodeSource>

const ending = /^(?:\r\n|\r|\n)/
const linesAndEndings = /(\r\n|\r|\n)/
const openingFence = /^(?:`{3,}|~{3,})/

function codeText(value: string, source: string, start: number, end: number): string {
  const raw = source.slice(start, end)
  const fence = openingFence.exec(raw)?.[0]
  const sourceLines = raw.split(linesAndEndings).slice(fence ? 2 : 0)
  if (fence && value === '' && sourceLines.length < 2) return ''
  const parts = value.split(linesAndEndings)
  const body = parts.map((part, index) => {
    if (index % 2 !== 0 || !part.includes('\ufffd')) return part
    // Markdown replaces nulls. Restore them at the corresponding suffix of the source line.
    const line = sourceLines[index] ?? ''
    const offset = line.length - part.length
    return part.replace(/\ufffd/g, (char, column: number) => line[offset + column] === '\0' ? '\0' : char)
  }).join('')
  const nextLine = sourceLines[parts.length + 1]
  // The delimiter's preceding line break is structural. At an open end, keep a source line break.
  if (fence && nextLine?.replace(/[ \t]+$/, '').endsWith(fence)) return body
  if (sourceLines.length === 0) return body
  return body + (sourceLines[parts.length] ?? ending.exec(source.slice(end, end + 2))?.[0] ?? '')
}

export function collectCodeSources(tree: MarkdownNode, source: string, blocks: CodeSources): void {
  const start = tree.position?.start.offset
  const end = tree.position?.end.offset
  if (tree.type === 'code' && tree.value !== undefined && start !== undefined && end !== undefined) {
    blocks.set(start, { version: Symbol(), text: codeText(tree.value, source, start, end) })
  }
  tree.children?.forEach((child) => collectCodeSources(child, source, blocks))
}
