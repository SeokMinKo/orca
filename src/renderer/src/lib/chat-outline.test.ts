import { expect, it } from 'vitest'
import type { Message } from './ipc'
import { turnsOf } from './chat-outline'

const message = (id: number, role: Message['role'], content: string, more: Partial<Message> = {}): Message =>
  ({ id, threadId: 1, role, content, tools: [], status: 'done', error: null, durationMs: null, createdAt: id * 1000, ...more })

it('numbers the questions and says what happened in each turn', () => {
  expect(turnsOf([
    message(1, 'assistant', 'A greeting before any question'),
    message(2, 'user', '\n  First line  \nsecond'),
    message(3, 'assistant', 'Here:\n```ts\nx\n```'),
    message(4, 'user', 'Run it'),
    message(5, 'assistant', 'ok', { toolCalls: [{ id: 'a', name: 'Bash', target: 'ls', status: 'failed' }] }),
    message(6, 'user', '   '),
    message(7, 'assistant', '', { status: 'failed', error: 'gone', tools: ['Read a'] }),
    message(8, 'user', 'Last')
  ])).toEqual([
    { id: 2, number: 1, summary: 'First line', text: '\n  First line  \nsecond', createdAt: 2000, code: true, tools: false, failed: false },
    { id: 4, number: 2, summary: 'Run it', text: 'Run it', createdAt: 4000, code: false, tools: true, failed: true },
    { id: 6, number: 3, summary: '(빈 질문)', text: '   ', createdAt: 6000, code: false, tools: true, failed: true },
    { id: 8, number: 4, summary: 'Last', text: 'Last', createdAt: 8000, code: false, tools: false, failed: false }
  ])
})
