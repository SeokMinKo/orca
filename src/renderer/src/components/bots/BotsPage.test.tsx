import { act } from 'react'
import { expect, it } from 'vitest'
import type { Bot } from '@/lib/ipc'
import { button, fill, mount, press } from '@/test-fixture'
import { shows, until } from '@/test-setup'
import { BotsPage } from './BotsPage'

const bot = { slug: 'rev', name: 'Reviewer', agentId: 'claude', mode: 'edit', soul: 'soul', memory: 'old fact', notes: [] } as unknown as Bot
const memory = () => document.querySelector<HTMLTextAreaElement>('[aria-label="Memory"]')!

/** The page with the memory open, over a file that the bot itself can change. */
async function open() {
  const file = { memory: 'old fact' }
  const saves: unknown[] = []
  let finish: (() => void) | undefined
  await mount(<BotsPage />, (command, args) => {
    if (command === 'bots_list') return [{ ...bot, ...file }]
    if (command === 'items_list' || command === 'bot_sidebar_threads' || command === 'thread_messages') return []
    if (command === 'bot_save_doc') {
      saves.push(args)
      // As the core does it.
      if ((args as { before: string }).before !== file.memory) throw new Error('It changed')
      return new Promise<void>((resolve) => { finish = () => { file.memory = (args as { text: string }).text; resolve() } })
    }
  })
  await act(async () => [...document.querySelectorAll('button')].find((node) => node.textContent?.includes('Reviewer'))!.click())
  return { file, saves, finish: () => act(async () => finish!()) }
}

it('shows what the bot has written since the page was opened', async () => {
  const { file } = await open()
  await press('Chat')
  file.memory = 'old fact\nnew fact'
  await press('Memory')
  await until('the new fact', () => memory()?.value === 'old fact\nnew fact')
})

it('saves over the text it showed only, and keeps what is typed meanwhile', async () => {
  const { saves, finish } = await open()
  await press('Memory')
  await fill('Memory', 'mine')
  await press('Save')
  expect(saves).toEqual([{ slug: 'rev', doc: 'memory', before: 'old fact', text: 'mine' }])
  await fill('Memory', 'mine and more')
  await finish()
  expect(memory().value).toBe('mine and more')
  await press('Save')
  expect(saves[1]).toEqual({ slug: 'rev', doc: 'memory', before: 'mine', text: 'mine and more' })
})

it('refuses to save over what the bot wrote during an edit, and shows it on Revert', async () => {
  const { file, saves } = await open()
  await press('Memory')
  await fill('Memory', 'mine')
  file.memory = 'of the bot'
  await press('Save')
  await shows('This changed since you began to edit it')
  expect([memory().value, file.memory, button('Save').disabled]).toEqual(['mine', 'of the bot', true])
  await press('Revert')
  expect([memory().value, saves.length]).toEqual(['of the bot', 1])
})
