import { act } from 'react'
import { expect, it } from 'vitest'
import type { EventHook } from '@/lib/local'
import { useApp, type SettingsSection } from '@/store/app-store'
import { button, fill, mount, press } from '@/test-fixture'
import { shows, until } from '@/test-setup'
import { SettingsPage } from './SettingsPage'

type Args = Record<string, unknown>
async function open(section: SettingsSection, answers: Record<string, unknown>) {
  const calls: [string, Args][] = []
  await mount(<SettingsPage />, (command, args) => {
    calls.push([command, args as Args])
    const answer = answers[command]
    return typeof answer === 'function' ? answer(args) : answer
  })
  await act(async () => useApp.setState({ settingsSection: section }))
  return { calls, sent: (name: string) => calls.filter(([command]) => command === name).map(([, args]) => args) }
}

it('adds, chooses and removes accounts, for all or for one bot', async () => {
  const accounts = [{ agentId: 'codex', name: 'work', home: '/homes/work', selected: true }]
  const { sent } = await open('accounts', {
    bots_list: [{ slug: 'rev', name: 'Reviewer' }], account_list: () => accounts, cooldown_list: []
  })
  await shows('/homes/work')
  await fill('Account of Codex', '')
  await fill('Choose for', 'rev')
  await until('the accounts of the bot', () => sent('account_list').some((args) => args.bot === 'rev'))
  await fill('Account of Codex', 'work')
  await press('Add account')
  await fill('Agent CLI', 'codex')
  await fill('Name', 'home')
  await fill('Folder', '/homes/home')
  await press('Add')
  await press('Remove account work')
  await shows('Its folder /homes/work and the login in it stay')
  expect(sent('account_change')).toHaveLength(3)
  await press('Remove')
  expect(sent('account_change')).toEqual([
    { action: 'unselect', input: { agent: 'codex', name: '' } },
    { action: 'select', input: { agent: 'codex', name: 'work', bot: 'rev' } },
    { action: 'add', input: { agent: 'codex', name: 'home', home: '/homes/home' } },
    { action: 'remove', input: { agent: 'codex', name: 'work' } }
  ])
})

it('lists cooldowns in words and ends one or all of them', async () => {
  const { sent } = await open('accounts', {
    account_list: [], bots_list: [],
    cooldown_list: [
      { agentId: 'codex', model: 'gpt', account: 'work', reason: 'rate_limit', remainingMs: 15_120_000 },
      { agentId: 'claude', model: '', account: '', reason: 'overloaded', remainingMs: 30_000 }
    ]
  })
  await shows('usage limit reached, 4 h 12 min left')
  await shows('claude · default model')
  expect(sent('cooldown_reset')).toEqual([])
  await press('End the cooldown of codex · gpt · work')
  await press('End all')
  expect(sent('cooldown_reset')).toEqual([{ agent: 'codex', model: 'gpt', account: 'work' }, { agent: null, model: '', account: '' }])
})

it('says why an installed agent cannot start', async () => {
  await open('agents', { workspace_verify_bash: true })
  const [claude] = useApp.getState().agents!
  await act(async () => useApp.setState({ agents: [{ ...claude, error: 'Account home changed' }] }))
  await shows('Cannot start: Account home changed')
})

const hook = (id: number, state: EventHook['state'], extra: Partial<EventHook> = {}): EventHook =>
  ({ id, event: 'worker.done', command: [`/bin/h${id}`, 'a b'], state, path: `/real/h${id}`, sha256: `hash-${id}`, ...extra })

it('approves a hook only after showing its event, command, real path and hash', async () => {
  const { sent } = await open('events', {
    notifications_get: { enabled: true, recent: [{ id: 1, kind: 'item.needs_you', title: 'Look', bot: 'rev', createdAt: 0, notice: 'limited' }] },
    event_hook_list: {
      events: ['worker.done', 'gate.created'], runs: [{ eventId: 3, event: 'worker.done', title: 'Ship it', hookId: 1, status: 'timeout', exitCode: null, error: 'Stopped after 30 s', startedAt: 0, finishedAt: 1 }],
      hooks: [hook(1, 'trusted'), hook(2, 'untrusted'), hook(3, 'changed'), hook(4, 'invalid', { path: undefined, sha256: undefined, error: 'Not a program' })]
    },
    event_hook_test: { status: 'done', error: null, exitCode: 0, stdout: 'hello', stderr: '', durationMs: 12 }
  })
  for (const text of ['An item needs you · rev', 'too many at once', 'Approved', 'Not approved', 'Changed since approval', 'Cannot run', 'Not a program', 'Stopped after 30 s']) {
    await shows(text)
  }
  const names = [...document.querySelectorAll('button')].map((node) => node.getAttribute('aria-label') ?? '')
  expect(names.filter((name) => /^(Test|Review) /.test(name))).toEqual(["Test /bin/h1 'a b'", "Review /bin/h2 'a b'", "Review /bin/h3 'a b'"])
  await press("Review /bin/h3 'a b'")
  const dialog = document.querySelector<HTMLElement>('[role=dialog]')!
  for (const text of ['A worker finished', "/bin/h3 'a b'", '/real/h3', 'hash-3']) {
    expect(dialog.textContent).toContain(text)
  }
  expect(sent('event_hook_trust')).toEqual([])
  await press('Approve', dialog)
  expect(sent('event_hook_trust')).toEqual([{ id: 3, sha256: 'hash-3' }])
  await press("Test /bin/h1 'a b'")
  await shows('Test: done, exit code 0, 12 ms')
  await press("Remove /bin/h4 'a b'")
  expect(sent('event_hook_remove')).toEqual([])
  await press('Remove')
  expect(sent('event_hook_remove')).toEqual([{ id: 4 }])
  await press('Add hook')
  await fill('Event', 'gate.created')
  await fill('Program and arguments', "/bin/say 'two words'")
  await press('Add')
  expect(sent('event_hook_add')).toEqual([{ event: 'gate.created', command: ['/bin/say', 'two words'] }])
  await press('Show notifications')
  expect(sent('notifications_set')).toEqual([{ enabled: false }])
})

it('offers to replace or drop a login entry that starts another copy', async () => {
  const { sent } = await open('appearance', { daemon_autostart_status: { enabled: true, state: 'moved', program: '/old/orca-lite-daemon' } })
  await shows('이전 위치')
  await shows('/old/orca-lite-daemon')
  expect(button('OS 로그인 시 경량 데몬 상주').getAttribute('aria-checked')).toBe('true')
  expect(sent('daemon_autostart_set')).toEqual([])
  await press('Use this app')
  await press('OS 로그인 시 경량 데몬 상주')
  expect(sent('daemon_autostart_set')).toEqual([{ enabled: true }, { enabled: false }])
})
