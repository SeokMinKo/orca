import { expect, it } from 'vitest'
import { mentions, typedMention } from './group-chat'

const members = [['plan', '기획봇'], ['dev', 'Dev'], ['dev-lead', 'Dev Lead'], ['rev', '리뷰봇']].map(([slug, name]) => ({ slug, name }))

// The cases of `a_text_calls_exactly_the_bots_it_names` in group_chat.rs: what is shown has to be what happens.
it.each([
  ['어때? @리뷰봇은 @기획봇', 'rev plan'], ['@dev lead then @DEV', 'dev-lead dev'], ['@모두 봐줘 @리뷰봇', 'plan dev dev-lead rev'],
  ['dev, look', ''], ['me@dev', ''], ['@developer', ''], ['@allow', ''], ['@', '']
])('finds who "%s" calls', (text, called) => expect(mentions(text, members).join(' ')).toBe(called))

it('completes only the word at the caret', () => {
  expect(typedMention('좋아, @개', 6)).toEqual({ from: 4, word: '개' })
  expect(typedMention('me@dev', 6)).toBeNull()
  expect(typedMention('@개발봇 이대로', 8)).toBeNull()
})
