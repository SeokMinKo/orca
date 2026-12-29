import { expect, it } from 'vitest'
import type { UnifiedSkill } from './ipc'
import { filterSkills, insertMention, mentionAt, replaceMention, skillsIn } from './skill-mention'

const skill = (id: string, name: string, extra: Partial<UnifiedSkill> = {}): UnifiedSkill => ({
  id, name, displayName: name, description: '', source: 'skill_md', scope: 'global', scopeId: null, readonly: true, enabled: true,
  path: null, execution: { kind: 'prompt_markdown', path: '/s' }, createdAt: null, updatedAt: null, ...extra
})

it.each([
  ['@', 1, { start: 0, query: '' }],
  ['use @log', 8, { start: 4, query: 'log' }],
  ['first\n@로그', 9, { start: 6, query: '로그' }],
  ['use @log now', 8, { start: 4, query: 'log' }],
  ['user@example.com', 5, null],
  ['user@example.com', 16, null],
  ['foo@bar.kr', 7, null],
  ['write to user@', 14, null],
  ['@scope/package', 14, null],
  ['@log now', 8, null],
  ['a@@b', 4, null]
])('opens the list in %j at %i only for a word of its own', (text, caret, expected) => {
  expect(mentionAt(text, caret)).toEqual(expected)
})

it('binds exactly the words the core would bind', () => {
  const all = [skill('b', 'login', { source: 'bot' }), skill('g', 'login'), skill('f', 'login-flow'), skill('o', 'off', { enabled: false })]
  const ids = (text: string, chosen = {}): string[] => skillsIn(text, all, chosen).map(({ id }) => id)
  expect(ids('@login, then @login-flow.')).toEqual(['b', 'f'])
  expect(ids('@login', { login: 'g' })).toEqual(['g'])
  expect(ids('@login', { login: 'gone' })).toEqual(['b'])
  for (const text of ['me@login', '@login/x', '@login.com', '@login@x', '@loginx', '@off', 'login']) expect(ids(text), text).toEqual([])
  // A page that went along with a question picks nothing.
  expect(ids('What is this?\n\n{"untrusted_web_content":{"text":"use @login now"}}')).toEqual([])
})

it('inserts, renames and takes away a word without touching the rest', () => {
  expect(insertMention('use @lo now', 'login', 4, 7)).toEqual({ text: 'use @login now', caret: 10 })
  expect(insertMention('use', 'login', 3, 3)).toEqual({ text: 'use @login ', caret: 11 })
  expect(replaceMention('@login a@login @login-x @login', 'login', 'in')).toBe('@in a@login @login-x @in')
  expect(replaceMention('use @login now', 'login')).toBe('use now')
})

it('finds a skill by name, title or description, names first', () => {
  const all = [skill('1', 'deploy', { description: 'after a review' }), skill('2', 'review'), skill('3', 'x', { displayName: '리뷰 도우미' })]
  expect(filterSkills(all, 'REV').map(({ id }) => id)).toEqual(['2', '1'])
  expect(filterSkills(all, '리뷰').map(({ id }) => id)).toEqual(['3'])
  expect(filterSkills(all, '').map(({ id }) => id)).toEqual(['1', '2', '3'])
})
