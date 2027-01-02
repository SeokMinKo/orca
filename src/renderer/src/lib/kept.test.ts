import { afterEach, expect, it } from 'vitest'
import { openedChats } from './chat-open'
import { keptMap, rereadKept } from './kept'
import { KO } from './ko'

afterEach(() => {
  localStorage.clear()
  rereadKept()
})

it('shares a single cache instance per key so worktree and bot chat-open selections never overwrite each other', () => {
  const fromChatPane = keptMap<number | 'new'>('chat-open')
  const fromBotsPage = keptMap<number | 'new'>('chat-open')
  expect(fromChatPane).toBe(openedChats)
  expect(fromBotsPage).toBe(openedChats)

  fromChatPane.set('worktree:/w/shop', 101)
  fromBotsPage.set('bot:reviewer', 202)

  expect(openedChats.get('worktree:/w/shop')).toBe(101)
  expect(openedChats.get('bot:reviewer')).toBe(202)
  expect(JSON.parse(localStorage.getItem('orca-lite:chat-open') ?? '[]')).toEqual([
    ['worktree:/w/shop', 101],
    ['bot:reviewer', 202]
  ])

  localStorage.setItem('orca-lite:chat-open', JSON.stringify([['worktree:/w/next', 303], ['bot:ops', 'new']]))
  rereadKept()
  expect(fromChatPane.get('worktree:/w/next')).toBe(303)
  expect(fromBotsPage.get('bot:ops')).toBe('new')
})

it('drops unused legacy queue translations and provides Korean translations for unified UI strings', () => {
  for (const dead of [
    'Could not send the waiting message',
    'Waiting messages',
    'Steer now',
    'Send now',
    'Edit waiting message',
    'Remove waiting message'
  ]) {
    expect(Object.hasOwn(KO, dead), dead).toBe(false)
  }
  for (const active of [
    'Steering',
    'Queue',
    'Queue again',
    'Waiting requests',
    'Enter waits for this reply',
    'Enter waits for this reply · Ctrl+Enter steers it now',
    'Steer needs a live Codex chat turn. Steer is unavailable during plan execution and resumed replies.',
    'Latest reply',
    'Fixed',
    'Created',
    'No chats yet',
    'Copy',
    'Copying',
    'Copied',
    'Failed · Retry',
    'Copy code',
    'Retry copying code',
    'Code copied.',
    'Could not copy code. You can try again.'
  ]) {
    expect(typeof KO[active], active).toBe('string')
    expect(KO[active].length, active).toBeGreaterThan(0)
  }
})
