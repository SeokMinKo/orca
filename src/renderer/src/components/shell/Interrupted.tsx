import { RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { baseName } from '@/lib/format'
import { dismissWork, openWork, resumeWork } from '@/lib/interrupted'
import type { Interruption } from '@/lib/ipc'
import { useApp } from '@/store/app-store'

const reason = ({ reason }: Interruption): string =>
  reason === 'shutdown' ? '앱 또는 데몬이 종료되어 중단됨' : '앱 또는 데몬이 비정상 종료되어 중단됨'

const progress = ({ partial, steps }: Interruption): string =>
  partial || steps > 0 ? `부분 진행 있음${steps > 0 ? ` (${steps}단계)` : ''}` : '부분 진행 없음'

/** What an earlier run of the app or the daemon left unfinished, on top of every page. */
export function InterruptedBanner() {
  const works = useApp((state) => state.interrupted)
  const deciding = useApp((state) => state.deciding)
  if (works.length === 0) {
    return null
  }
  return (
    <section lang="ko" aria-label="중단된 작업" className="shrink-0 border-b border-border bg-muted/40 px-4 py-2 text-xs">
      <p role="status" className="flex items-center gap-1.5 font-medium">
        <RotateCcw className="size-3.5" />
        이전 실행에서 중단된 작업 {works.length}건
      </p>
      <ul className="scrollbar-sleek mt-1 grid max-h-28 gap-1 overflow-y-auto">
        {works.map((work) => (
          <li key={work.id} className="flex items-center gap-2">
            <span className="shrink-0 text-muted-foreground">{baseName(work.scope)}</span>
            <span className="min-w-0 flex-1 truncate" title={work.request}>{work.request}</span>
            <Button size="xs" variant="ghost" onClick={() => openWork(work)}>대화로 이동</Button>
            <Button size="xs" variant="outline" disabled={work.fenced || deciding.includes(work.id)} onClick={() => void resumeWork(work.id)}>재개(Resume)</Button>
            <Button size="xs" variant="ghost" disabled={deciding.includes(work.id)} onClick={() => void dismissWork(work.id)}>무시(Dismiss)</Button>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** The same choice inside the chat, with what is known about the work. */
export function InterruptedBar({ threadId, busy }: { threadId: number | undefined; busy: boolean }) {
  const works = useApp((state) => state.interrupted)
  const deciding = useApp((state) => state.deciding)
  return works.filter((work) => work.threadId === threadId).map((work) => (
    <section key={work.id} lang="ko" aria-label="중단된 작업 재개" className="mx-auto mb-3 w-full max-w-(--chat-content-max-width) px-6">
      <div className="flex flex-wrap items-center gap-2 rounded-xl border bg-card p-3 text-xs">
        <div className="min-w-0 flex-1 basis-64">
          <p className="line-clamp-2 font-medium break-words select-text">{work.request}</p>
          <p className="mt-0.5 text-muted-foreground">{reason(work)} · {progress(work)}</p>
        </div>
        <Button size="sm" variant="ghost" disabled={deciding.includes(work.id)} onClick={() => void dismissWork(work.id)}>닫기/무시(Dismiss)</Button>
        <Button size="sm" disabled={work.fenced || busy || deciding.includes(work.id)} onClick={() => void resumeWork(work.id)}>작업 재개(Resume)</Button>
      </div>
    </section>
  ))
}
