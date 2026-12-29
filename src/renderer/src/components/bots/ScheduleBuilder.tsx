import { useEffect, useMemo, useState } from 'react'
import { AlertCircle, Calendar, Clock, Code2, SlidersHorizontal } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/class-names'
import {
  WEEKDAY_ORDER,
  cronToVisual,
  formatNextRun,
  validateCron,
  visualToCron,
  type IntervalUnit,
  type VisualScheduleState
} from '@/lib/cron'
import { Field } from '../shell/common'

const SELECT_CLS = 'min-w-0 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm'
const WEEKDAY_LABELS: Record<number, string> = {
  1: '월',
  2: '화',
  3: '수',
  4: '목',
  5: '금',
  6: '토',
  0: '일'
}
const WEEKDAY_FULL: Record<number, string> = {
  1: '월요일',
  2: '화요일',
  3: '수요일',
  4: '목요일',
  5: '금요일',
  6: '토요일',
  0: '일요일'
}
const INTERVAL_PRESETS: readonly { readonly label: string; readonly unit: IntervalUnit; readonly every: number }[] = [
  { label: '5분', unit: 'minutes', every: 5 },
  { label: '15분', unit: 'minutes', every: 15 },
  { label: '30분', unit: 'minutes', every: 30 },
  { label: '1시간', unit: 'hours', every: 1 },
  { label: '3시간', unit: 'hours', every: 3 },
  { label: '6시간', unit: 'hours', every: 6 }
]
const HOURS = Array.from({ length: 24 }, (_, i) => i)
const MINUTES = Array.from({ length: 60 }, (_, i) => i)
const DAYS_OF_MONTH = Array.from({ length: 31 }, (_, i) => i + 1)

function formatHourOption(hour: number): string {
  const period = hour < 12 ? '오전' : '오후'
  const hour12 = hour % 12 === 0 ? 12 : hour % 12
  return `${period} ${hour12}시 (${String(hour).padStart(2, '0')})`
}

function sameWeekdays(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((day) => b.includes(day))
}

function TimeFields({
  hour,
  minute,
  onChange
}: {
  hour: number
  minute: number
  onChange: (hour: number, minute: number) => void
}) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <Field label="실행 시">
        <select
          className={SELECT_CLS}
          aria-label="실행 시"
          value={String(hour)}
          onChange={(e) => onChange(Number(e.target.value), minute)}
        >
          {HOURS.map((h) => (
            <option key={h} value={String(h)}>
              {formatHourOption(h)}
            </option>
          ))}
        </select>
      </Field>
      <Field label="실행 분">
        <select
          className={SELECT_CLS}
          aria-label="실행 분"
          value={String(minute)}
          onChange={(e) => onChange(hour, Number(e.target.value))}
        >
          {MINUTES.map((m) => (
            <option key={m} value={String(m)}>
              {String(m).padStart(2, '0')}분
            </option>
          ))}
        </select>
      </Field>
    </div>
  )
}

export function ScheduleBuilder({
  value,
  onChange,
  onValidityChange,
  now
}: {
  value: string
  onChange: (nextCron: string) => void
  onValidityChange?: (valid: boolean) => void
  /** Optional reference time for deterministic testing. */
  now?: Date
}) {
  const decoded = useMemo(() => cronToVisual(value), [value])
  const validation = useMemo(() => validateCron(value, now), [value, now])
  const [editorMode, setEditorMode] = useState<'visual' | 'advanced'>(() =>
    decoded.mode === 'advanced' ? 'advanced' : 'visual'
  )
  const [remembered, setRemembered] = useState(() => ({
    unit: (decoded.mode === 'interval' ? decoded.unit : 'minutes') as IntervalUnit,
    every: decoded.mode === 'interval' ? decoded.every : 15,
    hour: decoded.mode === 'daily' || decoded.mode === 'weekly' || decoded.mode === 'monthly' ? decoded.hour : 9,
    minute: decoded.mode === 'daily' || decoded.mode === 'weekly' || decoded.mode === 'monthly' ? decoded.minute : 0,
    weekdays: decoded.mode === 'weekly' ? [...decoded.weekdays] : [1, 2, 3, 4, 5],
    day: decoded.mode === 'monthly' ? decoded.day : 1
  }))

  useEffect(() => {
    onValidityChange?.(validation.ok)
  }, [onValidityChange, validation.ok])

  function applyVisual(next: Exclude<VisualScheduleState, { readonly mode: 'advanced' }>): void {
    setRemembered((prev) => {
      if (next.mode === 'interval') return { ...prev, unit: next.unit, every: next.every }
      if (next.mode === 'daily') return { ...prev, hour: next.hour, minute: next.minute }
      if (next.mode === 'weekly') {
        return { ...prev, weekdays: [...next.weekdays], hour: next.hour, minute: next.minute }
      }
      return { ...prev, day: next.day, hour: next.hour, minute: next.minute }
    })
    onChange(visualToCron(next))
  }

  function selectFrequency(mode: 'interval' | 'daily' | 'weekly' | 'monthly'): void {
    const hour =
      decoded.mode === 'daily' || decoded.mode === 'weekly' || decoded.mode === 'monthly'
        ? decoded.hour
        : remembered.hour
    const minute =
      decoded.mode === 'daily' || decoded.mode === 'weekly' || decoded.mode === 'monthly'
        ? decoded.minute
        : remembered.minute
    if (mode === 'interval') {
      const unit = decoded.mode === 'interval' ? decoded.unit : remembered.unit
      const every = decoded.mode === 'interval' ? decoded.every : remembered.every
      applyVisual({ mode: 'interval', unit, every })
    } else if (mode === 'daily') {
      applyVisual({ mode: 'daily', hour, minute })
    } else if (mode === 'weekly') {
      const weekdays = decoded.mode === 'weekly' ? decoded.weekdays : remembered.weekdays
      applyVisual({ mode: 'weekly', weekdays, hour, minute })
    } else {
      const day = decoded.mode === 'monthly' ? decoded.day : remembered.day
      applyVisual({ mode: 'monthly', day, hour, minute })
    }
  }

  const activeTabClass = 'border-foreground/40 bg-secondary font-medium text-foreground'

  return (
    <div className="grid gap-3 rounded-lg border border-border bg-background/60 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Clock className="size-3.5 text-muted-foreground" />
          <span>반복 스케줄 설정</span>
        </div>
        <div className="flex items-center gap-1" role="group" aria-label="스케줄 입력 방식">
          <Button
            type="button"
            size="xs"
            variant={editorMode === 'visual' ? 'secondary' : 'ghost'}
            aria-pressed={editorMode === 'visual'}
            className={cn(editorMode === 'visual' && activeTabClass)}
            onClick={() => setEditorMode('visual')}
          >
            <SlidersHorizontal />
            쉬운 설정
          </Button>
          <Button
            type="button"
            size="xs"
            variant={editorMode === 'advanced' ? 'secondary' : 'ghost'}
            aria-pressed={editorMode === 'advanced'}
            className={cn(editorMode === 'advanced' && activeTabClass)}
            onClick={() => setEditorMode('advanced')}
          >
            <Code2 />
            고급 (직접 Cron)
          </Button>
        </div>
      </div>

      {editorMode === 'visual' ? (
        <div className="grid gap-3">
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="반복 주기">
            {(
              [
                ['interval', '간격 반복'],
                ['daily', '매일'],
                ['weekly', '매주'],
                ['monthly', '매월']
              ] as const
            ).map(([mode, label]) => {
              const active = decoded.mode === mode
              return (
                <Button
                  key={mode}
                  type="button"
                  size="xs"
                  variant={active ? 'secondary' : 'outline'}
                  aria-pressed={active}
                  className={cn(active && activeTabClass)}
                  onClick={() => selectFrequency(mode)}
                >
                  {label}
                </Button>
              )
            })}
          </div>

          {decoded.mode === 'advanced' ? (
            <p className="rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground">
              현재 고급 Cron 식(<code className="font-mono text-foreground">{value.trim() || '비어 있음'}</code>)이
              그대로 유지되고 있습니다. 쉬운 설정으로 바꾸려면 위에서 반복 주기를 선택하세요.
            </p>
          ) : null}

          {decoded.mode === 'interval' ? (
            <div className="grid gap-3">
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="간격 프리셋">
                {INTERVAL_PRESETS.map((preset) => {
                  const active = decoded.unit === preset.unit && decoded.every === preset.every
                  return (
                    <Button
                      key={preset.label}
                      type="button"
                      size="xs"
                      variant={active ? 'secondary' : 'outline'}
                      aria-pressed={active}
                      className={cn(active && activeTabClass)}
                      onClick={() => applyVisual({ mode: 'interval', unit: preset.unit, every: preset.every })}
                    >
                      {preset.label}
                    </Button>
                  )
                })}
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Field label="반복 간격">
                  <Input
                    type="number"
                    aria-label="반복 간격"
                    min={1}
                    max={decoded.unit === 'minutes' ? 59 : 23}
                    value={String(decoded.every)}
                    onChange={(e) => {
                      const num = Number(e.target.value)
                      if (!Number.isFinite(num)) return
                      const max = decoded.unit === 'minutes' ? 59 : 23
                      const clamped = Math.max(1, Math.min(max, Math.trunc(num)))
                      applyVisual({ mode: 'interval', unit: decoded.unit, every: clamped })
                    }}
                  />
                </Field>
                <Field label="간격 단위">
                  <select
                    className={SELECT_CLS}
                    aria-label="간격 단위"
                    value={decoded.unit}
                    onChange={(e) => {
                      const unit = e.target.value === 'hours' ? 'hours' : 'minutes'
                      const max = unit === 'minutes' ? 59 : 23
                      const every = Math.max(1, Math.min(max, decoded.every))
                      applyVisual({ mode: 'interval', unit, every })
                    }}
                  >
                    <option value="minutes">분마다 (1~59)</option>
                    <option value="hours">시간마다 (1~23)</option>
                  </select>
                </Field>
              </div>
            </div>
          ) : null}

          {decoded.mode === 'daily' ? (
            <TimeFields
              hour={decoded.hour}
              minute={decoded.minute}
              onChange={(hour, minute) => applyVisual({ mode: 'daily', hour, minute })}
            />
          ) : null}

          {decoded.mode === 'weekly' ? (
            <div className="grid gap-3">
              <div className="grid gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">실행 요일</span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="xs"
                      variant={sameWeekdays(decoded.weekdays, [1, 2, 3, 4, 5]) ? 'secondary' : 'outline'}
                      aria-pressed={sameWeekdays(decoded.weekdays, [1, 2, 3, 4, 5])}
                      className={cn(sameWeekdays(decoded.weekdays, [1, 2, 3, 4, 5]) && activeTabClass)}
                      onClick={() =>
                        applyVisual({
                          mode: 'weekly',
                          weekdays: [1, 2, 3, 4, 5],
                          hour: decoded.hour,
                          minute: decoded.minute
                        })
                      }
                    >
                      평일(월~금)
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant={sameWeekdays(decoded.weekdays, [0, 6]) ? 'secondary' : 'outline'}
                      aria-pressed={sameWeekdays(decoded.weekdays, [0, 6])}
                      className={cn(sameWeekdays(decoded.weekdays, [0, 6]) && activeTabClass)}
                      onClick={() =>
                        applyVisual({
                          mode: 'weekly',
                          weekdays: [0, 6],
                          hour: decoded.hour,
                          minute: decoded.minute
                        })
                      }
                    >
                      주말
                    </Button>
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5" role="group" aria-label="요일 선택">
                  {WEEKDAY_ORDER.map((day) => {
                    const selected = decoded.weekdays.includes(day)
                    return (
                      <Button
                        key={day}
                        type="button"
                        size="xs"
                        variant={selected ? 'secondary' : 'outline'}
                        aria-pressed={selected}
                        title={WEEKDAY_FULL[day]}
                        className={cn('min-w-8', selected && activeTabClass)}
                        onClick={() => {
                          const next = selected
                            ? decoded.weekdays.filter((d) => d !== day)
                            : [...decoded.weekdays, day]
                          if (next.length === 0) return
                          applyVisual({
                            mode: 'weekly',
                            weekdays: next,
                            hour: decoded.hour,
                            minute: decoded.minute
                          })
                        }}
                      >
                        {WEEKDAY_LABELS[day]}
                      </Button>
                    )
                  })}
                </div>
              </div>
              <TimeFields
                hour={decoded.hour}
                minute={decoded.minute}
                onChange={(hour, minute) =>
                  applyVisual({ mode: 'weekly', weekdays: decoded.weekdays, hour, minute })
                }
              />
            </div>
          ) : null}

          {decoded.mode === 'monthly' ? (
            <div className="grid gap-3">
              <Field label="실행 일">
                <select
                  className={SELECT_CLS}
                  aria-label="실행 일"
                  value={String(decoded.day)}
                  onChange={(e) =>
                    applyVisual({
                      mode: 'monthly',
                      day: Number(e.target.value),
                      hour: decoded.hour,
                      minute: decoded.minute
                    })
                  }
                >
                  {DAYS_OF_MONTH.map((day) => (
                    <option key={day} value={String(day)}>
                      매월 {day}일
                    </option>
                  ))}
                </select>
              </Field>
              {decoded.day >= 29 ? (
                <p className="text-xs text-muted-foreground">
                  29~31일은 해당 날짜가 없는 짧은 달에는 건너뜁니다.
                </p>
              ) : null}
              <TimeFields
                hour={decoded.hour}
                minute={decoded.minute}
                onChange={(hour, minute) =>
                  applyVisual({ mode: 'monthly', day: decoded.day, hour, minute })
                }
              />
            </div>
          ) : null}
        </div>
      ) : (
        <div className="grid gap-2">
          <Field
            label="Cron expression"
            hint="분(0-59) 시(0-23) 일(1-31) 월(1-12) 요일(0-7, 0·7=일요일) · 예: 0 9 * * 1-5"
          >
            <Input
              aria-label="Cron expression"
              className="font-mono"
              placeholder="0 9 * * 1-5"
              value={value}
              onChange={(e) => onChange(e.target.value)}
            />
          </Field>
          <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
            {decoded.mode === 'advanced' && validation.ok ? (
              <Badge variant="compactMuted">고급 Cron 식 · 원본 유지</Badge>
            ) : validation.ok ? (
              <Badge variant="compactMuted">쉬운 설정과 동기화됨</Badge>
            ) : null}
          </div>
        </div>
      )}

      {validation.ok ? (
        <div className="grid gap-2 rounded-md border border-border bg-card p-3" aria-label="스케줄 미리보기">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-medium text-foreground">{validation.summary}</p>
            <Badge variant="compactMuted" className="font-mono" title={value.trim()}>
              {value.trim()}
            </Badge>
          </div>
          {validation.warnings.length > 0 ? (
            <div className="grid gap-0.5 text-xs text-muted-foreground">
              {validation.warnings.map((warning) => (
                <p key={warning}>{warning}</p>
              ))}
            </div>
          ) : null}
          <div className="grid gap-1 border-t border-border/60 pt-2">
            <div className="flex items-center gap-1 text-2xs font-medium text-muted-foreground">
              <Calendar className="size-3" />
              <span>다음 3회 실행 예정 (로컬 시간)</span>
            </div>
            <ol className="grid gap-0.5 text-xs text-muted-foreground tabular-nums">
              {validation.nextRuns.map((run, idx) => (
                <li key={run.getTime()} className="flex items-center gap-1.5">
                  <span className="text-2xs text-muted-foreground/70">{idx + 1}.</span>
                  <span className="text-foreground">{formatNextRun(run)}</span>
                </li>
              ))}
            </ol>
          </div>
        </div>
      ) : (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-2.5 text-xs text-destructive"
        >
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
          <p className="min-w-0 break-words">{validation.error}</p>
        </div>
      )}
    </div>
  )
}
