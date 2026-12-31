type Cell = { getChars: () => string; getWidth: () => number }
type Line = { isWrapped: boolean; length: number; translateToString: (trimRight?: boolean) => string; getCell: (x: number) => Cell | undefined }
export type Lines = { length: number; getLine: (y: number) => Line | undefined }
/** `length` counts cells, as a selection of the terminal does. */
export type Hit = { row: number; column: number; length: number }

const MAX_HITS = 1000

/** Finds text in the screen and its history, also across lines the screen broke and beside wide letters. */
export function findInTerminal(buffer: Lines, query: string, columns: number): Hit[] {
  const wanted = query.toLowerCase()
  const hits: Hit[] = []
  if (!wanted) return hits
  for (let row = 0; row < buffer.length && hits.length < MAX_HITS;) {
    let next = row + 1
    while (buffer.getLine(next)?.isWrapped) next++
    let plain = ''
    for (let y = row; y < next; y++) plain += buffer.getLine(y)?.translateToString(false) ?? ''
    if (plain.toLowerCase().includes(wanted)) {
      // The cell of every character, for a wide letter takes two cells and an emoji several characters.
      let text = ''
      const cells: number[] = []
      for (let y = row; y < next; y++) {
        const line = buffer.getLine(y)
        for (let x = 0; line && x < line.length; x++) {
          const cell = line.getCell(x)
          if (!cell || cell.getWidth() === 0) continue
          const chars = (cell.getChars() || ' ').toLowerCase()
          for (let i = 0; i < chars.length; i++) cells.push((y - row) * columns + x)
          text += chars
        }
      }
      cells.push((next - row) * columns)
      for (let at = text.indexOf(wanted); at >= 0 && hits.length < MAX_HITS; at = text.indexOf(wanted, at + wanted.length)) {
        const [from, to] = [cells[at], cells[at + wanted.length]]
        hits.push({ row: row + Math.floor(from / columns), column: from % columns, length: Math.max(1, to - from) })
      }
    }
    row = next
  }
  return hits
}
