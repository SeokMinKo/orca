/**
 * Zero-dependency 5-field Cron parser, validator, local-time next-run evaluator,
 * Korean natural-language summarizer, and bidirectional visual schedule builder codec.
 *
 * Parity contract: mirrors `crates/orca-lite-core/src/cron.rs` 100% identically.
 */

const MINUTE_MS = 60_000
/** Long enough for February 29 across a century that skips one. Mirrors Rust `HORIZON_DAYS`. */
export const HORIZON_DAYS = 366 * 9

const MONTHS = ['', 'jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'] as const
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
const MAX_DAY_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const
const MAX_U32 = 0xffff_ffff

const WEEKDAY_KO = ['일', '월', '화', '수', '목', '금', '토'] as const
/** Natural Korean week order: Mon..Sun (cron values 1..6, 0). */
export const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const

export type ParsedCron = {
  readonly raw: string
  readonly fields: readonly [string, string, string, string, string]
  readonly minutes: readonly number[]
  readonly hours: readonly number[]
  readonly days: readonly number[]
  readonly months: readonly number[]
  readonly weekdays: readonly number[]
  readonly minuteMask: readonly boolean[]
  readonly hourMask: readonly boolean[]
  readonly dayMask: readonly boolean[]
  readonly monthMask: readonly boolean[]
  readonly weekdayMask: readonly boolean[]
  readonly eitherDay: boolean
}

export type CronParseResult =
  | { readonly ok: true; readonly parsed: ParsedCron }
  | { readonly ok: false; readonly error: string }

export type CronValidationResult =
  | {
      readonly ok: true
      readonly parsed: ParsedCron
      readonly summary: string
      readonly nextRuns: readonly Date[]
      readonly warnings: readonly string[]
    }
  | { readonly ok: false; readonly error: string }

export type VisualScheduleMode = 'interval' | 'daily' | 'weekly' | 'monthly' | 'advanced'
export type IntervalUnit = 'minutes' | 'hours'

export type VisualScheduleState =
  | { readonly mode: 'interval'; readonly unit: IntervalUnit; readonly every: number }
  | { readonly mode: 'daily'; readonly hour: number; readonly minute: number }
  | { readonly mode: 'weekly'; readonly weekdays: readonly number[]; readonly hour: number; readonly minute: number }
  | { readonly mode: 'monthly'; readonly day: number; readonly hour: number; readonly minute: number }
  | { readonly mode: 'advanced'; readonly raw: string }

function parseNumber(text: string, names: readonly string[]): number | null {
  if (text.length === 0) return null
  const lower = text.toLowerCase()
  const named = names.indexOf(lower)
  if (named >= 0) return named
  if (!/^[0-9]+$/.test(text)) return null
  const value = Number(text)
  if (!Number.isSafeInteger(value) || value > MAX_U32) return null
  return value
}

type FieldParseResult =
  | { readonly ok: true; readonly mask: boolean[] }
  | { readonly ok: false; readonly error: string }

function parseField(
  text: string,
  min: number,
  max: number,
  names: readonly string[],
  fieldLabel: string
): FieldParseResult {
  const mask = Array<boolean>(max + 1).fill(false)
  for (const part of text.split(',')) {
    if (part.length === 0) {
      return { ok: false, error: `${fieldLabel} 필드에 빈 항목이 있습니다. (입력: ${text})` }
    }
    const slash = part.indexOf('/')
    const hasSlash = slash >= 0
    const range = hasSlash ? part.slice(0, slash) : part
    let step = 1
    if (hasSlash) {
      const stepText = part.slice(slash + 1)
      const parsedStep = parseNumber(stepText, [])
      if (parsedStep === null || parsedStep <= 0) {
        return {
          ok: false,
          error: `${fieldLabel} 필드의 간격(/${stepText})은 1 이상의 정수여야 합니다.`
        }
      }
      step = parsedStep
    }
    let from: number
    let to: number
    if (range === '*') {
      from = min
      to = max
    } else {
      const dash = range.indexOf('-')
      if (dash >= 0) {
        const a = parseNumber(range.slice(0, dash), names)
        const b = parseNumber(range.slice(dash + 1), names)
        if (a === null || b === null) {
          return { ok: false, error: `${fieldLabel} 필드 형식이 올바르지 않습니다. (입력: ${part})` }
        }
        from = a
        to = b
      } else {
        const value = parseNumber(range, names)
        if (value === null) {
          return { ok: false, error: `${fieldLabel} 필드 형식이 올바르지 않습니다. (입력: ${part})` }
        }
        from = value
        to = hasSlash ? max : value
      }
    }
    if (from < min || to > max) {
      return {
        ok: false,
        error: `${fieldLabel} 필드의 값은 ${min}~${max} 범위여야 합니다. (입력: ${part})`
      }
    }
    if (from > to) {
      return {
        ok: false,
        error: `${fieldLabel} 필드의 범위(${part})에서 시작 값이 끝 값보다 클 수 없습니다.`
      }
    }
    for (let n = from; n <= to; n += step) {
      mask[n] = true
    }
  }
  return { ok: true, mask }
}

function collectValues(mask: readonly boolean[], min: number, max: number): number[] {
  const values: number[] = []
  for (let i = min; i <= max; i++) {
    if (mask[i]) values.push(i)
  }
  return values
}

export function parseCron(expr: string): CronParseResult {
  const trimmed = expr.trim()
  if (!trimmed) {
    return { ok: false, error: 'Cron 식을 입력해 주세요. (예: 0 9 * * 1-5)' }
  }
  const parts = trimmed.split(/\s+/)
  if (parts.length !== 5) {
    return {
      ok: false,
      error: `Cron 식은 공백으로 구분된 5개 필드(분 시 일 월 요일)여야 합니다. (현재 ${parts.length}개)`
    }
  }
  const [minutesText, hoursText, daysText, monthsText, weekdaysText] = parts
  const minuteRes = parseField(minutesText, 0, 59, [], '분')
  if (!minuteRes.ok) return minuteRes
  const hourRes = parseField(hoursText, 0, 23, [], '시')
  if (!hourRes.ok) return hourRes
  const dayRes = parseField(daysText, 1, 31, [], '일')
  if (!dayRes.ok) return dayRes
  const monthRes = parseField(monthsText, 1, 12, MONTHS, '월')
  if (!monthRes.ok) return monthRes
  const weekRes = parseField(weekdaysText, 0, 7, DAYS, '요일')
  if (!weekRes.ok) return weekRes

  // Sunday is both 0 and 7.
  const weekdayMask = Array<boolean>(7).fill(false)
  for (let i = 0; i <= 6; i++) {
    weekdayMask[i] = weekRes.mask[i]
  }
  if (weekRes.mask[7]) {
    weekdayMask[0] = true
  }

  return {
    ok: true,
    parsed: {
      raw: expr,
      fields: [minutesText, hoursText, daysText, monthsText, weekdaysText],
      minutes: collectValues(minuteRes.mask, 0, 59),
      hours: collectValues(hourRes.mask, 0, 23),
      days: collectValues(dayRes.mask, 1, 31),
      months: collectValues(monthRes.mask, 1, 12),
      weekdays: collectValues(weekdayMask, 0, 6),
      minuteMask: minuteRes.mask,
      hourMask: hourRes.mask,
      dayMask: dayRes.mask,
      monthMask: monthRes.mask,
      weekdayMask,
      eitherDay: !daysText.startsWith('*') && !weekdaysText.startsWith('*')
    }
  }
}

function hasPossibleDate(parsed: ParsedCron): boolean {
  if (parsed.eitherDay) return true
  for (const month of parsed.months) {
    const maxDay = MAX_DAY_IN_MONTH[month]
    for (const day of parsed.days) {
      if (day <= maxDay) return true
    }
  }
  return false
}

function dayMatches(parsed: ParsedCron, date: Date): boolean {
  const monthOk = parsed.monthMask[date.getMonth() + 1]
  if (!monthOk) return false
  const domOk = parsed.dayMask[date.getDate()]
  const dowOk = parsed.weekdayMask[date.getDay()]
  return parsed.eitherDay ? domOk || dowOk : domOk && dowOk
}

/** The first moment of the next hour or day in local time, matching Rust `start_of_next`. */
function startOfNext(date: Date, day: boolean): number {
  const next = day
    ? new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 0, 0, 0, 0)
    : new Date(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours() + 1, 0, 0, 0)
  return next.getTime()
}

function nextAfterParsed(parsed: ParsedCron, ms: number): number | null {
  if (!hasPossibleDate(parsed)) return null
  let at = (Math.floor(ms / MINUTE_MS) + 1) * MINUTE_MS
  const end = at + HORIZON_DAYS * 24 * 60 * MINUTE_MS
  while (at < end) {
    const d = new Date(at)
    let next: number
    if (!dayMatches(parsed, d)) {
      next = startOfNext(d, true)
    } else if (!parsed.hourMask[d.getHours()]) {
      next = startOfNext(d, false)
    } else if (!parsed.minuteMask[d.getMinutes()]) {
      next = at + MINUTE_MS
    } else {
      return at
    }
    // An hour that daylight saving repeats must not lead back to where this started.
    at = Math.max(next, at + MINUTE_MS)
  }
  return null
}

function nextRunsParsed(parsed: ParsedCron, fromMs: number, count: number): Date[] {
  if (count <= 0 || !hasPossibleDate(parsed)) return []
  const runs: Date[] = []
  let cursor = fromMs
  for (let i = 0; i < count; i++) {
    const next = nextAfterParsed(parsed, cursor)
    if (next === null) break
    runs.push(new Date(next))
    cursor = next
  }
  return runs
}

/** Compute up to `count` local-time occurrences strictly after `fromDate`. */
export function nextCronRuns(expr: string, fromDate: Date = new Date(), count = 3): Date[] {
  const result = parseCron(expr)
  if (!result.ok) return []
  return nextRunsParsed(result.parsed, fromDate.getTime(), count)
}

export function formatKoreanTime(hour: number, minute: number): string {
  const period = hour < 12 ? '오전' : '오후'
  const hour12 = hour % 12 === 0 ? 12 : hour % 12
  return `${period} ${hour12}:${String(minute).padStart(2, '0')}`
}

export function formatNextRun(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  const w = WEEKDAY_KO[date.getDay()]
  return `${y}.${m}.${d} (${w}) ${formatKoreanTime(date.getHours(), date.getMinutes())}`
}

function formatWeekdaysKo(weekdays: readonly number[]): string {
  const ordered = WEEKDAY_ORDER.filter((day) => weekdays.includes(day))
  if (ordered.length === 0) return ''
  if (ordered.length === 7) return '매일'
  const indices = ordered.map((day) => WEEKDAY_ORDER.indexOf(day))
  const isContiguous =
    indices.length >= 3 && indices.every((idx, pos) => pos === 0 || idx === indices[pos - 1] + 1)
  if (isContiguous) {
    return `${WEEKDAY_KO[ordered[0]]}~${WEEKDAY_KO[ordered[ordered.length - 1]]}`
  }
  return ordered.map((day) => WEEKDAY_KO[day]).join('·')
}

function formatNumberList(values: readonly number[], suffix: string): string {
  if (values.length === 0) return ''
  if (values.length === 1) return `${values[0]}${suffix}`
  return `${values.join('·')}${suffix}`
}

function extractStep(field: string, min: number, max: number): number | null {
  const match = /^\*\/([1-9]\d*)$/.exec(field)
  if (!match) return null
  const step = Number(match[1])
  return step >= min && step <= max ? step : null
}

function describeParsedCron(parsed: ParsedCron): string {
  const [minF, hourF, domF, monF, dowF] = parsed.fields
  const allMinutes = parsed.minutes.length === 60
  const allHours = parsed.hours.length === 24
  const allDays = parsed.days.length === 31
  const allMonths = parsed.months.length === 12
  const allWeekdays = parsed.weekdays.length === 7
  const singleTime = parsed.hours.length === 1 && parsed.minutes.length === 1
  const suffix = '실행 (로컬 시간)'

  // 1. Every minute / every N minutes
  if (allHours && allDays && allMonths && allWeekdays && domF === '*' && monF === '*' && dowF === '*') {
    if (allMinutes) return `매분 ${suffix}`
    const minStep = extractStep(minF, 1, 59)
    if (minStep !== null) {
      return minStep === 1 ? `매분 ${suffix}` : `${minStep}분마다 ${suffix}`
    }
  }

  // 2. Every hour / every N hours
  if (allDays && allMonths && allWeekdays && domF === '*' && monF === '*' && dowF === '*' && parsed.minutes.length === 1) {
    const m = parsed.minutes[0]
    if (allHours) {
      return m === 0 ? `매시간 정각 ${suffix}` : `매시간 ${m}분 ${suffix}`
    }
    const hourStep = extractStep(hourF, 1, 23)
    if (hourStep !== null) {
      if (hourStep === 1) return m === 0 ? `매시간 정각 ${suffix}` : `매시간 ${m}분 ${suffix}`
      return m === 0 ? `${hourStep}시간마다 정각 ${suffix}` : `${hourStep}시간마다 ${m}분에 ${suffix}`
    }
  }

  // 3. Daily at a single time
  if (allDays && allMonths && allWeekdays && singleTime) {
    return `매일 ${formatKoreanTime(parsed.hours[0], parsed.minutes[0])} ${suffix}`
  }

  // 4. Weekly at a single time
  if (allDays && allMonths && !allWeekdays && !parsed.eitherDay && singleTime) {
    return `매주 ${formatWeekdaysKo(parsed.weekdays)} ${formatKoreanTime(parsed.hours[0], parsed.minutes[0])} ${suffix}`
  }

  // 5. Monthly at a single time
  if (!allDays && allMonths && allWeekdays && !parsed.eitherDay && singleTime) {
    return `매월 ${formatNumberList(parsed.days, '일')} ${formatKoreanTime(parsed.hours[0], parsed.minutes[0])} ${suffix}`
  }

  // 6. Specific months + single time (e.g., yearly / quarterly)
  if (!allMonths && !parsed.eitherDay && singleTime) {
    const monthLabel = formatNumberList(parsed.months, '월')
    const timeLabel = formatKoreanTime(parsed.hours[0], parsed.minutes[0])
    if (!allDays && allWeekdays) {
      return `매년 ${monthLabel} ${formatNumberList(parsed.days, '일')} ${timeLabel} ${suffix}`
    }
    if (allDays && !allWeekdays) {
      return `매년 ${monthLabel} 매주 ${formatWeekdaysKo(parsed.weekdays)} ${timeLabel} ${suffix}`
    }
    if (allDays && allWeekdays) {
      return `매년 ${monthLabel} 매일 ${timeLabel} ${suffix}`
    }
  }

  // 7. General complex Cron breakdown
  const segments: string[] = []
  if (!allMonths) {
    segments.push(`${formatNumberList(parsed.months, '월')}`)
  }
  if (parsed.eitherDay) {
    segments.push(`${formatNumberList(parsed.days, '일')} 또는 ${formatWeekdaysKo(parsed.weekdays)}요일`)
  } else if (!allDays && !allWeekdays) {
    segments.push(`${formatNumberList(parsed.days, '일')} 중 ${formatWeekdaysKo(parsed.weekdays)}요일`)
  } else if (!allDays) {
    segments.push(`${allMonths ? '매월 ' : ''}${formatNumberList(parsed.days, '일')}`)
  } else if (!allWeekdays) {
    segments.push(`매주 ${formatWeekdaysKo(parsed.weekdays)}`)
  } else if (allMonths) {
    segments.push('매일')
  }

  if (singleTime) {
    segments.push(formatKoreanTime(parsed.hours[0], parsed.minutes[0]))
  } else if (allHours && !allMinutes) {
    segments.push(`매시간 ${formatNumberList(parsed.minutes, '분')}`)
  } else if (!allHours && allMinutes) {
    segments.push(`${formatNumberList(parsed.hours, '시')} 매분`)
  } else if (allHours && allMinutes) {
    segments.push('매분')
  } else {
    segments.push(`${formatNumberList(parsed.hours, '시')} ${formatNumberList(parsed.minutes, '분')}`)
  }

  return `${segments.join(' ')} ${suffix}`
}

/** Natural-language Korean summary explicitly labeling local time. */
export function describeCron(expr: string): string {
  const result = parseCron(expr)
  if (!result.ok) return expr
  return describeParsedCron(result.parsed)
}

/** Validate syntax, range, and reachability; compute summary, warnings, and next 3 local runs. */
export function validateCron(expr: string, fromDate: Date = new Date(), count = 3): CronValidationResult {
  const result = parseCron(expr)
  if (!result.ok) return result
  const { parsed } = result
  const nextRuns = nextRunsParsed(parsed, fromDate.getTime(), count)
  if (nextRuns.length === 0) {
    return {
      ok: false,
      error: '실행 시각이 존재하지 않는 불가능한 스케줄입니다. (예: 2월 30일, 4월 31일 등 존재하지 않는 날짜 조합)'
    }
  }
  const warnings: string[] = []
  const allDays = parsed.days.length === 31
  if (!parsed.eitherDay && !allDays && parsed.days.some((d) => d >= 29)) {
    const maxSelectedDay = Math.max(...parsed.days)
    if (parsed.months.length === 1 && parsed.months[0] === 2 && parsed.days.every((d) => d === 29)) {
      warnings.push('2월 29일은 윤년에만 실행됩니다.')
    } else if (
      parsed.months.some((m) => MAX_DAY_IN_MONTH[m] < maxSelectedDay || (m === 2 && maxSelectedDay === 29))
    ) {
      warnings.push('29~31일은 해당 날짜가 없는 짧은 달에는 건너뜁니다.')
    }
  }
  if (parsed.eitherDay) {
    warnings.push('일과 요일을 모두 지정하면 둘 중 하나만 일치해도 실행됩니다.')
  }
  return {
    ok: true,
    parsed,
    summary: describeParsedCron(parsed),
    nextRuns,
    warnings
  }
}

function encodeWeekdays(weekdays: readonly number[]): string {
  const unique = [...new Set(weekdays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b)
  if (unique.length === 0) return '1-5'
  const tokens: string[] = []
  let start = unique[0]
  let end = unique[0]
  const flush = (): void => {
    if (end - start >= 2) tokens.push(`${start}-${end}`)
    else if (end === start + 1) tokens.push(`${start},${end}`)
    else tokens.push(String(start))
  }
  for (let i = 1; i < unique.length; i++) {
    if (unique[i] === end + 1) {
      end = unique[i]
    } else {
      flush()
      start = unique[i]
      end = unique[i]
    }
  }
  flush()
  return tokens.join(',')
}

/** Convert Visual Schedule Builder state into a canonical 5-field Cron expression. */
export function visualToCron(state: VisualScheduleState): string {
  switch (state.mode) {
    case 'interval': {
      if (state.unit === 'minutes') {
        const every = Math.max(1, Math.min(59, Math.trunc(state.every)))
        return every === 1 ? '* * * * *' : `*/${every} * * * *`
      }
      const every = Math.max(1, Math.min(23, Math.trunc(state.every)))
      return every === 1 ? '0 * * * *' : `0 */${every} * * *`
    }
    case 'daily': {
      const hour = Math.max(0, Math.min(23, Math.trunc(state.hour)))
      const minute = Math.max(0, Math.min(59, Math.trunc(state.minute)))
      return `${minute} ${hour} * * *`
    }
    case 'weekly': {
      const hour = Math.max(0, Math.min(23, Math.trunc(state.hour)))
      const minute = Math.max(0, Math.min(59, Math.trunc(state.minute)))
      return `${minute} ${hour} * * ${encodeWeekdays(state.weekdays)}`
    }
    case 'monthly': {
      const day = Math.max(1, Math.min(31, Math.trunc(state.day)))
      const hour = Math.max(0, Math.min(23, Math.trunc(state.hour)))
      const minute = Math.max(0, Math.min(59, Math.trunc(state.minute)))
      return `${minute} ${hour} ${day} * *`
    }
    case 'advanced':
      return state.raw
  }
}

/**
 * Decode a 5-field Cron expression into Visual Schedule Builder state when lossless;
 * otherwise return `{ mode: 'advanced', raw }` so complex or invalid expressions are never corrupted.
 */
export function cronToVisual(expr: string): VisualScheduleState {
  const result = parseCron(expr)
  if (!result.ok) return { mode: 'advanced', raw: expr }
  const { parsed } = result
  const [minF, hourF, domF, monF, dowF] = parsed.fields

  if (monF !== '*' || parsed.eitherDay) {
    return { mode: 'advanced', raw: expr }
  }

  // Interval (minutes): * * * * * or */N * * * *
  if (hourF === '*' && domF === '*' && dowF === '*') {
    if (minF === '*' || minF === '*/1') {
      return { mode: 'interval', unit: 'minutes', every: 1 }
    }
    const minStep = extractStep(minF, 1, 59)
    if (minStep !== null) {
      return { mode: 'interval', unit: 'minutes', every: minStep }
    }
  }

  // Interval (hours): 0 * * * * or 0 */N * * *
  if (domF === '*' && dowF === '*' && parsed.minutes.length === 1 && parsed.minutes[0] === 0 && /^\d+$/.test(minF)) {
    if (hourF === '*' || hourF === '*/1') {
      return { mode: 'interval', unit: 'hours', every: 1 }
    }
    const hourStep = extractStep(hourF, 1, 23)
    if (hourStep !== null) {
      return { mode: 'interval', unit: 'hours', every: hourStep }
    }
  }

  // Daily / Weekly / Monthly require a single exact hour and minute.
  if (parsed.hours.length === 1 && parsed.minutes.length === 1) {
    const hour = parsed.hours[0]
    const minute = parsed.minutes[0]
    if (domF === '*' && dowF === '*') {
      return { mode: 'daily', hour, minute }
    }
    if (domF === '*' && dowF !== '*' && parsed.weekdays.length > 0) {
      return { mode: 'weekly', weekdays: [...parsed.weekdays], hour, minute }
    }
    if (dowF === '*' && domF !== '*' && parsed.days.length === 1) {
      return { mode: 'monthly', day: parsed.days[0], hour, minute }
    }
  }

  return { mode: 'advanced', raw: expr }
}
