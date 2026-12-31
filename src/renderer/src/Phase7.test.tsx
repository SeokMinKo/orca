import { act } from 'react'
import { expect, it } from 'vitest'
import { emit } from '@tauri-apps/api/event'
import { mount, button, press, fill } from './test-fixture'
import { shows, until } from './test-setup'
import { App } from './App'
import { useApp } from './store/app-store'
import { SettingsPage } from './components/settings/SettingsPage'
import { Orchestration } from './components/bots/Orchestration'
import { Schedules } from './components/bots/Schedules'
import { BotHistory } from './components/bots/BotHistory'

it('does not reconnect a terminal that exited while its snapshot was pending', async () => {
  let finish!: (items: unknown[]) => void
  const snapshot = new Promise<unknown[]>((resolve) => { finish = resolve })
  await mount(<App />, (cmd) => cmd === 'pty_list' ? snapshot : undefined)
  await act(async () => emit('pty://exit', { id: 9 }))
  await act(async () => finish([{ id: 9 }, { id: 10 }]))
  expect(useApp.getState().reconnected.map(t => t.id)).toEqual([10])
})

for (const status of ['signed', 'unsigned']) {
  it('checks only on click and shows ' + status + ' with login off until enabled', async () => {
    let checks = 0
    let enabled = false
    const writes: unknown[] = []
    useApp.setState({ settingsSection: 'appearance' })
    await mount(<SettingsPage />, (cmd, args) => {
      if (cmd === 'daemon_autostart_status') return { enabled }
      if (cmd === 'daemon_autostart_set') {
        writes.push(args)
        enabled = true
        return { enabled }
      }
      if (cmd === 'update_check') {
        checks++
        return { currentVersion: '1.2.3', latestVersion: '1.3.0', updateAvailable: true, signing: { status } }
      }
    })
    const label = 'OS 로그인 시 경량 데몬 상주'
    expect(button(label).getAttribute('aria-checked')).toBe('false')
    expect(writes).toEqual([])
    await press(label)
    expect(writes).toEqual([{ enabled: true }])
    expect(button(label).getAttribute('aria-checked')).toBe('true')
    expect(checks).toBe(0)
    await press('업데이트 확인')
    await shows('1.3.0')
    expect(document.body.textContent).toContain('Build · ' + status)
    expect(checks).toBe(1)
  })
}

it('routes a literal Ctrl+K result to its bot item and unmounts search', async () => {
  const queries: unknown[] = []
  const query = 'alpha " OR *'
  await mount(<App />, (cmd, args) => {
    if (cmd === 'pty_list') return []
    if (cmd === 'search_index_status') return { ready: true, counts: { items: 1, messages: 0, memory: 0 } }
    if (cmd === 'search_query') {
      queries.push(args)
      return [{ type: 'items', botSlug: 'rev', id: 4, snippet: 'target phrase', timestamp: 1 }]
    }
    if (cmd === 'bots_list') return [{ name: 'Review', slug: 'rev', agentId: 'claude', mode: 'read' }]
    if (cmd === 'items_list') return [{ bot: 'rev', title: 'Check report', id: 4, status: 'planned', detail: 'Specific details', comments: [] }]
  })
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'K', ctrlKey: true })) })
  await until('the palette', () => document.querySelector('[aria-label="Search scope"]'))
  await fill('Search scope', 'items')
  await fill('Search worktrees, files and actions', query)
  const result = await until('matching item', () => document.querySelector<HTMLElement>('[cmdk-item][data-value="items:4"]'))
  expect(queries).toEqual([{ query, scope: 'items', limit: 30 }])
  await act(async () => result.click())
  await until('item detail', () => document.querySelector('[role=dialog]')?.textContent?.includes('Specific details'))
  expect(useApp.getState().paletteOpen).toBe(false)
  await press('Cancel', document.querySelector('[role=dialog]')!)
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'K', ctrlKey: true })) })
  await until('the palette', () => document.querySelector('[aria-label="Search scope"]'))
  await fill('Search worktrees, files and actions', query)
  const again = await until('same result', () => document.querySelector<HTMLElement>('[data-value="items:4"]'))
  await act(async () => again.click())
  await until('reopened item detail', () => document.querySelector('[role=dialog]')?.textContent?.includes('Specific details'))
})

it('fences a worker with a reason and removes unsafe controls', async () => {
  let status = 'running'
  const changes: unknown[] = []
  await mount(<Orchestration bots={[]} />, (cmd, args) => {
    if (cmd === 'orchestration_action') {
      const action = (args as {action:string}).action
      if (action === 'run-list') return [{ id: 2, title: 'Review' }]
      return action === 'worker-list' ? [{ id: 3, task_id: 1, status, agent_id: 'claude' }] : []
    }
    if (cmd === 'orchestration_worker_abandon') {
      changes.push(args)
      status = 'abandoned'
    }
    if (cmd === 'repos_list') return []
  })
  await press('Abandon')
  await fill('Reason', 'lost contact')
  await press('Fence worker')
  await shows('abandoned')
  expect(changes).toEqual([{ run: 2, dispatch: 3, reason: 'lost contact' }])
  expect(document.body.textContent).not.toMatch(/Keep open|Release|Deny/)
})

it('opens and closes bot chats and filters asks by resolution', async () => {
  let closed = true
  const opened: number[] = []
  await mount(<BotHistory bot="rev" open={(id) => opened.push(id)} />, (cmd, args) => {
    if (cmd === 'bot_asks_list') return [{ id: 3, question: 'Ship?', status: (args as {status:string}).status }]
    if (cmd === 'bot_chats_list') return [{ id: 1, title: 'Report', closed }]
    if (cmd === 'bot_chats_open') { closed = false; return { id: 1 } }
    if (cmd === 'bot_chats_close') closed = true
  })
  await press('Open')
  expect(opened).toEqual([1])
  await press('Close')
  expect(closed).toBe(true)
  for (const state of ['answered', 'cancelled', 'pending']) {
    await fill('Ask status', state)
    await shows('Ship? · ' + state)
  }
})

it('edits an event trigger and explicitly approves, runs and cancels the reviewed job', async () => {
  const changes: [string, unknown][] = []
  const job = { id: 3, name: 'Review', command: ['echo', 'ok'], prompt: '', sha256: 'abc123', approved: false,
    watch: '/project', debounceMs: 200, concurrency: 1, enabled: true }
  await mount(<Schedules bots={[]} />, (cmd, args) => {
    if (cmd === 'automation_action') return (args as {action:string}).action === 'list' ? [{ ...job }] :
      [{ id: 8, automationId: 3, status: 'running', startedAt: 10 }]
    if (cmd === 'automation_show') return { ...job }
    if (cmd.startsWith('automation_')) changes.push([cmd, args])
    if (cmd === 'automation_approve') job.approved = true
    return { ...job }
  })
  await press('Details')
  await shows('abc123')
  await press('Approve SHA-256')
  await press('Edit')
  await fill('Schedule', 'git')
  await fill('Repository path', '/review')
  await press('Save changes')
  await press('Run now')
  await press('Cancel run')
  expect(changes).toEqual([
    ['automation_approve', { id: 3, sha256: 'abc123' }],
    ['automation_edit', { id: 3, patch: expect.objectContaining({ git: '/review', concurrency: 1, debounceMs: 200 }) }],
    ['automation_run', { id: 3 }],
    ['automation_cancel_run', { runId: 8 }]
  ])
})

it('opens the matched memory note instead of the main document', async () => {
  await mount(<App />, (cmd) => {
    if (cmd === 'pty_list' || cmd === 'items_list') return []
    if (cmd === 'bots_list') return [{ name: 'Review', slug: 'rev', agentId: 'claude', mode: 'read', memory: 'Index' }]
    if (cmd === 'search_query') return [{ type: 'memory', botSlug: 'rev', document: 'memory/guide.md', id: 8, snippet: 'found', timestamp: 1 }]
    if (cmd === 'search_memory_note') return 'Full note'
  })
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })) })
  await until('search field', () => document.querySelector('[cmdk-input]'))
  await fill('Search worktrees, files and actions', 'found')
  const match = await until('memory hit', () => document.querySelector<HTMLElement>('[data-value="memory:8"]'))
  await act(async () => match.click())
  await shows('Full note')
})

it('does not restore an older interrupted list or offer resume for a fenced worker', async () => {
  let finish!: (rows: unknown[]) => void
  const old = new Promise<unknown[]>((resolve) => { finish = resolve })
  let count = 0
  const work = { id: 7, threadId: 4, scope: 'C:\\project', request: 'blocked', fenced: true }
  await mount(<App />, (cmd) => {
    if (cmd === 'pty_list') return []
    if (cmd === 'interrupted_list') return ++count === 1 ? old : [work]
  })
  await act(async () => emit('interrupted://changed', null))
  await act(async () => finish([]))
  expect(useApp.getState().interrupted).toEqual([work])
  expect(button('재개(Resume)').disabled).toBe(true)
})

it('keeps group requests idempotent and scopes reset to the selected run', async () => {
  const changes: [string, unknown][] = []
  await mount(<Orchestration bots={[]} />, (cmd, args) => {
    if (cmd === 'orchestration_action') {
      const { action, input } = args as {action: string; input: unknown}
      if (action === 'run-list') return [{ id: 11, title: 'Tasks' }]
      if (action === 'worker-list') return [{ id: 8, agent_id: 'claude', status: 'done', keep_open: 1 }]
      if (action === 'send') changes.push([action, input])
      return []
    }
    if (cmd.startsWith('orchestration_')) changes.push([cmd, args])
    if (cmd === 'orchestration_request_show') return { status: 'completed' }
    if (cmd === 'repos_list') return []
  })
  await fill('Group mention', '@idle')
  await fill('Group message', 'Check')
  await fill('Request ID', 'once')
  await press('Send to group')
  await fill('Request ID', 'once')
  await press('Request status')
  await shows('completed')
  expect(button('Keep open').getAttribute('aria-pressed')).toBe('true')
  expect(button('Keep open').querySelector('svg')).toBeTruthy()
  await press('Keep open')
  await press('Deny')
  await fill('Reason', 'No access')
  await press('Send denial')
  await press('Reset run')
  expect(changes).toHaveLength(4)
  await press('Confirm reset')
  expect(changes).toEqual([
    ['send', { run: 11, to: '@idle', body: 'Check', 'retry-request': 'once' }],
    ['orchestration_request_show', { requestId: 'once' }],
    ['orchestration_worker_keep_open', { dispatch: 8, run: 11, enabled: false }],
    ['orchestration_deny', { dispatch: 8, run: 11, reason: 'No access' }],
    ['orchestration_reset', { scope: { run: 11 } }]
  ])
})

it('opens the selected message thread with the keyboard after a stale search completes', async () => {
  let finish!: (hits: unknown[]) => void
  const old = new Promise<unknown[]>((resolve) => { finish = resolve })
  let started = false
  const hit = { type: 'messages', workspace: '/w/review', timestamp: 1 }
  await mount(<App />, (cmd, args) => {
    if (cmd === 'pty_list') return []
    if (cmd === 'threads_list') return [3, 4].map(id => ({ id, scope: '/w/review', kind: 'worktree', title: 'Title', agentId: 'claude', mode: 'read' }))
    if (cmd === 'thread_messages') return [{ id: 1, content: 'Thread ' + (args as {id:number}).id, role: 'user', status: 'done', tools: [] }]
    if (cmd === 'search_query') {
      if ((args as { query:string }).query === 'old') { started = true; return old }
      return [{ ...hit, id: 1, threadId: 3, snippet: 'first match' }, { ...hit, id: 2, threadId: 4, snippet: 'second match' }]
    }
  })
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })) })
  const input = await until('palette', () => document.querySelector<HTMLInputElement>('[cmdk-input]'))
  await fill('Search worktrees, files and actions', 'old')
  await until('initial query', () => started)
  await fill('Search worktrees, files and actions', 'needle')
  await shows('second match')
  await act(async () => finish([]))
  for (const key of ['ArrowDown', 'ArrowUp', 'ArrowDown', 'Enter']) {
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
  }
  await shows('Thread 4')
  expect(useApp.getState().paletteOpen).toBe(false)
})

it('keeps command arguments and bot context intact on schedule edits', async () => {
  const job = { id: 6, name: 'Report', bot: 'rev', command: ['C:\\bin\\review.exe', 'a b'], prompt: 'Private context',
    sha256: 'digest', approved: false, watch: 'C:\\work', concurrency: 1, debounceMs: 500, enabled: true }
  let edited: unknown
  await mount(<Schedules bots={[]} />, (cmd, args) => {
    if (cmd === 'automation_action') return (args as {action:string}).action === 'list' ? [job] : []
    if (cmd === 'automation_show') return job
    if (cmd === 'automation_edit') edited = args
  })
  await press('Details')
  expect(document.body.textContent).toContain('Private context')
  await press('Edit')
  await fill('Name', 'Changed')
  await press('Save changes')
  expect(edited).toMatchObject({ id: 6, patch: { command: job.command, bot: 'rev', prompt: job.prompt } })
})
