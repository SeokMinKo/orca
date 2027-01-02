import { act, useState } from 'react'
import { emit } from '@tauri-apps/api/event'
import { expect, it } from 'vitest'
import type { Bot, SteerTarget } from '@/lib/ipc'
import { useApp } from '@/store/app-store'
import { button, fill, message, mount, press } from '@/test-fixture'
import { shows } from '@/test-setup'
import { BotsPage } from './BotsPage'

const bot = (slug: string, name: string) =>
  ({ slug, name, agentId: 'claude', mode: 'read', soul: '', memory: '' }) as Bot

const thread = (id: number, scope: string, createdAt: number, lastReplyAt: number | null, title = 'Same title') =>
  ({ id, scope, title, createdAt, lastReplyAt, updatedAt: createdAt, running: false,
    kind: 'bot', mode: 'read', agentId: 'claude', sessionRef: 'fake' })

function fixture(prefix = 'sidebar') {
  const rows = [
    thread(11, prefix + '-a', 20, 300), thread(12, prefix + '-a', 10, 300), thread(13, prefix + '-a', 40, null),
    thread(21, prefix + '-b', 1, 200), thread(22, prefix + '-b', 2, null), thread(23, prefix + '-b', 3, null)
  ]
  const savedOrders = new Map<string, unknown>()
  const answer = (command: string, args: unknown) => {
    const { scope, id, slug, order } = (args ?? {}) as { scope?: string; id?: number; slug?: string; order?: unknown }
    if (command === 'bot_sidebar_order_get') return savedOrders.get(slug!)
    if (command === 'bot_sidebar_order_set') {
      savedOrders.set(slug!, order)
      return true
    }
    if (command === 'bots_list') return [bot(prefix + '-a', 'Sidebar A'), bot(prefix + '-b', 'Sidebar B'), bot(prefix + '-c', 'Sidebar C')]
    if (command === 'handoffs_list') return []
    if (command === 'bot_sidebar_threads') return [...rows].sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)
    if (command === 'threads_list') return rows.filter((row) => row.scope === scope)
    if (command === 'items_list') return []
    if (command === 'thread_messages') return [message(id! + 100, 'assistant', `Answer for ${id}`, { threadId: id })]
  }
  return { rows, answer, savedOrders }
}

const row = (id: number) => document.querySelector<HTMLButtonElement>(`button[data-bot-chat-id="${id}"]`)!
const group = (name: string) => document.querySelector<HTMLElement>(`[aria-label="${name} chats"]`)!
const order = (name: string) => [...group(name).querySelectorAll<HTMLButtonElement>('button[data-bot-chat-id]')]
  .map((node) => Number(node.dataset.botChatId))
const active = () => [...document.querySelectorAll<HTMLButtonElement>('button[data-bot-chat-id][aria-current="true"]')]
  .map((node) => Number(node.dataset.botChatId))
const select = (id: number) => act(async () => row(id).click())
const toggle = (name: string) => {
  const expanded = !!group(name)
  return press(`${expanded ? 'Hide' : 'Show'} ${name} chats`)
}
const refresh = (id: number) => act(() => emit('agent://done', {
  threadId: id, messageId: id + 100, status: 'done', error: null
}))
const composer = (name: string) => [...document.querySelectorAll('textarea')]
  .find((node) => node.getAttribute('aria-label') === `Message ${name}` || node.placeholder === `Message ${name}`
    || (node.getAttribute('aria-label') === 'Message' && node.placeholder.startsWith('Enter waits')))

it('opens scoped chat rows directly, with independent disclosures and a blank entry point', async () => {
  await mount(<BotsPage />, fixture().answer)
  if (!group('Sidebar A')) await toggle('Sidebar A')
  await toggle('Sidebar B')
  expect(order('Sidebar A')).toEqual([11, 12, 13])
  expect(order('Sidebar B')).toEqual([21, 23, 22])
  expect(row(11).getAttribute('aria-label')).not.toBe(row(12).getAttribute('aria-label'))
  await select(12)
  expect(active()).toEqual([12])
  expect(document.body.textContent).toContain('Answer for 12')
  await toggle('Sidebar B')
  expect(group('Sidebar A')).toBeTruthy()
  expect(group('Sidebar B')).toBeNull()
  await toggle('Sidebar C')
  await press('New chat for Sidebar C')
  expect(active()).toEqual([])
  expect(composer('Sidebar C')).toBeTruthy()
})

it('makes long duplicate titles distinguishable by ID only within the same bot', async () => {
  const { rows, answer } = fixture()
  const longTitle = 'LongUnbrokenTitle'.repeat(16)
  rows[0] = { ...rows[0], title: longTitle }
  rows[1] = { ...rows[1], title: longTitle }
  rows[3] = { ...rows[3], title: longTitle }
  await mount(<BotsPage />, answer)
  if (!group('Sidebar A')) await toggle('Sidebar A')
  if (!group('Sidebar B')) await toggle('Sidebar B')

  await fill('Chat order for Sidebar A', 'fixed')
  for (const id of [11, 12]) {
    const chat = row(id)
    expect(chat.textContent).toBe(`${longTitle}#${id}`)
    expect(chat.title).toBe(`${longTitle} (chat ${id})`)
    expect(chat.getAttribute('aria-label')).toBe(chat.title)
  }
  expect(row(21).textContent).toBe(longTitle)
  expect(row(21).title).toBe(longTitle)

  rows[1] = { ...rows[1], title: '' }
  rows[2] = { ...rows[2], title: 'Untitled chat' }
  await refresh(12)
  expect(row(11).textContent).toBe(longTitle)
  expect(row(12).textContent).toBe('Untitled chat#12')
  expect(row(13).textContent).toBe('Untitled chat#13')
})

it('ranks actual answers by bot without moving the active chat, then honors creation order', async () => {
  const { rows, answer } = fixture()
  await mount(<BotsPage />, answer)
  if (!group('Sidebar A')) await toggle('Sidebar A')
  if (!group('Sidebar B')) await toggle('Sidebar B')
  await select(11)
  await fill('Message', 'Keep this in chat 11 during a reply')
  const focusedRow = row(11)
  focusedRow.focus()
  rows[2] = { ...rows[2], title: 'Renamed', updatedAt: 700, running: true }
  await refresh(13)
  expect(order('Sidebar A')).toEqual([11, 12, 13])
  expect(row(13).getAttribute('aria-label')).toBe('Renamed · Replying')
  expect(focusedRow.getAttribute('aria-label')).toBe('Same title (chat 11)')
  rows[2] = { ...rows[2], running: false, lastReplyAt: 900 }
  await refresh(13)
  expect(order('Sidebar A')).toEqual([13, 11, 12])
  expect(order('Sidebar B')).toEqual([21, 23, 22])
  expect(active()).toEqual([11])
  expect(row(13).getAttribute('aria-label')).toBe('Renamed')
  expect(row(11)).toBe(focusedRow)
  expect(document.activeElement).toBe(focusedRow)
  expect(composer('Sidebar A')?.value).toBe('Keep this in chat 11 during a reply')
  await fill('Chat order for Sidebar A', 'created')
  expect(order('Sidebar A')).toEqual([12, 11, 13])
  rows[0] = { ...rows[0], lastReplyAt: 1000 }
  await refresh(11)
  expect(order('Sidebar A')).toEqual([12, 11, 13])
  await fill('Message', '')
})

it('keeps a Fixed order through mode changes, reload, additions and deletion', async () => {
  const { rows, answer, savedOrders } = fixture()
  function RestartablePage() {
    const [open, setOpen] = useState(true)
    return <><button onClick={() => setOpen(!open)}>Toggle test page</button>{open && <BotsPage />}</>
  }
  await mount(<RestartablePage />, answer)
  if (!group('Sidebar A')) await toggle('Sidebar A')
  await fill('Chat order for Sidebar A', 'fixed')
  const move = button('Move Same title (chat 12) up', group('Sidebar A'))
  move.focus()
  await act(async () => move.click())
  expect(order('Sidebar A')).toEqual([12, 11, 13])
  expect((document.activeElement as HTMLElement)?.dataset.botChatId).toBe('12')
  if (!group('Sidebar B')) await toggle('Sidebar B')
  await fill('Chat order for Sidebar B', 'created')
  await fill('Chat order for Sidebar A', 'latest')
  rows.splice(0, 1)
  rows.push(thread(14, 'sidebar-a', 50, 1000, 'New arrival'))
  await refresh(14)
  expect(order('Sidebar A')).toEqual([14, 12, 13])
  await fill('Chat order for Sidebar A', 'fixed')
  expect(order('Sidebar A')).toEqual([12, 13, 14])
  expect(order('Sidebar B')).toEqual([21, 22, 23])
  expect(savedOrders.get('sidebar-a')).toEqual({ sort: 'fixed', fixedOrder: [12, 13, 14] })
  expect(savedOrders.get('sidebar-b')).toEqual({ sort: 'created', fixedOrder: null })
  await press('Toggle test page')
  expect(group('Sidebar A')).toBeNull()
  await press('Toggle test page')
  if (!group('Sidebar A')) await toggle('Sidebar A')
  if (!group('Sidebar B')) await toggle('Sidebar B')
  expect(order('Sidebar A')).toEqual([12, 13, 14])
  expect(order('Sidebar B')).toEqual([21, 22, 23])
})

it('uses a safe log for order read failures and retries the current bot’s settings', async () => {
  const { answer, savedOrders } = fixture()
  savedOrders.set('sidebar-a', { sort: 'created', fixedOrder: null })
  let reject = true
  const logged: unknown[] = []
  await mount(<BotsPage />, (command, args) => {
    if (command === 'bot_sidebar_order_get' && (args as { slug: string }).slug === 'sidebar-a' && reject) {
      throw new Error('fixture private read error')
    }
    if (command === 'log_event') logged.push(args)
    return answer(command, args)
  })
  if (!group('Sidebar A')) await toggle('Sidebar A')
  await shows('Could not load chat order')
  expect(JSON.stringify(logged)).not.toMatch(/sidebar-a|fixture private read error/)
  expect(order('Sidebar A')).toEqual([11, 12, 13])
  reject = false
  await press('Retry', group('Sidebar A'))
  expect(order('Sidebar A')).toEqual([12, 11, 13])
})

it('reports a failed order save and allows the current order to be saved again', async () => {
  const { answer, savedOrders } = fixture()
  let reject = true
  const logged: unknown[] = []
  await mount(<BotsPage />, (command, args) => {
    if (command === 'bot_sidebar_order_set' && reject) throw new Error('fixture private error text')
    if (command === 'log_event') logged.push(args)
    return answer(command, args)
  })
  if (!group('Sidebar A')) await toggle('Sidebar A')
  await fill('Chat order for Sidebar A', 'created')
  await shows('Chat order could not be saved.')
  expect(JSON.stringify(logged)).not.toContain('fixture private error text')
  expect(order('Sidebar A')).toEqual([12, 11, 13])
  reject = false
  await press('Retry', group('Sidebar A'))
  expect(savedOrders.get('sidebar-a')).toEqual({ sort: 'created', fixedOrder: null })
  expect(group('Sidebar A').textContent).not.toContain('Chat order could not be saved.')
})

it('ignores a history open response after leaving and returning to that bot’s history', async () => {
  const { answer } = fixture()
  let finishOpen: ((result: { id: number }) => void) | undefined
  await mount(<BotsPage />, (command, args) => {
    if (command === 'bot_chats_list') return [{ id: 11, title: 'Same title', closed: 0 }]
    if (command === 'bot_asks_list') return []
    if (command === 'bot_chats_open') return new Promise((resolve) => { finishOpen = resolve })
    return answer(command, args)
  })
  await press('Sidebar A')
  await press('Chats & asks')
  await press('Open')
  expect(finishOpen).toBeDefined()
  await press('Sidebar B')
  await press('Sidebar A')
  await act(async () => finishOpen!({ id: 11 }))
  expect(button('Chats & asks').getAttribute('aria-selected')).toBe('true')
  expect(active()).toEqual([])
})

it('serializes rapid changes to the same bot’s order without delaying other bots', async () => {
  const { answer, savedOrders } = fixture()
  let releaseFirst: (() => void) | undefined
  const starts: string[] = []
  await mount(<BotsPage />, (command, args) => {
    if (command !== 'bot_sidebar_order_set') return answer(command, args)
    const { slug, order } = args as { slug: string; order: { sort: string } }
    starts.push(`${slug}/${order.sort}`)
    if (slug === 'sidebar-a' && order.sort === 'fixed') {
      return new Promise((resolve) => {
        releaseFirst = () => { answer(command, args); resolve(true) }
      })
    }
    return answer(command, args)
  })
  if (!group('Sidebar A')) await toggle('Sidebar A')
  if (!group('Sidebar B')) await toggle('Sidebar B')
  await fill('Chat order for Sidebar A', 'fixed')
  await fill('Chat order for Sidebar A', 'created')
  await fill('Chat order for Sidebar B', 'created')
  expect(starts).toEqual(['sidebar-a/fixed', 'sidebar-b/created'])
  expect(order('Sidebar A')).toEqual([12, 11, 13])
  await act(async () => releaseFirst!())
  expect(starts).toEqual(['sidebar-a/fixed', 'sidebar-b/created', 'sidebar-a/created'])
  expect(savedOrders.get('sidebar-a')).toEqual({ sort: 'created', fixedOrder: [11, 12, 13] })
})

it('keeps drafts and late message loads attached to the original chat ID', async () => {
  const { answer } = fixture()
  let resolveOld: ((value: ReturnType<typeof message>[]) => void) | undefined
  let delayOld = false
  await mount(<BotsPage />, (command, args) => {
    if (command === 'thread_messages' && (args as { id: number }).id === 12 && delayOld) {
      return new Promise((resolve) => { resolveOld = resolve })
    }
    return answer(command, args)
  })
  if (!group('Sidebar A')) await toggle('Sidebar A')
  if (!group('Sidebar B')) await toggle('Sidebar B')
  await select(12)
  await fill('Message', 'Only chat 12')
  await select(11)
  expect(composer('Sidebar A')?.value).toBe('')
  await fill('Message', 'Only chat 11')
  delayOld = true
  await select(12)
  expect(resolveOld).toBeDefined()
  row(21).focus()
  await select(21)
  await act(async () => resolveOld!([message(999, 'assistant', 'Late old response', { threadId: 12 })]))
  expect(active()).toEqual([21])
  expect(document.activeElement).toBe(row(21))
  expect(document.body.textContent).toContain('Answer for 21')
  expect(document.body.textContent).not.toContain('Late old response')
  expect(composer('Sidebar B')?.value).toBe('')
  delayOld = false
  await select(12)
  expect(composer('Sidebar A')?.value).toBe('Only chat 12')
  await select(11)
  expect(composer('Sidebar A')?.value).toBe('Only chat 11')
})

it('finishes a slow create-and-send by ID without reopening it over a later selection', async () => {
  const { rows, answer } = fixture()
  const created = thread(14, 'sidebar-a', 50, null)
  let finishCreate: ((value: typeof created) => void) | undefined
  const sent: unknown[] = []
  await mount(<BotsPage />, (command, args) => {
    if (command === 'thread_create') return new Promise((resolve) => { finishCreate = resolve })
    if (command === 'chat_submit') { sent.push(args); return }
    return answer(command, args)
  })
  if (!group('Sidebar A')) await toggle('Sidebar A')
  await press('New chat for Sidebar A')
  await fill('Message', 'Send only to the new chat')
  await press('Send')
  expect(finishCreate).toBeDefined()
  await select(11)
  await fill('Message', 'Leave this draft in chat 11')
  await act(async () => {
    rows.push(created)
    finishCreate!(created)
  })
  expect(sent).toMatchObject([{ threadId: 14, input: { message: 'Send only to the new chat', steer: false } }])
  expect(active()).toEqual([11])
  expect(composer('Sidebar A')?.value).toBe('Leave this draft in chat 11')
  expect(row(14).title).toBe('Same title (chat 14)')
  expect(row(14).textContent).toBe('Same title#14')
  await select(14)
  expect(active()).toEqual([14])
  expect(composer('Sidebar A')?.value).toBe('')
})

it('keeps the fallback chat’s own draft when the selected chat is deleted', async () => {
  const { rows, answer } = fixture()
  rows[0] = { ...rows[0], title: 'Unique title' }
  await mount(<BotsPage />, (command, args) => {
    if (command === 'thread_delete') {
      rows.splice(rows.findIndex((row) => row.id === (args as { id: number }).id), 1)
      return true
    }
    return answer(command, args)
  })
  if (!group('Sidebar A')) await toggle('Sidebar A')
  await select(13)
  await fill('Message', 'Draft for the fallback')
  await select(12)
  await fill('Message', 'Draft for the deleted chat')
  await press('Delete chat')
  await press('Delete')
  expect(active()).toEqual([13])
  expect(row(12)).toBeNull()
  expect(row(13).textContent).toBe('Same title')
  expect(row(13).title).toBe('Same title')
  expect(composer('Sidebar A')?.value).toBe('Draft for the fallback')
})

it('routes Waiting, Steer and Ctrl+Enter to the selected chat while duplicate titles reorder', async () => {
  const { rows, answer } = fixture('combo')
  const running = new Set([11, 12])
  rows[0] = { ...rows[0], running: true }
  rows[1] = { ...rows[1], running: true }
  const target = (id: number): SteerTarget => ({ replyId: id + 100, turn: 'turn-' + id })
  const waiting = new Set([11, 12])
  let settingsChanged = false
  const rowSteers: Array<{ threadId: number; key: string; target: SteerTarget }> = []
  const submissions: Array<{ threadId: number; input: { requestId: string; message: string; steer: boolean; target?: SteerTarget } }> = []
  let failWaiting: ((error: Error) => void) | undefined
  await mount(<BotsPage />, (command, args) => {
    if (command === 'thread_messages') {
      const { id } = args as { id: number }
      if (running.has(id)) return [message(id + 100, 'assistant', 'Replying ' + id, { threadId: id, status: 'running' })]
    }
    if (command === 'chat_queue_state') {
      const { threadId } = args as { threadId: number }
      return { target: running.has(threadId) ? target(threadId) : null,
        entries: waiting.has(threadId) ? [{ key: 'waiting-' + threadId, message: 'Waiting in ' + threadId,
          stage: settingsChanged && threadId === 11 ? 'settingsChanged' : 'waiting' }] : [] }
    }
    if (command === 'chat_steer_waiting') {
      const request = args as typeof rowSteers[number]
      rowSteers.push(request)
      waiting.delete(request.threadId)
      return
    }
    if (command === 'chat_submit') {
      submissions.push(args as typeof submissions[number])
      if (submissions.length === 1) return new Promise<void>((_resolve, reject) => { failWaiting = reject })
      return
    }
    return answer(command, args)
  })
  if (!group('Sidebar A')) await toggle('Sidebar A')
  if (!group('Sidebar B')) await toggle('Sidebar B')
  await select(11)
  await act(async () => useApp.setState({
    ask: { kind: 'bot', scope: 'combo-a', prompt: 'Only chat 11', context: { kind: 'file', label: 'Only file 11',
      path: '/synthetic/11', content: 'Synthetic content for 11' } }
  }))
  const attachment = () => button('컨텍스트 첨부')
  await press('컨텍스트 첨부')
  await press('Add to waiting requests')
  expect(failWaiting).toBeDefined()
  expect(submissions[0]).toMatchObject({ threadId: 11, input: {
    message: 'Only chat 11', steer: false, options: { includeContext: false }
  } })
  expect(row(11).getAttribute('aria-label')).toBe('Same title (chat 11) · Replying')

  await select(12)
  expect(composer('Sidebar A')?.value).toBe('')
  expect(document.querySelector('[aria-label="Waiting requests"]')?.textContent).toContain('Waiting in 12')
  expect(document.body.textContent).not.toContain('Waiting in 11')
  expect(document.body.textContent).not.toContain('Only file 11')
  await press('Steer')
  expect(rowSteers).toEqual([{ threadId: 12, key: 'waiting-12', target: target(12) }])
  await fill('Message', 'Steer only 12')
  await act(async () => composer('Sidebar A')!.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true
  })))
  expect(submissions[1]).toMatchObject({ threadId: 12, input: { message: 'Steer only 12', steer: true, target: target(12) } })
  expect(submissions[1].input.requestId).not.toBe(submissions[0].input.requestId)
  await fill('Message', 'Draft after Steer')
  row(12).focus()
  rows[2] = { ...rows[2], lastReplyAt: 900 }
  await refresh(13)
  expect(order('Sidebar A')).toEqual([13, 11, 12])
  expect(order('Sidebar B')).toEqual([21, 23, 22])
  expect(document.activeElement).toBe(row(12))
  expect(active()).toEqual([12])

  await select(21)
  expect(composer('Sidebar B')?.value).toBe('')
  await fill('Message', 'Only the other bot')
  await act(async () => failWaiting!(new Error('synthetic waiting failure')))
  expect(active()).toEqual([21])
  expect(composer('Sidebar B')?.value).toBe('Only the other bot')
  await select(12)
  expect(composer('Sidebar A')?.value).toBe('Draft after Steer')
  await select(11)
  expect(composer('Sidebar A')?.value).toBe('Only chat 11')
  expect(attachment().getAttribute('aria-pressed')).toBe('false')
  expect(document.querySelector('[aria-label="Waiting requests"]')?.textContent).toContain('Waiting in 11')
  await press('Add to waiting requests')
  expect(submissions).toHaveLength(3)
  expect(submissions[2]).toEqual(submissions[0])
  expect(rowSteers).toHaveLength(1)

  settingsChanged = true
  await act(() => emit('agent://queue', { threadId: 11, steered: false }))
  const held = document.querySelector<HTMLElement>('[data-waiting-request="waiting-11"]')!
  expect(held.textContent).toContain('Settings changed')
  expect([...held.querySelectorAll('button')].map(action => action.textContent?.trim())).toEqual(['Copy', 'Remove'])
  await select(12)
  expect(document.querySelector('[data-waiting-request="waiting-11"]')).toBeNull()
  expect(composer('Sidebar A')?.value).toBe('Draft after Steer')
})

it('preserves existing worktree chat-open selections when switching bot chats', async () => {
  localStorage.setItem('orca-lite:chat-open', JSON.stringify([['worktree:/w/shop', 77]]))
  await mount(<BotsPage />, fixture().answer)
  if (!group('Sidebar A')) await toggle('Sidebar A')
  await select(12)
  expect(JSON.parse(localStorage.getItem('orca-lite:chat-open') ?? '[]')).toEqual(
    expect.arrayContaining([
      ['worktree:/w/shop', 77],
      ['bot:sidebar-a', 12]
    ])
  )
})
