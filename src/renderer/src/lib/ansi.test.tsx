import { expect, it } from 'vitest'
import { mount } from '@/test-fixture'
import { AnsiText, parseAnsi } from './ansi'

const one = (text: string) => parseAnsi(text)[0]

it('reads 16, 256 and true colors, in both spellings', () => {
  expect(one('\x1b[31ma\x1b[92;104mb')).toEqual([{ text: 'a', fg: 1 }, { text: 'b', fg: 10, bg: 12 }])
  expect(one('\x1b[38;5;9ma\x1b[48;5;196mb\x1b[38;5;244mc')).toEqual([
    { text: 'a', fg: 9 }, { text: 'b', fg: 9, bg: 'rgb(255, 0, 0)' }, { text: 'c', fg: 'rgb(128, 128, 128)', bg: 'rgb(255, 0, 0)' }
  ])
  expect(one('\x1b[38;2;1;2;3;48;2;4;5;6ma')).toEqual([{ text: 'a', fg: 'rgb(1, 2, 3)', bg: 'rgb(4, 5, 6)' }])
  expect(one('\x1b[38:2::1:2:3ma\x1b[38:2:7:8:9mb')).toEqual([{ text: 'a', fg: 'rgb(1, 2, 3)' }, { text: 'b', fg: 'rgb(7, 8, 9)' }])
})

it('turns each style on and off', () => {
  const [all, some, none] = one('\x1b[1;2;3;4ma\x1b[22;23mb\x1b[mc')
  expect(all).toEqual({ text: 'a', bold: true, dim: true, italic: true, underline: true })
  expect(some).toMatchObject({ bold: false, dim: false, italic: false, underline: true })
  expect(none).toEqual({ text: 'c' })
  expect(one('\x1b[31;42ma\x1b[39;49mb')[1]).toEqual({ text: 'b', fg: undefined, bg: undefined })
})

it('ignores broken codes and never reads a color part as a style', () => {
  for (const code of ['38;5;999', '38;2;1;2', '38;2;300;1;1', '38', '38;9;1', '58;2;1;3;4', '58;5;1', '777', '>4;2', '?1', '1$']) {
    expect(one(`\x1b[${code}ma`), code).toEqual([{ text: 'a' }])
  }
})

it('drops everything else a terminal would act on', () => {
  const cases: Record<string, string> = {
    'title': '\x1b]0;evil\x07ok', 'link': '\x1b]8;;https://example.com\x1b\\ok\x1b]8;;\x1b\\', 'clipboard': '\x1b]52;c;ZXZpbA==\x9cok',
    'cut off title': 'ok\x1b]0;evil', 'device control': '\x1bPevil\x1b\\ok', 'application command': '\x1b_evil\x1b\\ok',
    'eight-bit title': '\x9d0;evil\x07ok', 'cursor': '\x1b[2J\x1b[H\x1b[10;5Ho\x1b[3Ak', 'mode': '\x1b[?1049h\x1b[?25lok', 'eight-bit cursor': '\x9b2Jok',
    'reset': '\x1bc\x1b(B\x1b7ok', 'cut off escape': 'ok\x1b[', 'lone escape': 'ok\x1b', 'controls': '\x00o\x08\x7f\x85k\r', 'reordering': '\u202eo\u2066k\u200f'
  }
  for (const [name, text] of Object.entries(cases)) {
    expect(parseAnsi(text).map((line) => line.map((span) => span.text).join('')), name).toEqual(['ok'])
  }
})

it('keeps the first two lines that show something, and a bounded part of each', () => {
  const texts = (text: string) => parseAnsi(text).map((line) => line.map((span) => span.text).join(''))
  expect(texts('\r\n \n\x1b[31mone\r\n\n\ttwo\nthree\nfour')).toEqual(['one', ' two'])
  expect(parseAnsi('\x1b[31mone\ntwo')[1]).toEqual([{ text: 'two', fg: 1 }])
  expect(texts('😀'.repeat(5000))).toEqual(['😀'.repeat(400)])
  expect(parseAnsi('\x1b[31ma'.repeat(5000))[0]).toHaveLength(400)
  expect(texts('')).toEqual([])
  expect(texts('\x1b[31m \x1b[0m')).toEqual([])
})

it('shows markup as text and creates nothing but spans', async () => {
  const hostile = '<script>alert(1)</script><img src=x onerror="alert(1)"> &amp; \x1b[1;31m<b>bold</b>'
  await mount(<div id="line"><AnsiText text={hostile} /></div>, () => null)
  const line = document.querySelector('#line')!
  expect(line.textContent).toBe('<script>alert(1)</script><img src=x onerror="alert(1)"> &amp; <b>bold</b>')
  expect([...new Set([...line.querySelectorAll('*')].map((node) => node.tagName))]).toEqual(['DIV', 'SPAN'])
  const styled = line.querySelectorAll('span')[1]
  expect([styled.textContent, styled.style.fontWeight, styled.style.color]).toEqual(['<b>bold</b>', '600', 'rgb(204, 0, 0)'])
})
