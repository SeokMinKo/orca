import { expect, it } from 'vitest'
import { parseEnv } from '../skills/SkillsPage'
import { isStaged, isUnstaged } from '../git/GitPane'
import { matchFiles } from './CommandPalette'

it('ranks a file name above a folder that also matches', () => {
  const files = ['cart/readme.md', 'src/my-cart.ts', 'src/cart.ts', 'cart.ts/x', 'docs/a.md']
  expect(matchFiles(files, 'cart')).toEqual(['src/cart.ts', 'src/my-cart.ts', 'cart.ts/x', 'cart/readme.md'])
  expect(matchFiles(files, 'src CART my')).toEqual(['src/my-cart.ts'])
  expect(matchFiles(files, '  ')).toEqual([])
})

it('reads NAME=value lines, keeps values as typed and refuses anything else', () => {
  expect(parseEnv('A=1\n\n  B =x=y \n')).toEqual({ A: '1', B: 'x=y ' })
  expect(() => parseEnv('A=1\nnonsense')).toThrow()
})

it('puts a partly staged file in both lists and a conflict only in the unstaged one', () => {
  const file = (index: string, worktree: string) => ({ path: 'a', originalPath: null, index, worktree })
  const lists = (index: string, worktree: string) => [isStaged(file(index, worktree)), isUnstaged(file(index, worktree))]
  expect([lists('M', 'M'), lists('A', '.'), lists('?', '?'), lists('U', 'U')]).toEqual([
    [true, true], [true, false], [false, true], [false, true]
  ])
})
