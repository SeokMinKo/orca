import { useEffect, useState } from 'react'
import { clock, dayLabel, fullTime, spent } from '@/lib/format'
import { t } from '@/lib/i18n'

export const Time = ({ at }: { at: number }) => (
  <time title={fullTime(at)} className="shrink-0 tabular-nums">{clock(at)}</time>
)

/** When a reply began and how long it took, or takes so far. */
export function ReplyTime({ at, took, running = false }: { at: number; took: number | null; running?: boolean }) {
  return (
    <>
      <Time at={at} />
      {running ? <Elapsed since={at} /> : took !== null ? <span className="tabular-nums">· {spent(took)}</span> : null}
    </>
  )
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  return <span className="tabular-nums" aria-hidden="true">· {t`${spent(now - since)} so far`}</span>
}

/** Stands above the first message of a day. */
export function DaySeparator({ at, before }: { at: number; before?: number }) {
  if (before !== undefined && new Date(before).toDateString() === new Date(at).toDateString()) return null
  return (
    <div role="separator" className="flex min-w-0 items-center gap-3 text-2xs text-chat-foreground-faint">
      <span className="h-px flex-1 bg-border" aria-hidden="true" />
      <span title={fullTime(at)}>{dayLabel(at)}</span>
      <span className="h-px flex-1 bg-border" aria-hidden="true" />
    </div>
  )
}
