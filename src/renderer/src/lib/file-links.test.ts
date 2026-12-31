import { expect, it } from 'vitest'
import { fileLink, insideOf, splitFiles } from './file-links'

it.each([
  ['src/a.ts:12', { path: 'src/a.ts', line: 12 }],
  ['src/a.ts:12:5', { path: 'src/a.ts', line: 12, column: 5 }],
  ['src\\ui\\App.tsx:3', { path: 'src\\ui\\App.tsx', line: 3 }],
  ['C:\\w\\shop\\a.rs:7', { path: 'C:\\w\\shop\\a.rs', line: 7 }],
  ['src/a.ts#L4-L9', { path: 'src/a.ts', line: 4 }],
  ['Program.cs(10,3)', { path: 'Program.cs', line: 10, column: 3 }],
  ['app/[id]/page.tsx', { path: 'app/[id]/page.tsx' }],
  ['문서/설명.md', { path: '문서/설명.md' }]
])('reads %s as a place in a file', (text, link) => expect(fileLink(text)).toEqual(link))

it.each(['Array.map', 'v1.2.3', 'https://example.com/a.ts', 'and/or', 'npm run build', 'package.json', '127.0.0.1:80'])(
  'leaves %s alone', (text) => expect(fileLink(text)).toBeNull())

it('finds files inside a sentence and keeps every character', () => {
  const text = 'See src/a.ts:12, then (lib/b.go) or https://example.com/x/y.html. Done e.g. now.'
  const parts = splitFiles(text)
  expect(parts.filter((part) => typeof part !== 'string').map((part) => part.text)).toEqual(['src/a.ts:12', 'lib/b.go'])
  expect(parts.map((part) => (typeof part === 'string' ? part : part.text)).join('')).toBe(text)
})

it('opens only what lies in the worktree', () => {
  expect(insideOf('C:\\W\\shop', 'c:/w/shop/src/a.ts')).toBe('src/a.ts')
  expect(insideOf('C:\\W\\shop', 'C:\\W\\shop2\\a.ts')).toBeNull()
  expect(insideOf('/w/shop', './src/../a.ts')).toBe('a.ts')
  expect(insideOf('/w/shop', '../secret.txt')).toBeNull()
  expect(insideOf('/w/shop', '/etc/hosts.conf')).toBeNull()
})
