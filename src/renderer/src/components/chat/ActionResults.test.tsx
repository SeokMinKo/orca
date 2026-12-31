import { emit } from '@tauri-apps/api/event'
import { act } from 'react'
import { beforeEach, expect, it } from 'vitest'
import type { ActionRunResult, PlaybackState } from '@/lib/browser'
import { useActionResults } from '@/lib/action-results'
import { chatOf, fill, message, mount, press, workspace } from '@/test-fixture'
import { shows } from '@/test-setup'
import { ChatPane } from './ChatPane'

const result = (more: Partial<ActionRunResult> = {}) => ({
  status: 'completed', runId: 'run-1', actionId: 'act-1', actionName: 'mail', displayName: '메일 확인', mode: 'hybrid', durationMs: 1200, stepCount: 2, completedSteps: 2,
  healedSteps: 0, resumable: false, autonomousUsed: true, aiCalls: 2, outputs: { subject: '<img src=x onerror=alert(1)>', rows: [{ a: 1 }] },
  recovery: { applied: true, newVersion: 4 }, chatContext: { sessionId: '1', skillSlug: 'mail' }, ...more
}) as ActionRunResult
const play = (status: PlaybackState['status'], runId = 'run-1') => act(async () => emit('browser:playback-state', { status, runId } as PlaybackState))
const end = (more?: Partial<ActionRunResult>) => act(async () => emit('browser:action-run-completed', result(more)))
const cards = () => [...document.querySelectorAll<HTMLElement>('[aria-label^="브라우저 액션 결과"]')]

function Chat() {
  useActionResults()
  return <ChatPane kind="worktree" scope={workspace} placeholder="Ask" />
}
const old = [message(1, 'user', 'Hi'), message(2, 'assistant', 'Hello')]
beforeEach(() => { document.body.replaceChildren() })

it('brings the result of a browser action that had stopped back to its chat, once and as plain text', async () => {
  await mount(<Chat />, chatOf(old))
  await play('running')
  await play('takeover_required')
  await play('running')
  await end()
  await end()
  expect(cards()).toHaveLength(1)
  for (const text of ['메일 확인', '완료', '<img src=x onerror=alert(1)>', '[{"a":1}]', '2회 AI 자율 이어가기', '회귀 보강 v4']) await shows(text, cards()[0])
  expect(document.querySelector('img')).toBeNull()
  // It comes after what was said before it.
  expect(document.querySelector('[data-message-id="2"]')!.compareDocumentPosition(cards()[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
})

it('leaves out what the turn has itself, what may still go on and what belongs to no or another chat', async () => {
  await mount(<Chat />, chatOf(old))
  await play('running')
  await end()
  await play('running', 'run-2')
  await play('failed', 'run-2')
  await end({ runId: 'run-2', status: 'failed', resumable: true })
  await end({ runId: 'run-3', chatContext: { sessionId: '99' } })
  await end({ runId: 'run-4', chatContext: undefined })
  expect(cards()).toEqual([])
  await play('running', 'run-2')
  await end({ runId: 'run-2' })
  expect(cards()).toHaveLength(1)
})

it('shows the result in a chat whose first message never went out', async () => {
  await mount(<Chat />, chatOf([]))
  await play('takeover_required')
  await end()
  expect(cards()).toHaveLength(1)
})

it('shows the result after creating a brand-new thread whose submission stops on takeover', async () => {
  let created = false
  const fresh = { id: 1, kind: 'worktree', scope: workspace, title: 'Chat', agentId: 'claude', mode: 'read', sessionRef: null, updatedAt: 0 }
  await mount(<Chat />, chatOf([], (command) => {
    if (command === 'threads_list') return created ? [fresh] : []
    if (command === 'thread_create') {
      created = true
      return fresh
    }
    if (command === 'chat_submit') return Promise.reject(new Error('Browser action stopped (takeover_required)'))
    return undefined
  }))
  await fill('Message', 'Run takeover')
  await press('Send')
  await play('running')
  await play('takeover_required')
  await play('running')
  await end()
  expect(cards()).toHaveLength(1)
  await shows('메일 확인', cards()[0])
})
