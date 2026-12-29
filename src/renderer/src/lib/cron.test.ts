import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  cronToVisual,
  describeCron,
  formatNextRun,
  nextCronRuns,
  parseCron,
  validateCron,
  visualToCron,
  type VisualScheduleState
} from './cron'

type Tuple5 = [number, number, number, number, number]

type ParityFixtures = {
  valid: {
    name: string
    cron: string
    from: Tuple5
    count: number
    expected: Tuple5[]
  }[]
  invalid: string[]
}

const fixturePath = resolve(process.cwd(), 'crates/orca-lite-core/tests/fixtures/cron-parity.json')
const fixtures = JSON.parse(readFileSync(fixturePath, 'utf8')) as ParityFixtures

const toLocalDate = ([y, m, d, hh, mm]: Tuple5): Date => new Date(y, m - 1, d, hh, mm, 0, 0)
const toTuple = (date: Date): Tuple5 => [
  date.getFullYear(),
  date.getMonth() + 1,
  date.getDate(),
  date.getHours(),
  date.getMinutes()
]

describe('Rust <-> TypeScript cron parity fixtures', () => {
  it('loads a rich shared fixture set', () => {
    expect(fixtures.valid.length).toBeGreaterThanOrEqual(25)
    expect(fixtures.invalid.length).toBeGreaterThanOrEqual(15)
  })

  it.each(fixtures.valid)('matches Rust next_n_after for $name ($cron)', ({ cron, from, count, expected }) => {
    const parsed = parseCron(cron)
    expect(parsed.ok).toBe(true)
    const actual = nextCronRuns(cron, toLocalDate(from), count).map(toTuple)
    expect(actual).toEqual(expected)
    const validation = validateCron(cron, toLocalDate(from), count)
    if (expected.length === 0) {
      expect(validation.ok).toBe(false)
      if (!validation.ok) {
        expect(validation.error).toContain('불가능한 스케줄')
      }
    } else {
      expect(validation.ok).toBe(true)
      if (validation.ok) {
        expect(validation.nextRuns.map(toTuple)).toEqual(expected)
        expect(validation.summary).toContain('(로컬 시간)')
      }
    }
  })

  it.each(fixtures.invalid)('rejects invalid cron expression %j', (expr) => {
    const parsed = parseCron(expr)
    expect(parsed.ok).toBe(false)
    expect(nextCronRuns(expr, new Date(2026, 11, 24, 17, 30), 3)).toEqual([])
    const validation = validateCron(expr, new Date(2026, 11, 24, 17, 30))
    expect(validation.ok).toBe(false)
    if (!validation.ok) {
      expect(validation.error.length).toBeGreaterThan(0)
    }
  })

  it('terminates immediately (<100ms) on impossible schedules without infinite looping', () => {
    const impossible = [
      '0 0 30 2 *',
      '0 0 31 2 *',
      '0 0 31 4 *',
      '0 0 31 6 *',
      '0 0 31 9 *',
      '0 0 31 11 *',
      '0 0 31 2,4,6,9,11 *'
    ]
    const from = new Date(2026, 11, 24, 17, 30)
    const start = performance.now()
    for (const expr of impossible) {
      expect(nextCronRuns(expr, from, 3)).toEqual([])
      const res = validateCron(expr, from)
      expect(res.ok).toBe(false)
    }
    const elapsedMs = performance.now() - start
    expect(elapsedMs).toBeLessThan(100)
  })
})

describe('Korean natural-language summary (describeCron) and local-time formatting', () => {
  it.each([
    ['* * * * *', '매분 실행 (로컬 시간)'],
    ['*/15 * * * *', '15분마다 실행 (로컬 시간)'],
    ['0 * * * *', '매시간 정각 실행 (로컬 시간)'],
    ['0 */3 * * *', '3시간마다 정각 실행 (로컬 시간)'],
    ['0 9 * * *', '매일 오전 9:00 실행 (로컬 시간)'],
    ['30 17 * * *', '매일 오후 5:30 실행 (로컬 시간)'],
    ['0 9 * * 1-5', '매주 월~금 오전 9:00 실행 (로컬 시간)'],
    ['30 20 * * 0,6', '매주 토·일 오후 8:30 실행 (로컬 시간)'],
    ['0 9 * * mon,wed,fri', '매주 월·수·금 오전 9:00 실행 (로컬 시간)'],
    ['0 9 * * 7', '매주 일 오전 9:00 실행 (로컬 시간)'],
    ['0 8 15 * *', '매월 15일 오전 8:00 실행 (로컬 시간)'],
    ['0 0 1 jan *', '매년 1월 1일 오전 12:00 실행 (로컬 시간)'],
    ['0 9 15 mar,jun,sep,dec *', '매년 3·6·9·12월 15일 오전 9:00 실행 (로컬 시간)']
  ])('summarizes %s as %s', (expr, expected) => {
    expect(describeCron(expr)).toBe(expected)
  })

  it('always labels local time even for complex expressions', () => {
    for (const expr of ['5,10 8-10/2 * * *', '0 0 13 * 5', '5/20 9 * * *', '0 9 */2 * 5']) {
      const summary = describeCron(expr)
      expect(summary).toContain('(로컬 시간)')
      expect(summary).not.toBe(expr)
    }
  })

  it('produces friendly warnings only when relevant', () => {
    const daily = validateCron('0 9 * * *', new Date(2026, 11, 24, 17, 30))
    expect(daily.ok && daily.warnings).toEqual([])

    const monthly31 = validateCron('0 8 31 * *', new Date(2026, 11, 24, 17, 30))
    expect(monthly31.ok && monthly31.warnings).toContain('29~31일은 해당 날짜가 없는 짧은 달에는 건너뜁니다.')

    const leap = validateCron('0 0 29 2 *', new Date(2026, 11, 24, 17, 30))
    expect(leap.ok && leap.warnings).toContain('2월 29일은 윤년에만 실행됩니다.')

    const either = validateCron('0 0 13 * 5', new Date(2026, 11, 24, 17, 30))
    expect(either.ok && either.warnings).toContain('일과 요일을 모두 지정하면 둘 중 하나만 일치해도 실행됩니다.')
  })

  it('formats local date with Korean weekday and AM/PM time', () => {
    expect(formatNextRun(new Date(2026, 11, 25, 9, 0))).toBe('2026.12.25 (금) 오전 9:00')
    expect(formatNextRun(new Date(2026, 11, 26, 20, 30))).toBe('2026.12.26 (토) 오후 8:30')
  })
})

describe('bidirectional visual schedule builder codec', () => {
  it.each<[VisualScheduleState, string]>([
    [{ mode: 'interval', unit: 'minutes', every: 1 }, '* * * * *'],
    [{ mode: 'interval', unit: 'minutes', every: 5 }, '*/5 * * * *'],
    [{ mode: 'interval', unit: 'minutes', every: 15 }, '*/15 * * * *'],
    [{ mode: 'interval', unit: 'hours', every: 1 }, '0 * * * *'],
    [{ mode: 'interval', unit: 'hours', every: 3 }, '0 */3 * * *'],
    [{ mode: 'daily', hour: 9, minute: 0 }, '0 9 * * *'],
    [{ mode: 'daily', hour: 17, minute: 30 }, '30 17 * * *'],
    [{ mode: 'weekly', weekdays: [1, 2, 3, 4, 5], hour: 9, minute: 0 }, '0 9 * * 1-5'],
    [{ mode: 'weekly', weekdays: [0, 6], hour: 20, minute: 30 }, '30 20 * * 0,6'],
    [{ mode: 'weekly', weekdays: [1, 3, 5], hour: 8, minute: 15 }, '15 8 * * 1,3,5'],
    [{ mode: 'monthly', day: 15, hour: 8, minute: 0 }, '0 8 15 * *'],
    [{ mode: 'monthly', day: 31, hour: 23, minute: 45 }, '45 23 31 * *']
  ])('roundtrips %j <-> %s losslessly', (state, cron) => {
    expect(visualToCron(state)).toBe(cron)
    expect(cronToVisual(cron)).toEqual(state)
  })

  it('normalizes Sunday 7 and named weekdays into equivalent visual weekly state', () => {
    expect(cronToVisual('0 9 * * 7')).toEqual({ mode: 'weekly', weekdays: [0], hour: 9, minute: 0 })
    expect(cronToVisual('0 9 * * mon,wed,fri')).toEqual({
      mode: 'weekly',
      weekdays: [1, 3, 5],
      hour: 9,
      minute: 0
    })
  })

  it.each([
    '5,10 8-10/2 * * *',
    '0 0 1 jan *',
    '0 9 15 mar,jun,sep,dec *',
    '0 0 13 * 5',
    '15 * * * *',
    '15 */2 * * *',
    '0 9 1,15 * *',
    '0 0 30 2 *',
    '60 * * * *'
  ])('preserves complex or invalid cron %s losslessly in advanced mode', (expr) => {
    const decoded = cronToVisual(expr)
    expect(decoded).toEqual({ mode: 'advanced', raw: expr })
    expect(visualToCron(decoded)).toBe(expr)
  })
})
