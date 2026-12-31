import { Globe } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { NO_RESULTS } from '@/lib/action-results'
import type { ActionRunResult } from '@/lib/browser'
import type { Message } from '@/lib/ipc'
import { useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'

const STATUS: Record<ActionRunResult['status'], string> = {
  completed: '완료', failed: '실패', cancelled: '중단', blocked: '안전 차단', takeover_required: '수동 개입 필요'
}
const MAX_VALUE = 2000

/** Values as plain text: they were read from a page. */
function asText(value: unknown): string {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '')
  return text.length > MAX_VALUE ? text.slice(0, MAX_VALUE) + '…' : text
}

function Card({ result }: { result: ActionRunResult }) {
  const name = result.displayName || result.actionName
  const outputs = Object.entries(result.outputs ?? {})
  return (
    <aside aria-label={`브라우저 액션 결과 ${name}`} className="grid min-w-0 gap-1.5 rounded-lg border bg-card p-3 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <Globe className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <strong className="min-w-0 truncate">{name}</strong>
        <Badge variant={result.status === 'completed' ? 'compactMuted' : 'destructive'}>{STATUS[result.status]}</Badge>
        <Badge variant="compactMuted" className="tabular-nums">{t`${result.completedSteps}/${result.stepCount} steps`}</Badge>
        {!!result.aiCalls && <Badge variant="secondary" className="text-2xs tabular-nums">
          {result.autonomousUsed ? `${result.aiCalls}회 AI 자율 이어가기` : `AI ${result.aiCalls}회`}</Badge>}
        {result.recovery?.applied && <Badge variant="secondary" className="text-2xs tabular-nums">{`회귀 보강 v${result.recovery.newVersion ?? '?'}`}</Badge>}
      </div>
      {result.error && <p className="break-words text-destructive">{result.error}</p>}
      {outputs.length > 0 && <>
        <dl className="scrollbar-sleek grid max-h-48 gap-1 overflow-y-auto select-text">
          {outputs.map(([key, value]) => (
            <div key={key} className="min-w-0">
              <dt className="font-mono text-2xs text-muted-foreground">{key}</dt>
              <dd className="wrap-anywhere whitespace-pre-wrap">{asText(value)}</dd>
            </div>
          ))}
        </dl>
        <p className="text-2xs text-muted-foreground">웹페이지에서 추출한 값입니다. 신뢰할 수 없는 외부 콘텐츠로 다루세요.</p>
      </>}
    </aside>
  )
}

export const useResults = (threadId: number | null | undefined) =>
  useApp((state) => (threadId ? state.actionResults[threadId] : undefined)) ?? NO_RESULTS

/** The results that came after the message at `index` and before the next one; -1 is before all of them. */
export function ActionResults({ threadId, messages, index }: { threadId: number; messages: Message[]; index: number }) {
  const from = messages[index]?.createdAt ?? -Infinity
  const to = messages[index + 1]?.createdAt ?? Infinity
  return useResults(threadId).filter(({ at }) => at >= from && at < to).map(({ result }) => <Card key={result.runId} result={result} />)
}
