import { act } from 'react'
import { emit } from '@tauri-apps/api/event'
import { expect, it } from 'vitest'
import type { Bot } from '@/lib/ipc'
import { button, fill, mount, pickOption, press } from '@/test-fixture'
import { until } from '@/test-setup'
import { BotsPage } from './BotsPage'

const bots = [['plan', '기획봇', 'read'], ['dev', '개발봇', 'full']].map(([slug, name, mode]) => ({ slug, name, mode, description: '', agentId: 'claude', soul: '', memory: '' }) as unknown as Bot)
const rules = { rounds: 2, access: 'read', autoMemory: false }
const message = { roomId: 1, bot: 'dev', name: '개발봇', kind: 'reply', round: 1, rounds: 2, content: 'Fine', tools: [], agentId: 'claude', model: null, permissionMode: 'read',
  status: 'done', error: null, durationMs: 1000, usage: null, remembered: [], itemId: null, createdAt: 1000 }

/** The bots page with one group open. */
async function open() {
  const sent: [string, Record<string, unknown>][] = []
  const state = { room: { id: 1, title: 'Login', members: ['plan', 'dev'], rules: {}, updatedAt: 1 }, rules, running: false, discussing: false, queue: [] as object[], messages: [{ ...message, id: 5 }] }
  await mount(<BotsPage />, (command, args) => {
    if (command === 'bots_list') return bots
    if (command !== 'group_chat') return []
    const { cmd, input } = args as { cmd: string; input: Record<string, unknown> }
    if (cmd === 'list') return { rooms: [state.room], defaults: rules, maxRounds: 10 }
    if (cmd === 'get') return { ...state }
    sent.push([cmd, input])
    return cmd === 'save' ? state.room : null
  })
  await act(async () => [...document.querySelectorAll('button')].find((node) => node.textContent?.startsWith('Login'))!.click())
  await until('the conversation', () => document.querySelector('[role=log]'))
  return { sent, state }
}

it("gives a group the bots' own access only after a warning", async () => {
  const { sent } = await open()
  await press('Group chat settings')
  await pickOption('Access in the group', "Each bot's own access")
  await press('Cancel', [...document.querySelectorAll('[role=dialog]')].at(-1)!)
  await press('Save')
  expect(sent.at(-1)).toEqual(['save', { id: 1, title: 'Login', members: ['plan', 'dev'], rules: {} }])
  await press('Group chat settings')
  await pickOption('Access in the group', "Each bot's own access")
  await press('Use their own access')
  await press('Save')
  expect(sent.at(-1)![1].rules).toEqual({ access: 'own' })
})

it('says who will answer, and keeps the stop button and the message box while the bots talk', async () => {
  const { sent, state } = await open()
  await fill('Message', '@모두 어때?')
  expect(document.body.textContent).toContain('기획봇 → 개발봇 will answer')
  await press('Send')
  expect(sent.at(-1)).toEqual(['send', { id: 1, text: '@모두 어때?' }])
  Object.assign(state, { running: true, queue: [{ bot: 'dev', act: 'conclude', round: 2, rounds: 2 }] })
  await act(() => emit('group:changed', { roomId: 1 }))
  await until('the next bot', () => document.body.textContent?.includes('Next: 개발봇 (conclusion)'))
  await fill('Message', 'one more thing')
  await press('Send')
  expect(sent.at(-1)![0]).toBe('send')
  expect(button('Discuss').disabled).toBe(true)
  await press('Stop all')
  expect(sent.at(-1)).toEqual(['stop', { id: 1 }])
})
