import { act } from 'react'
import { beforeEach, expect, it } from 'vitest'
import { useApp } from '@/store/app-store'
import { chatOf, message, mount, workspace } from '@/test-fixture'
import { until } from '@/test-setup'
import { ChatPane } from '../chat/ChatPane'
import { ItemBoard } from '../bots/ItemBoard'
import { Frame } from './Frame'

// jsdom has no layout, so these hold the rules that make the measured width right. The CSS they rely on is checked by the guardrails.
const hash = 'a1b2c3d4'.repeat(40)
const url = `https://example.com/${hash}?q=${hash}`
const long = [
  message(1, 'user', `${url} /srv/${hash}`),
  message(2, 'assistant', `${url} \`${hash}\`\n\n| a | b |\n|---|---|\n| ${hash} | ${hash} |\n\n\`\`\`\n${hash}\n\`\`\``, {
    error: url, toolCalls: [{ id: 't', name: `mcp__${hash}`, target: `/srv/${hash}`, output: hash, status: 'done' }] })
]
const wraps = /(^| )(wrap-anywhere|break-all|truncate|break-words)( |$)/
/** The boxes in which something may be wider than the page. */
const ownBox = '.overflow-x-auto, pre'

beforeEach(() => useApp.setState({ chatJump: null, browserRail: null }))

const bot = { slug: 'rev', name: hash, description: '', agentId: 'claude', mode: 'read' }
it.each([
  ['chat main', <ChatPane kind="worktree" scope={workspace} placeholder="Ask" />],
  ['bot', <ChatPane kind="bot" scope="rev" placeholder="Ask" />]
])('lets nothing in %s be wider than its column', async (_, node) => {
  await mount(<Frame sidebar={null}>{node}</Frame>, chatOf(long))
  await until('the formatted reply', () => document.querySelector('.markdown-body table'))
  const log = document.querySelector<HTMLElement>('[role=log]')!
  const main = log.closest('main')!
  // Each flex column down to the messages may be narrower than what it holds.
  for (let box: HTMLElement | null = log; box && box !== main.parentElement; box = box.parentElement) expect(box.className).toMatch(/min-w-0/)
  expect(log.className).toContain('overflow-x-hidden')
  expect(log.firstElementChild!.className).toMatch(/\bflex\b.*\bmin-w-0\b.*\bflex-col\b/)
  for (const row of log.firstElementChild!.children) expect((row as HTMLElement).className).toMatch(/\bmin-w-0\b/)
  expect(main.closest('[data-shell-card]')).toBeTruthy()
  // Tables and code blocks scroll in a box of their own, no wider than the message.
  for (const part of log.querySelectorAll('table')) expect(part.parentElement!.className).toMatch(/max-w-full.*overflow-x-auto/)
  const words = document.createTreeWalker(log, NodeFilter.SHOW_TEXT)
  while (words.nextNode()) {
    const box = words.currentNode.parentElement!
    if (!words.currentNode.textContent!.includes(hash) || box.closest(ownBox) || box.closest('.markdown-body')) continue
    // Whatever else is long wraps through the shell's rule, unless a box between turns that off.
    expect(box.closest('.whitespace-nowrap, .whitespace-pre')?.className ?? 'truncate').toMatch(wraps)
  }
})

it('stacks the columns of the item board and never scrolls it sideways', async () => {
  await mount(<ItemBoard bot={bot as never} bots={[]} items={[]} error={null} reload={async () => undefined} onRan={() => undefined} />, () => null)
  const board = await until('the board', () => document.querySelector('[aria-label="Planned"]')?.parentElement)
  expect(board.className).toMatch(/auto-fit/)
  expect(board.className).not.toMatch(/overflow-x-auto/)
  await act(async () => undefined)
})
