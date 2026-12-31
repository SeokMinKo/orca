import { expect, test } from 'vitest'
import { inOrder } from './progress'

const call = (id: string) => ({ id, name: 'Read', target: id, status: 'done' })

test('a reply is shown in the order it happened and no text is lost', () => {
  const think = { thinking: 'hm', at: 1, ms: 5 }
  const reply = { content: '가😀\n\nDone, and more', toolCalls: [call('a'), call('b')], progress: [think, { text: 3 }, { tool: 'a' }, { tool: 'b' }, { tool: 'gone' }, { text: 6 }] }
  expect(inOrder(reply)).toEqual([[think], '가😀', [{ call: call('a') }, { call: call('b') }], '\n\nDone', ', and more'])
  expect(inOrder({ content: 'old', toolCalls: [call('a')] })).toEqual(['old'])
})
