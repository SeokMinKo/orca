import { expect, it } from 'vitest'
import { colorCode, languageOf } from './code-language'

it.each([
  ['go', 'func main() { // hi\n  s := `a\nb`\n}', { 'tok-keyword': 'func', 'tok-comment': '// hi', 'tok-string': '`a' }],
  ['yaml', 'name: "x" # note\non: true', { 'tok-propertyName': 'name', 'tok-string': '"x"', 'tok-comment': '# note', 'tok-atom': 'true' }],
  ['powershell', '$a = 1 <# x\ny #>\nif ($a) {}', { 'tok-propertyName': '$a', 'tok-comment': '<# x', 'tok-keyword': 'if' }],
  ['ts', 'const a = 1', { 'tok-keyword': 'const' }]
])('colours %s and loses no character', (name, code, wanted) => {
  const tokens = colorCode(code, name)!
  expect(tokens.map((token) => token.text).join('')).toBe(code)
  for (const [className, text] of Object.entries(wanted)) {
    expect(tokens.find((token) => token.className.split(' ').includes(className))?.text, className).toBe(text)
  }
})

it('goes by the whole name of files without an extension', () => {
  expect(languageOf('docker/Dockerfile')).not.toBeNull()
  expect(languageOf('C:\\w\\Cargo.lock')).not.toBeNull()
  expect(languageOf('notes.constructor')).toBeNull()
  expect(colorCode('x', 'text')).toBeNull()
})
