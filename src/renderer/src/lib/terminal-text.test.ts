import { expect, it } from 'vitest'
import { screenText } from './terminal-text'

const COLS = 20
/** A screen of `COLS` columns, as xterm keeps it: padded rows, and a mark on those that go on. */
function screen(text: string, rows = 100, viewportY = 0) {
  const lines = text.split('\n').flatMap((line) =>
    (line.match(new RegExp(`.{1,${COLS}}`, 'g')) ?? ['']).map((part, index) => ({ part, isWrapped: index > 0 })))
  const at = (y: number) => {
    const line = lines[y]
    return line && { isWrapped: line.isWrapped, translateToString: (trim?: boolean) => (trim ? line.part.trimEnd() : line.part.padEnd(COLS)) }
  }
  return { rows, buffer: { active: { length: lines.length, viewportY, getLine: at } } }
}

it('gives a line the screen broke in one piece, so a secret in it is recognized', () => {
  const text = `$ env\nTOKEN=${'gh'}p_${'0123456789abcdef'.repeat(2)}\nnext`
  expect(screenText(screen(text))).toBe(text)
  expect(screenText(screen('\n\nlast\n\n'))).toBe('\n\nlast')
})

it('never cuts through a broken line at either edge', () => {
  const secret = 'x'.repeat(COLS * 3)
  expect(screenText(screen(`${secret}\nend`, 2))).toBe(secret)
  const long = Array.from({ length: 299 }, (_, i) => `l${i}`).join('\n')
  expect(screenText(screen(`old\n${secret}\n${long}`, 400)).split('\n')[0]).toBe(secret)
})
