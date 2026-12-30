import { compact } from './format'
import type { TurnPerfMetrics } from './ipc'

export const ESTIMATE_NOTE = 'TTFT 기준 실효 추정치·네트워크 지연 포함'
const NONE = '—'

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

/** Tokens per second, or null for what is no speed: nothing measured, zero, or a number that is none. */
function rate(value: unknown): string | null {
  if (!isCount(value)) return null
  const text = value < 1000 ? value.toFixed(1) : compact(value)
  return Number(text) === 0 ? null : `${text} t/s`
}

/** What the status bar says. A dash is a number nobody measured, never a guess. */
export function perfLabels(metrics: TurnPerfMetrics | null | undefined): { prefill: string; decode: string; cache: string } {
  const prefill = rate(metrics?.prefillTps)
  const mark = metrics?.prefillTpsSource === 'exact' ? '' : metrics?.prefillTpsSource === 'ttft_estimate' ? '~' : null
  const { cacheReadTokens: cached, cacheHitPct: percent } = metrics ?? {}
  return {
    prefill: `Pre ${prefill === null || mark === null ? NONE : mark + prefill}`,
    decode: `Dec ${rate(metrics?.decodeTps) ?? NONE}`,
    cache: `Cache ${isCount(cached) && isCount(percent) && percent <= 100 ? `${compact(Math.round(cached))} (${Math.round(percent)}%)` : NONE}`
  }
}

/** The numbers behind them, one per line. */
export function perfDetails(metrics: TurnPerfMetrics | null | undefined): string {
  const say = (value: unknown, unit = ''): string => (isCount(value) ? `${Math.round(value).toLocaleString('en-US')}${unit}` : NONE)
  return [
    `입력 토큰: ${say(metrics?.inputTokens)}`,
    `캐시 읽기 토큰: ${say(metrics?.cacheReadTokens)}`,
    `캐시 생성 토큰: ${say(metrics?.cacheCreationTokens)}`,
    `출력 토큰: ${say(metrics?.outputTokens)}`,
    `TTFT: ${say(metrics?.ttftMs, ' ms')}`,
    ...(isCount(metrics?.prefillMs) ? [`서버 Prefill 시간: ${say(metrics.prefillMs, ' ms')}`] : []),
    `디코드 시간: ${say(metrics?.decodeMs, ' ms')}`,
    ...(metrics?.prefillTpsSource === 'ttft_estimate' ? [`Prefill: ${ESTIMATE_NOTE}`] : [])
  ].join('\n')
}
