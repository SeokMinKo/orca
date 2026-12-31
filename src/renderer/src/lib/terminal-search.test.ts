import { expect, it } from 'vitest'
import { findInTerminal, type Lines } from './terminal-search'

/** Lines of a terminal this wide; a Hangul letter takes two cells. */
function screen(columns: number, rows: { text: string; isWrapped?: boolean }[]): Lines {
  const lines = rows.map(({ text, isWrapped = false }) => {
    const cells = [...text].flatMap((char) => (/[가-힣]/.test(char) ? [[char, 2], ['', 0]] : [[char, 1]]) as [string, number][])
    while (cells.length < columns) cells.push(['', 1])
    return {
      isWrapped, length: columns, translateToString: () => cells.filter(([, width]) => width).map(([char]) => char || ' ').join(''),
      getCell: (x: number) => cells[x] && { getChars: () => cells[x][0], getWidth: () => cells[x][1] }
    }
  })
  return { length: lines.length, getLine: (y) => lines[y] }
}

it('finds text beside wide letters and across a broken line', () => {
  const buffer = screen(10, [{ text: '오류 Error' }, { text: 'x' }, { text: 'abcdefgher' }, { text: 'ror', isWrapped: true }])
  expect(findInTerminal(buffer, 'error', 10)).toEqual([{ row: 0, column: 5, length: 5 }, { row: 2, column: 8, length: 5 }])
  expect(findInTerminal(buffer, '류', 10)).toEqual([{ row: 0, column: 2, length: 2 }])
  expect(findInTerminal(buffer, '', 10)).toEqual([])
})
