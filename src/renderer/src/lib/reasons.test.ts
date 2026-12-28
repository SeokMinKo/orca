import { expect, it } from 'vitest'
import type { FallbackTrace, Limit } from './ipc'
import { duration } from './format'
import { limitText, reasonText, shortestWait, waitText } from './reasons'

it('says every reason of the core in words, and an unknown one as it is', () => {
  expect(['cooldown', 'rate_limit', 'overloaded', 'provider_error', 'auth_error', 'cli_unavailable'].map(reasonText)).toEqual([
    'cooling down', 'usage limit reached', 'provider overloaded', 'provider error', 'signed out', 'not installed'
  ])
  expect(reasonText('new_reason')).toBe('new reason')
})

it.each([[1, '1 s'], [59_001, '60 s'], [60_000, '1 min'], [3_600_000, '1 h'], [15_120_000, '4 h 12 min'], [180_000_000, '2 d 2 h']])('waits %i ms as %s', (ms, text) => {
  expect(waitText(ms)).toBe(text)
})

it.each([[900, '900 ms'], [1200, '1.2s'], [59_970, '1m 0s'], [119_700, '2m 0s'], [61_000, '1m 1s']])('shows %i ms as %s', (ms, text) => {
  expect(duration(ms)).toBe(text)
})

it('gives the shortest wait only when every candidate was cooling down', () => {
  const trace = (...attempts: [string, number?][]): FallbackTrace => ({
    fellBack: false, primary: { agentId: 'claude' }, actual: null, category: 'cooldown',
    attempts: attempts.map(([category, remainingMs]) => ({ agentId: 'claude', category, error: '', remainingMs }))
  })
  expect(shortestWait(trace(['cooldown', 9000], ['cooldown', 4000]))).toBe(4000)
  expect(shortestWait(trace(['cooldown', 9000], ['rate_limit']))).toBeNull()
  expect(shortestWait({ ...trace(['cooldown', 9000]), actual: { agentId: 'codex' } })).toBeNull()
  expect(shortestWait(trace())).toBeNull()
  expect(shortestWait(null)).toBeNull()
})

it('explains each limit without its code', () => {
  const codes: Limit['code'][] = ['mcp_config_invalid', 'no_sandbox', 'session_mcp_unsupported', 'transport_unsupported', 'tools_disabled', 'allow_tools_unsupported', 'server_missing']
  for (const code of codes) {
    const text = limitText({ code, agentId: 'codex', server: 'files', transport: 'sse', message: 'codex: files is off. Allow its tools.' }, 'Codex')
    expect(text).not.toContain(code)
    expect(text).toContain('Codex')
    expect(text).not.toContain('codex:')
  }
})
