import { expect, it } from 'vitest'
import { looksLikeCommand, quoted, webAddress } from './chat-selection'

it('quotes every line, also an empty one', () => {
  expect(quoted('  one\n\ntwo\r\nthree\n')).toBe('> one\n>\n> two\n> three')
})

it.each([
  ['https://example.com/a?b=1', 'https://example.com/a?b=1'],
  [' http://localhost:3000 ', 'http://localhost:3000'],
  ['javascript:alert(1)', null],
  ['JaVaScRiPt:alert(1)//https://example.com', null],
  ['data:text/html,<script>1</script>', null],
  ['file:///etc/passwd', null],
  ['https://', null],
  ['see https://example.com', null],
  ['https://example.com\njavascript:alert(1)', null]
])('takes only a whole http(s) address: %s', (text, address) => {
  expect(webAddress(text)).toBe(address)
})

it.each([
  'git push origin main', '$ npm run build', 'ls', './scripts/build.sh', '~/bin/tool --verbose', '/usr/local/bin/node', 'C:\\Tools\\run.exe /q',
  'foo --bar baz', 'cat a.txt | wc -l', 'mkdir out && cd out', 'Get-ChildItem -Recurse', 'npx vitest run\nnpx tsc --noEmit'
])('takes %s for a command', (text) => expect(looksLikeCommand(text)).toBe(true))

it.each([
  '', 'Read the notes first.', '이 함수는 git push 전에 실행됩니다', 'https://example.com/--flag', 'Well - this is prose', 'a | b', 'HMAC signatures protect it'
])('does not take %s for a command', (text) => expect(looksLikeCommand(text)).toBe(false))
