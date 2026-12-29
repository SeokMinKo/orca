import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { countMatches, findMatches, highlight, splitText } from './textHighlight'

const html = (node: ReactNode): string => renderToStaticMarkup(createElement('div', null, node)).slice(5, -6)
const marked = (node: ReactNode): string[] => [...html(node).matchAll(/<mark data-match="start">(.*?)<\/mark>/g)].map(([, text]) => text)

it.each([
  ['.*+?[]()', 'a .*+?[]() b', ['.*+?[]()']],
  ['(a+)+$', '(a+)+$ and aaaa', ['(a+)+$']],
  ['\\', 'C:\\dir\\x', ['\\', '\\']],
  ['"', 'say "hi"', ['"', '"']],
  ['검색', '대화 검색과 검색어', ['검색', '검색']],
  ['👩‍💻', 'by 👩‍💻!', ['👩‍💻']],
  ['aa', 'aaaaa', ['aa', 'aa']],
  ['two words', 'two\nwords', ['two\nwords']],
  ['', 'text', []],
  ['   ', 'a   b', []]
])('finds %j as plain text', (query, text, found) => {
  expect(findMatches(text, query).map(([from, to]) => text.slice(from, to))).toEqual(found)
  expect(splitText(text, query).map((part) => part.text).join('')).toBe(text)
})

it('respects case, and keeps offsets where lower case is longer than the original', () => {
  expect(findMatches('Error error ERROR', 'error')).toHaveLength(3)
  expect(findMatches('Error error ERROR', 'error', true)).toEqual([[6, 11]])
  const text = 'İİ İstanbul end'
  expect(findMatches(text, 'END').map(([from, to]) => text.slice(from, to))).toEqual(['end'])
})

it('never turns text into markup', () => {
  const text = 'x <script>alert(1)</script> <img src=x onerror=alert(1)>'
  const out = html(highlight(text, { query: '<script>', caseSensitive: false }))
  expect(out).toBe('x <mark data-match="start">&lt;script&gt;</mark>alert(1)&lt;/script&gt; &lt;img src=x onerror=alert(1)&gt;')
})

it('marks inside elements, keeps their structure, and joins a match that crosses inline ones', () => {
  const tree = createElement('div', null,
    createElement('p', null, 'use the ', createElement('strong', null, 'big'), ' red button'),
    createElement('pre', null, createElement('code', { className: 'language-ts' }, 'const red = 1')))
  expect(html(highlight(tree, { query: 'the big red', caseSensitive: false }))).toBe(
    '<div><p>use <mark data-match="start">the </mark><strong><mark data-match="more">big</mark></strong><mark data-match="more"> red</mark> button</p>' +
    '<pre><code class="language-ts">const red = 1</code></pre></div>')
  expect(marked(highlight(tree, { query: 'red', caseSensitive: false }))).toEqual(['red', 'red'])
  // The end of one paragraph and the start of the next are no phrase.
  expect(marked(highlight(tree, { query: 'buttonconst', caseSensitive: false }))).toEqual([])
})

it('hands back the same nodes when there is nothing to mark', () => {
  const tree: ReactElement = createElement('p', null, 'nothing here')
  expect(highlight(tree, { query: 'zzz', caseSensitive: false })).toBe(tree)
  expect(isValidElement(highlight('zzz', { query: 'zzz', caseSensitive: false }))).toBe(true)
})

it('stops at its limit and stays quick on hostile and long text', () => {
  const long = 'a'.repeat(400_000)
  expect(findMatches(long, 'a', false, 500)).toHaveLength(500)
  const started = performance.now()
  expect(countMatches(long, 'a'.repeat(500) + 'b', false, 500)).toBe(0)
  for (let turn = 0; turn < 200; turn++) highlight('Some words about needles in a haystack. '.repeat(100), { query: 'needle', caseSensitive: false })
  expect(performance.now() - started).toBeLessThan(1500)
})
