import { expect, it } from 'vitest'
import { baseName, dirName, joinArgs, splitArgs, timeAgo } from './format'

it('splits quoted arguments and joins them back', () => {
  const args = ['-y', 'a b', "it's", '', '{prompt}']
  expect(splitArgs(`-y "a b" 'it'\\''s' '' {prompt}`)).toEqual(args)
  expect(splitArgs(joinArgs(args))).toEqual(args)
  expect(splitArgs('  ')).toEqual([])
  expect(() => splitArgs('"open')).toThrow('not closed')
})

it('shortens recent times', () => {
  expect([10_000, 5 * 60_000, 3 * 3_600_000, 49 * 3_600_000].map((ms) => timeAgo(0, ms))).toEqual([
    'now',
    '5m',
    '3h',
    '2d'
  ])
})

it('finds the last folder of a path from any system', () => {
  for (const [path, name] of [
    ['C:\\repo\\ws', 'ws'],
    ['C:\\repo\\ws\\', 'ws'],
    ['C:/repo/ws/', 'ws'],
    ['\\\\host\\share\\a b', 'a b'],
    ['/repo/ws', 'ws'],
    ['/repo/ws/', 'ws'],
    ['ws', 'ws'],
    ['/', '/']
  ]) {
    expect(baseName(path)).toBe(name)
  }
})

it('finds the folder of a file from any system', () => {
  for (const [path, folder] of [
    ['C:\\repo\\a.ts', 'C:\\repo'],
    ['src\\lib\\a.ts', 'src\\lib'],
    ['src/lib\\a.ts', 'src/lib'],
    ['src/lib/a.ts', 'src/lib'],
    ['/a.ts', ''],
    ['a.ts', '']
  ]) {
    expect(dirName(path)).toBe(folder)
  }
})
