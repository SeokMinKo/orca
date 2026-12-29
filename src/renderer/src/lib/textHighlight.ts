import { cloneElement, createElement, Fragment, isValidElement, type ReactElement, type ReactNode } from 'react'

export type Highlight = { query: string; caseSensitive: boolean }
type Range = [from: number, to: number]

/** Marks in one text; more of them help nobody and slow the page down. */
export const MAX_IN_TEXT = 500

/** Lower case, with the place in the original of every character where the two differ in length. */
function fold(text: string): { text: string; at: ((index: number) => number) | null } {
  const lower = text.toLowerCase()
  if (lower.length === text.length) return { text: lower, at: null }
  let folded = ''
  const places: number[] = []
  let place = 0
  for (const char of text) {
    const small = char.toLowerCase()
    for (let i = 0; i < small.length; i++) places.push(place)
    folded += small
    place += char.length
  }
  places.push(place)
  return { text: folded, at: (index) => places[index] }
}

/** A line break counts as a space, as it shows. Length stays the same. */
const plain = (text: string): string => text.replace(/[\n\r\t\u00a0]/g, ' ')

/** Where `query` stands in `text`, letter by letter: it is never a pattern. */
export function findMatches(text: string, query: string, caseSensitive = false, limit = MAX_IN_TEXT): Range[] {
  if (!query.trim()) return []
  const hay = caseSensitive ? { text: plain(text), at: null } : fold(plain(text))
  const needle = caseSensitive ? plain(query) : plain(query).toLowerCase()
  const found: Range[] = []
  let from = hay.text.indexOf(needle)
  while (from >= 0 && found.length < limit) {
    const to = from + needle.length
    const range: Range = hay.at ? [hay.at(from), hay.at(to)] : [from, to]
    if (range[1] > range[0]) found.push(range)
    from = hay.text.indexOf(needle, to)
  }
  return found
}

export const countMatches = (...args: Parameters<typeof findMatches>): number => findMatches(...args).length

export function splitText(text: string, query: string, caseSensitive = false): { text: string; match: boolean }[] {
  const parts: { text: string; match: boolean }[] = []
  let at = 0
  for (const [from, to] of findMatches(text, query, caseSensitive)) {
    if (from > at) parts.push({ text: text.slice(at, from), match: false })
    parts.push({ text: text.slice(from, to), match: true })
    at = to
  }
  return at < text.length ? [...parts, { text: text.slice(at), match: false }] : parts
}

/** Everything else starts a line of its own, so no phrase runs across its edge. */
const INLINE = new Set(['a', 'b', 'code', 'del', 'em', 'i', 'mark', 's', 'span', 'strong', 'sub', 'sup'])
const EDGE = '\0'
type Parent = ReactElement<{ children?: ReactNode }>

/**
 * The same nodes with every match in a `<mark>`. Only strings are split, so whatever stood there as text stays
 * text. A match across inline elements gets one mark in each: the first is the `start`, the others are `more`.
 */
export function highlight(node: ReactNode, find: Highlight | undefined): ReactNode {
  if (!find?.query.trim()) return node
  let text = ''
  const read = (part: ReactNode): void => {
    if (typeof part === 'string' || typeof part === 'number') text += part
    else if (Array.isArray(part)) part.forEach(read)
    else if (isValidElement(part)) {
      const edge = typeof part.type === 'string' && !INLINE.has(part.type) ? EDGE : ''
      text += edge
      read((part as Parent).props.children)
      text += edge
    }
  }
  read(node)
  const ranges = findMatches(text, find.query, find.caseSensitive)
  if (ranges.length === 0) return node

  let at = 0
  let next = 0
  const leaf = (value: string): ReactNode => {
    const start = at
    const end = (at += value.length)
    const parts: ReactNode[] = []
    let done = start
    while (next < ranges.length && ranges[next][0] < end) {
      const [from, to] = ranges[next]
      const [left, right] = [Math.max(from, start), Math.min(to, end)]
      if (left > done) parts.push(value.slice(done - start, left - start))
      parts.push(createElement('mark', { 'data-match': from >= start ? 'start' : 'more' }, value.slice(left - start, right - start)))
      done = right
      if (to > end) break
      next++
    }
    if (parts.length === 0) return value
    if (done < end) parts.push(value.slice(done - start))
    return createElement(Fragment, { key: `match-${start}` }, ...parts)
  }
  const write = (part: ReactNode): ReactNode => {
    if (typeof part === 'string' || typeof part === 'number') return leaf(String(part))
    if (Array.isArray(part)) {
      const parts = part.map(write)
      return parts.some((one, i) => one !== part[i]) ? parts : part
    }
    if (!isValidElement(part)) return part
    const edge = typeof part.type === 'string' && !INLINE.has(part.type) ? 1 : 0
    at += edge
    const { children } = (part as Parent).props
    const changed = write(children)
    at += edge
    if (changed === children) return part
    // Spread, as they were written: a list would need keys.
    return cloneElement(part, undefined, ...(Array.isArray(changed) ? changed : [changed]))
  }
  return write(node)
}
