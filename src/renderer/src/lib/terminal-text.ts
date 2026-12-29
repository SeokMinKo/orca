type Line = { isWrapped: boolean; translateToString: (trimRight?: boolean) => string }
export type Screen = { rows: number; buffer: { active: { length: number; viewportY: number; getLine: (y: number) => Line | undefined } } }

const LINES = 300

/** The latest lines up to the bottom of what shows. A line the screen broke is one again, so a secret in it is still recognized. */
export function screenText({ rows, buffer: { active } }: Screen): string {
  const end = Math.min(active.length, active.viewportY + rows)
  let from = Math.max(0, end - LINES)
  while (from > 0 && active.getLine(from)?.isWrapped) from--
  // Whatever the bottom edge cuts goes on below it.
  let to = end
  while (active.getLine(to)?.isWrapped) to++
  const lines: string[] = []
  for (let y = from; y < to; y++) {
    const line = active.getLine(y)
    const text = line?.translateToString(!active.getLine(y + 1)?.isWrapped) ?? ''
    if (line?.isWrapped && lines.length > 0) lines[lines.length - 1] += text
    else lines.push(text)
  }
  return lines.join('\n').trimEnd()
}
