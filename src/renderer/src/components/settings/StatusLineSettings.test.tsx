import { act } from 'react'
import { expect, it } from 'vitest'
import type { StatusLineConfig, StatusLineRun, StatusLineState } from '@/lib/ipc'
import { useApp } from '@/store/app-store'
import { button, fill, mount, press } from '@/test-fixture'
import { StatusLineSettings } from './StatusLineSettings'

/** The core's rules in short: the hash follows what runs, and only the saved hash can be approved. */
function core() {
  let state: StatusLineState = { config: null, sha256: null, approved: false }
  let ok: string | null = null
  const calls: [string, unknown][] = []
  const run: { answer: Partial<StatusLineRun> } = { answer: {} }
  const set = (config: StatusLineConfig | null) => {
    const sha256 = config && `sha-${config.shell}-${config.command}-${config.args.join()}`
    return (state = { config, sha256, approved: sha256 !== null && sha256 === ok })
  }
  const answer = (command: string, args: unknown): unknown => {
    calls.push([command, args])
    if (command === 'statusline_get') return state
    if (command === 'statusline_save') return set((args as { config: StatusLineConfig }).config)
    if (command === 'statusline_clear') return set(null)
    if (command === 'statusline_approve') {
      ok = (args as { sha256: string }).sha256
      return set(state.config)
    }
    if (command === 'statusline_run') return {
      approved: true, stdout: '\x1b[1mready\x1b[0m', stderr: '', exitCode: 0, timedOut: false, truncated: false, superseded: false, durationMs: 4, error: null, ...run.answer
    }
  }
  return { calls, run, answer, ran: () => calls.filter(([name]) => name === 'statusline_run').length }
}
const text = (selector: string): string => document.querySelector(selector)?.textContent ?? ''
const page = (): string => document.body.textContent!

it('saves, approves by hash, tests, and asks again once the command changes', async () => {
  const { calls, run, answer, ran } = core()
  await mount(<StatusLineSettings />, answer)
  await fill('Command', './line.sh')
  await press('Save command')
  expect(calls).toContainEqual(['statusline_save', { config: { command: './line.sh', shell: 'system', args: [], timeoutMs: 3000 } }])
  expect(page()).toContain('SHA-256 sha-system-./line.sh-')
  expect(page()).toContain('Not approved')
  expect(button('Run now').disabled).toBe(true)
  await press('Approve this command')
  expect(calls).toContainEqual(['statusline_approve', { sha256: 'sha-system-./line.sh-' }])
  await press('Run now')
  expect(text('[aria-label=Preview]')).toBe('ready')
  expect(document.querySelector<HTMLElement>('[aria-label=Preview] span')!.style.fontWeight).toBe('600')

  run.answer = { exitCode: 3, stdout: 'half', stderr: '<b>trace</b>', truncated: true, timedOut: true, error: 'It broke' }
  await press('Run now')
  expect(text('[aria-label=Preview]')).toBe('half')
  expect(text('[aria-label=Diagnostics]')).toMatch(/default status bar shows.*Exit code3.*Timed outyes.*Output cut offyes.*It broke<b>trace<\/b>/)

  // The change alone already takes the approval off the screen.
  await fill('Command', './line.sh --more')
  expect(page()).toContain('Not approved')
  expect([button('Run now').disabled, button('Approve this command').disabled]).toEqual([true, true])
  await press('Save command')
  expect(page()).toContain('SHA-256 sha-system-./line.sh --more-')
  expect([button('Run now').disabled, button('Approve this command').disabled]).toEqual([true, false])
  expect(document.querySelector('[aria-label=Diagnostics]')).toBeNull()
  expect(ran()).toBe(2)
})

it.each([['Run with', 'powershell'], ['Run with', 'direct']])('asks again when "%s" becomes %s', async (label, value) => {
  const { answer } = core()
  await mount(<StatusLineSettings />, answer)
  await fill('Command', '/bin/line')
  await press('Save command')
  await press('Approve this command')
  expect(page()).not.toContain('Not approved')
  await fill('Timeout (ms)', '500')
  expect(page()).not.toContain('Not approved')
  await press('Save command')
  expect(page()).not.toContain('Not approved')
  await fill(label, value)
  expect(page()).toContain('Not approved')
  if (value === 'direct') await fill('Arguments', "--name 'a b'")
  await press('Save command')
  expect(page()).toContain(value === 'direct' ? 'sha-direct-/bin/line---name,a b' : 'sha-powershell')
  expect(button('Run now').disabled).toBe(true)
})

it('removes the command with its approval', async () => {
  const { calls, answer } = core()
  await mount(<StatusLineSettings />, answer)
  await fill('Command', 'date')
  await press('Save command')
  await press('Approve this command')
  await press('Remove command')
  expect(calls.at(-1)).toEqual(['statusline_clear', {}])
  expect(useApp.getState().statusLine).toEqual({ config: null, sha256: null, approved: false })
  expect(document.querySelector('textarea')!.value).toBe('')
})

it('shows why saving failed and keeps the text', async () => {
  const { answer } = core()
  await mount(<StatusLineSettings />, (command, args) => {
    if (command === 'statusline_save') throw 'Use a timeout of 100 to 10000 ms'
    return answer(command, args)
  })
  await fill('Command', 'date')
  await press('Save command')
  expect(text('[role=alert]')).toContain('Use a timeout')
  expect(document.querySelector('textarea')!.value).toBe('date')
})

it('raises a short interval to the limit and keeps 0 as off', async () => {
  await mount(<StatusLineSettings />, core().answer)
  const label = 'Also run every (seconds)'
  const input = () => document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!
  for (const [typed, kept] of [['1', 5], ['3', 5], ['12', 12], ['-4', 0], ['', 0]] as const) {
    await fill(label, typed)
    await act(async () => void input().dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
    expect([useApp.getState().settings.statusLinePoll, input().value], typed).toEqual([kept, String(kept)])
  }
})

it.each([['Prefill TPS', 'showPrefillTps'], ['Decode TPS', 'showDecodeTps'], ['Cache Hit', 'showCacheHit']] as const)('turns %s of the status bar off and on', async (label, key) => {
  await mount(<StatusLineSettings />, core().answer)
  const toggle = () => document.querySelector<HTMLElement>(`[role=switch][aria-label="${label}"]`)!
  expect(toggle().getAttribute('aria-checked')).toBe('true')
  await act(async () => toggle().click())
  expect([useApp.getState().settings[key], toggle().getAttribute('aria-checked')]).toEqual([false, 'false'])
  await act(async () => toggle().click())
  expect(useApp.getState().settings[key]).toBe(true)
})
