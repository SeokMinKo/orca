import { expect, it } from 'vitest'
import type { TurnPerfMetrics } from './ipc'
import { ESTIMATE_NOTE, perfDetails, perfLabels } from './perf'

const metrics: TurnPerfMetrics = {
  inputTokens: 3117, outputTokens: 147, cacheReadTokens: 14_200, cacheCreationTokens: 0, totalPromptTokens: 17_317, cacheHitPct: 82,
  ttftMs: 692, prefillMs: null, prefillTps: 1800, prefillTpsSource: 'ttft_estimate', decodeMs: 2150, decodeTps: 68.4, totalDurationMs: 2842, streaming: false
}
const NONE = { prefill: 'Pre —', decode: 'Dec —', cache: 'Cache —' }

it('marks an estimate and says in the details what is in it', () => {
  expect(perfLabels(metrics)).toEqual({ prefill: 'Pre ~1.8k t/s', decode: 'Dec 68.4 t/s', cache: 'Cache 14.2k (82%)' })
  expect(perfDetails(metrics)).toContain(ESTIMATE_NOTE)
  expect(ESTIMATE_NOTE).toBe('TTFT 기준 실효 추정치·네트워크 지연 포함')
  expect(perfDetails(metrics)).toMatch(/입력 토큰: 3,117[\s\S]*캐시 읽기 토큰: 14,200[\s\S]*캐시 생성 토큰: 0[\s\S]*출력 토큰: 147[\s\S]*TTFT: 692 ms[\s\S]*디코드 시간: 2,150 ms/)
  expect(perfDetails(metrics)).not.toContain('서버 Prefill')
})

it('shows the time of the server without the mark of an estimate', () => {
  const exact = { ...metrics, prefillTpsSource: 'exact' as const, prefillMs: 410 }
  expect(perfLabels(exact).prefill).toBe('Pre 1.8k t/s')
  expect(perfDetails(exact)).toContain('서버 Prefill 시간: 410 ms')
  expect(perfDetails(exact)).not.toContain(ESTIMATE_NOTE)
})

it('says zero cached tokens when the CLI reported zero', () => {
  expect(perfLabels({ ...metrics, cacheReadTokens: 0, cacheHitPct: 0 }).cache).toBe('Cache 0 (0%)')
})

it.each([null, undefined])('shows a dash for each without metrics (%s)', (none) => {
  expect(perfLabels(none)).toEqual(NONE)
  expect(perfDetails(none)).not.toMatch(/NaN|Infinity|\d/)
})

it.each([NaN, Infinity, -Infinity, -1, null, undefined, '12'])('never makes a number out of %s', (bad) => {
  const broken = Object.fromEntries(Object.keys(metrics).map((key) => [key, bad])) as unknown as TurnPerfMetrics
  expect(perfLabels(broken)).toEqual(NONE)
  expect(perfDetails(broken)).not.toMatch(/NaN|Infinity|-?\d/)
})

it('treats a rate of zero, or one that rounds to it, as not measured', () => {
  for (const zero of [0, 0.01]) expect(perfLabels({ ...metrics, prefillTps: zero, decodeTps: zero })).toMatchObject({ prefill: 'Pre —', decode: 'Dec —' })
  expect(perfLabels({ ...metrics, cacheHitPct: 140 }).cache).toBe('Cache —')
  expect(perfLabels({ ...metrics, prefillTpsSource: null }).prefill).toBe('Pre —')
})
