import type { CSSProperties } from 'react'
import { TERMINAL_THEMES, useIsDark } from './theme'

/** A number is one of the 16 theme colors. */
type Color = number | string
type Style = { fg?: Color; bg?: Color; bold?: boolean; dim?: boolean; italic?: boolean; underline?: boolean }
export type AnsiSpan = Style & { text: string }

const MAX_LINES = 2
const MAX_LINE_CHARS = 400
// CSI; then OSC, DCS, SOS, PM and APC with all they carry, also when cut off; then any other escape.
const ESCAPE =
  /(?:\x1b\[|\x9b)([\x30-\x3f]*)([\x20-\x2f]*)([\x40-\x7e]?)|(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c)?|\x1b[\x20-\x2f]*[\x30-\x7e]?/g
// Also marks that reorder text, which could make a line read as something else.
const INVISIBLE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g

const byte = (text: string | undefined): number | undefined => {
  const value = Number(text ?? NaN)
  return Number.isInteger(value) && value >= 0 && value <= 255 ? value : undefined
}

function rgb(parts: string[]): string | undefined {
  const [r, g, b] = parts.map(byte)
  return r === undefined || g === undefined || b === undefined ? undefined : `rgb(${r}, ${g}, ${b})`
}

function indexed(n: number | undefined): Color | undefined {
  if (n === undefined || n < 16) {
    return n
  }
  if (n > 231) {
    const gray = 8 + (n - 232) * 10
    return `rgb(${gray}, ${gray}, ${gray})`
  }
  const level = (step: number): number => (step ? 55 + step * 40 : 0)
  const cube = n - 16
  return `rgb(${level(Math.floor(cube / 36))}, ${level(Math.floor(cube / 6) % 6)}, ${level(cube % 6)})`
}

/** Select Graphic Rendition. An unknown or broken code changes nothing. */
function restyle(old: Style, params: string): Style {
  let style = { ...old }
  const codes = params.split(';')
  for (let i = 0; i < codes.length; i++) {
    const [head, ...sub] = codes[i].split(':')
    const code = Number(head)
    if (code === 38 || code === 48 || code === 58) {
      const rest = sub.length > 0 ? sub : codes.slice(i + 1)
      const direct = rest[0] === '2'
      if (!direct && rest[0] !== '5') {
        break
      }
      // 38:2:<color space>:r:g:b has one part more than 38;2;r;g;b.
      const at = direct && sub.length > 4 ? 2 : 1
      const color = direct ? rgb(rest.slice(at, at + 3)) : indexed(byte(rest[1]))
      if (sub.length === 0) {
        i += direct ? 4 : 2
      }
      if (color !== undefined && code !== 58) {
        style[code === 38 ? 'fg' : 'bg'] = color
      }
    } else if (code === 0) {
      style = {}
    } else if (code === 1) {
      style.bold = true
    } else if (code === 2) {
      style.dim = true
    } else if (code === 3) {
      style.italic = true
    } else if (code === 4) {
      style.underline = sub[0] !== '0'
    } else if (code === 22) {
      style.bold = style.dim = false
    } else if (code === 23) {
      style.italic = false
    } else if (code === 24) {
      style.underline = false
    } else if (code === 39) {
      style.fg = undefined
    } else if (code === 49) {
      style.bg = undefined
    } else if (code >= 30 && code <= 37) {
      style.fg = code - 30
    } else if (code >= 40 && code <= 47) {
      style.bg = code - 40
    } else if (code >= 90 && code <= 97) {
      style.fg = code - 82
    } else if (code >= 100 && code <= 107) {
      style.bg = code - 92
    }
  }
  return style
}

/** The first lines that show anything, as plain text with a style. Everything else a terminal would act on is dropped. */
export function parseAnsi(text: string): AnsiSpan[][] {
  const lines: AnsiSpan[][] = [[]]
  let style: Style = {}
  const add = (part: string): void => {
    part.split('\n').forEach((piece, index) => {
      if (index > 0) {
        lines.push([])
      }
      const clean = piece.replace(/\t/g, ' ').replace(INVISIBLE, '')
      if (clean) {
        lines.at(-1)!.push({ ...style, text: clean })
      }
    })
  }
  let from = 0
  for (const match of text.matchAll(ESCAPE)) {
    add(text.slice(from, match.index))
    from = match.index + match[0].length
    const [, params, between, final] = match
    if (final === 'm' && !between && /^[\d;:]*$/.test(params)) {
      style = restyle(style, params)
    }
  }
  add(text.slice(from))
  return lines.filter((line) => line.some((span) => span.text.trim())).slice(0, MAX_LINES).map(clamp)
}

function clamp(line: AnsiSpan[]): AnsiSpan[] {
  let room = MAX_LINE_CHARS
  return line.flatMap((span) => {
    const chars = [...span.text].slice(0, room)
    room -= chars.length
    return chars.length > 0 ? [{ ...span, text: chars.join('') }] : []
  })
}

const NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'brightBlack', 'brightRed',
  'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'] as const

/** One or two lines of a program's output. Its text only ever becomes text nodes. */
export function AnsiText({ text }: { text: string }) {
  const theme = TERMINAL_THEMES[useIsDark() ? 'dark' : 'light']
  const paint = (color: Color | undefined): string | undefined => (typeof color === 'number' ? theme[NAMES[color]] : color)
  const css = ({ fg, bg, bold, dim, italic, underline }: Style): CSSProperties => ({
    color: paint(fg),
    backgroundColor: paint(bg),
    fontWeight: bold ? 600 : undefined,
    opacity: dim ? 0.6 : undefined,
    fontStyle: italic ? 'italic' : undefined,
    textDecorationLine: underline ? 'underline' : undefined
  })
  return parseAnsi(text).map((line, index) => (
    <div key={index} className="truncate whitespace-pre" title={line.map((span) => span.text).join('')}>
      {line.map((span, i) => <span key={i} style={css(span)}>{span.text}</span>)}
    </div>
  ))
}
