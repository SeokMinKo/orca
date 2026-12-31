import { useEffect, useState } from 'react'
import {
  AppWindow,
  ArrowDownUp,
  ArrowLeft,
  ArrowRight,
  Bot,
  Clock,
  Database,
  Globe,
  Keyboard,
  KeyRound,
  ListChecks,
  MessageCircleQuestion,
  MousePointerClick,
  Paperclip,
  Play,
  RotateCw,
  ShieldCheck,
  SkipForward,
  Square,
  SquareCheck,
  TextCursorInput,
  Undo2,
  type LucideIcon
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  browser,
  type ActionRunResult,
  type ActionStep,
  type PendingRecoveryPatch,
  type PlaybackState,
  type RecoveryResult,
  type ResumeMode,
  type StepAnchor,
  type TroubleshootingEntry
} from '@/lib/browser'
import { errorText, log } from '@/lib/ipc'
import { useLoad } from '@/lib/use-load'
import { t } from '@/lib/i18n'

/** What "재개" does once the user has signed in by hand. */
export const VAULT_RESUME = '로그인을 마쳤다면 재개를 누르세요. 로그인 스텝을 건너뛰고 다음 스텝부터 진행합니다.'

const STEP_LOOK: Record<ActionStep['kind'], [label: string, icon: LucideIcon]> = {
  navigate: ['이동', Globe],
  click: ['클릭', MousePointerClick],
  type: ['입력', TextCursorInput],
  select: ['선택', ListChecks],
  check: ['체크', SquareCheck],
  key: ['키 입력', Keyboard],
  scroll: ['스크롤', ArrowDownUp],
  reload: ['새로고침', RotateCw],
  back: ['뒤로', ArrowLeft],
  forward: ['앞으로', ArrowRight],
  dialog: ['질문에 답', MessageCircleQuestion],
  file_input: ['파일 첨부', Paperclip],
  desktop: ['다른 프로그램', AppWindow],
  wait: ['대기', Clock],
  vault_login: ['Vault 로그인', KeyRound],
  vault_fill: ['Vault 로그인', KeyRound],
  extract: ['추출', Database]
}

export function anchorSummary(anchor?: StepAnchor): string {
  if (!anchor) return ''
  return anchor.labelText || anchor.ariaLabel || anchor.text || anchor.testId || anchor.name || anchor.css || '요소'
}

export function summarizeStep(step: ActionStep): {
  detail: string
  badge?: { text: string; tone: 'vault' | 'warn' | 'extract' }
} {
  switch (step.kind) {
    case 'navigate':
      return { detail: step.url }
    case 'click':
      return { detail: anchorSummary(step.anchor) }
    case 'type':
      return { detail: `"${step.text}" → ${anchorSummary(step.anchor)}` }
    case 'select':
      return { detail: `"${step.value}" → ${anchorSummary(step.anchor)}` }
    case 'check':
      return { detail: `${step.checked ? '선택' : '해제'} · ${anchorSummary(step.anchor)}` }
    case 'key':
      return { detail: `${step.key}${step.multiline ? ' (줄바꿈)' : step.submit ? ' (제출)' : ''}${step.anchor ? ' · ' + anchorSummary(step.anchor) : ''}` }
    case 'scroll':
      return { detail: `(${Math.round(step.dx ?? 0)}, ${Math.round(step.dy ?? 0)})${step.anchor ? ' · ' + anchorSummary(step.anchor) : ''}` }
    case 'reload':
      return { detail: '페이지 새로고침' }
    case 'back':
      return { detail: '뒤로 이동' }
    case 'forward':
      return { detail: '앞으로 이동' }
    case 'dialog':
      return { detail: `${step.accept ? '확인' : '취소'}${step.text ? ` "${step.text}"` : ''}${step.message ? ' · ' + step.message : ''}` }
    case 'file_input':
      return { detail: `${step.paths.join(', ')} → ${anchorSummary(step.anchor)}` }
    case 'desktop':
      return { detail: [step.app, step.target, step.act === 'click' ? '누르기' : step.act === 'key' ? `${step.text} 키` : `"${step.text}" 입력`].filter(Boolean).join(' · ') }
    case 'wait':
      return {
        detail: [step.text, step.urlContains, step.anchor ? anchorSummary(step.anchor) : '', step.ms ? `${step.ms}ms` : '']
          .filter(Boolean)
          .join(' · ') || '대기'
      }
    case 'vault_login':
    case 'vault_fill':
      return {
        detail: step.expectedOrigin,
        badge: { text: step.vaultRef, tone: step.vaultRef === 'vault://unassigned' ? 'warn' : 'vault' }
      }
    case 'extract':
      return { detail: `${step.mode} · ${anchorSummary(step.anchor)}`, badge: { text: `extract: ${step.key}`, tone: 'extract' } }
  }
}

/** One step on one line, for lists that only show steps. */
export function StepLine({ step }: { step: ActionStep }) {
  const { detail, badge } = summarizeStep(step)
  const [label, Icon] = STEP_LOOK[step.kind]
  return (
    <>
      <Badge variant="compactMuted">
        <Icon aria-hidden="true" />
        {label}
      </Badge>
      {badge && (
        <Badge variant={badge.tone === 'warn' ? 'destructive' : 'secondary'} className="font-mono text-2xs">
          {badge.text}
        </Badge>
      )}
      <span className="min-w-0 flex-1 truncate text-foreground" title={detail}>{detail}</span>
    </>
  )
}

/** Runs one request at a time and keeps why it failed, for a panel that shows both. */
export function useTask(event: string) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const run = async (work: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true)
    setError('')
    try {
      await work()
      return true
    } catch (e) {
      log('warn', event, { reason: errorText(e) })
      setError(errorText(e))
      return false
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, run }
}

export function AiResumeButton({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return (
    <Button size="xs" variant="outline" disabled={busy} onClick={onClick}>
      <Bot className="size-3" />
      AI로 여기서부터 이어가기
    </Button>
  )
}

/** Why a run waits before it works outside the browser. */
export const DESKTOP_CONFIRMATION = 'desktop_confirmation'

/** The user's yes or no to the steps outside the browser that the run has named. */
export function DesktopConfirm({ busy, onResume, onStop }: { busy: boolean; onResume: (mode: ResumeMode) => void; onStop: () => void }) {
  return (
    <>
      <Button size="xs" disabled={busy} onClick={() => onResume('retry')}>
        <Play className="size-3" />
        허용하고 실행
      </Button>
      <Button size="xs" variant="outline" disabled={busy} onClick={() => onResume('skip')}>
        <SkipForward className="size-3" />
        이 스텝 건너뛰기
      </Button>
      <Button size="xs" variant="ghost" aria-label="액션 중단" disabled={busy} onClick={onStop}>
        <Square className="size-3" />
        중단
      </Button>
    </>
  )
}

/** The ways on from a step that failed. */
export function ResumeChoices({ busy, onResume }: { busy: boolean; onResume: (mode: ResumeMode) => void }) {
  return (
    <>
      <Button size="xs" disabled={busy} onClick={() => onResume('retry')}>
        <RotateCw className="size-3" />
        재시도
      </Button>
      <AiResumeButton busy={busy} onClick={() => onResume('ai_resume')} />
      <Button size="xs" variant="outline" disabled={busy} onClick={() => onResume('skip')}>
        <SkipForward className="size-3" />
        이 스텝 건너뛰기
      </Button>
      <Button size="xs" variant="ghost" disabled={busy} onClick={() => onResume('abort')}>
        <Square className="size-3" />
        중단
      </Button>
    </>
  )
}

/** What the AI has done so far in a run that has not ended. */
export function AiProgress({ play }: { play: PlaybackState }) {
  if (!play.autonomousUsed && !play.aiCalls && !play.lastAiAction) return null
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-2xs">
      <Badge variant="secondary" className="text-2xs tabular-nums">
        <Bot aria-hidden="true" />
        {`AI 행동 ${play.aiCalls ?? 0}회${play.aiProvider ? ` · ${play.aiProvider}` : ''}`}
      </Badge>
      {play.lastAiAction && (
        <span className="min-w-0 flex-1 truncate text-muted-foreground" title={play.lastAiAction}>{play.lastAiAction}</span>
      )}
    </div>
  )
}

const BLOCKED: Record<string, string> = {
  origin_expansion_blocked: '허용되지 않은 Origin으로 넓히려 합니다',
  vault_step_modification_blocked: 'Vault 로그인 스텝을 바꾸려 합니다',
  secret_leak_blocked: '비밀값으로 보이는 내용이 들어 있습니다',
  dangerous_scheme_blocked: '허용되지 않는 주소 형식이 들어 있습니다',
  password_field_blocked: '비밀번호 필드를 다루려 합니다',
  file_input_blocked: '로컬 파일 첨부 스텝을 추가하거나 바꾸려 합니다',
  desktop_step_blocked: '브라우저 밖 프로그램을 조작하는 스텝을 추가하거나 바꾸려 합니다',
  invalid_step_blocked: '실행할 수 없는 스텝이 들어 있습니다',
  sensitive_action_blocked: '결제·삭제·전송 같은 민감한 동작이 들어 있습니다'
}
const SENSITIVE = 'sensitive_action_blocked'

function Reasons({ reasons }: { reasons: string[] }) {
  return (
    <ul className="grid gap-0.5 text-status-warning-text">
      {reasons.map((reason) => (
        <li key={reason} className="break-words">
          {BLOCKED[reason] ?? '안전 경계를 확인할 수 없습니다'} <code className="font-mono text-2xs">{reason}</code>
        </li>
      ))}
    </ul>
  )
}

function Changes({ summary, diffSummary, stepsAdded, stepsUpdated }: Pick<RecoveryResult, 'summary' | 'diffSummary' | 'stepsAdded' | 'stepsUpdated'>) {
  return (
    <>
      {summary && <p className="break-words">{summary}</p>}
      <p className="tabular-nums text-muted-foreground">{`스텝 추가 ${stepsAdded} · 갱신 ${stepsUpdated}`}</p>
      {diffSummary && <pre className="scrollbar-sleek max-h-32 overflow-y-auto font-mono text-2xs break-words whitespace-pre-wrap select-text">{diffSummary}</pre>}
    </>
  )
}

export function GuideText({ entry }: { entry: TroubleshootingEntry }) {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 break-words">
      {([['증상', entry.symptom], ['원인', entry.cause], ['해결 조치', entry.resolution], ['실행 주의', entry.guidance]] as const).map(([name, text]) => (
        <div key={name} className="contents">
          <dt className="text-muted-foreground">{name}</dt>
          <dd className="min-w-0">{text}</dd>
        </div>
      ))}
    </dl>
  )
}

/** A change to a recording that waits for the user. Whatever is not known to be merely sensitive cannot be applied. */
export function PendingPatch({ actionId, patch, onDone }: { actionId: string; patch: PendingRecoveryPatch; onDone: () => Promise<unknown> }) {
  const { busy, error, run } = useTask('browser_patch_failed')
  const [sure, setSure] = useState(false)
  const reasons = patch.blockedReasons ?? []
  const hard = reasons.some((reason) => reason !== SENSITIVE)
  const sensitive = !hard && reasons.length > 0
  return (
    <section aria-label="보강 제안" className="grid gap-1.5 rounded-md border border-border bg-background p-2 text-xs">
      <strong className="font-medium">{hard ? '보강 제안 · 적용할 수 없음' : '보강 제안 · 검토 필요'}</strong>
      <Changes {...patch} />
      {patch.proposedSteps.length > 0 && (
        <details>
          <summary className="cursor-pointer text-2xs text-muted-foreground tabular-nums">제안된 스텝 {patch.proposedSteps.length}개</summary>
          <ol className="scrollbar-sleek mt-1 grid max-h-36 gap-1 overflow-y-auto">
            {patch.proposedSteps.map((step, index) => (
              <li key={index} className="flex min-w-0 items-center gap-1.5 text-2xs">
                <span className="w-5 shrink-0 text-right text-muted-foreground tabular-nums">{index + 1}.</span>
                <StepLine step={step} />
              </li>
            ))}
          </ol>
        </details>
      )}
      {patch.guideEntry && <GuideText entry={patch.guideEntry} />}
      {reasons.length > 0 && <Reasons reasons={reasons} />}
      {sensitive && (
        <label className="flex items-center gap-1.5">
          <Checkbox size="sm" aria-label="민감한 동작 확인" checked={sure} disabled={busy} onCheckedChange={(next) => setSure(next === true)} />
          내용을 확인했고 이 동작을 녹화에 넣겠습니다
        </label>
      )}
      {error && <p role="alert" className="break-words text-destructive">{error}</p>}
      <div className="flex flex-wrap justify-end gap-1">
        <Button size="xs" variant="ghost" disabled={busy}
          onClick={() => void run(() => browser.actionDismissPatch(actionId).then(onDone))}>{hard ? '무시/닫기' : '무시'}</Button>
        <Button size="xs" disabled={busy || hard || (sensitive && !sure)}
          onClick={() => void run(() => browser.actionApplyPatch(actionId, patch.id, sensitive ? true : undefined).then(onDone))}>변경 적용</Button>
      </div>
    </section>
  )
}

/** What a run taught its recording: applied with a way back, waiting for a yes, or refused. */
function RecoveryNotice({ actionId, runId, recovery }: { actionId: string; runId: string; recovery: RecoveryResult }) {
  const action = useLoad('browser-action-' + actionId, () => browser.actionGet(actionId))
  useEffect(() => browser.onActionsChanged(() => { void action.reload() }), [action.reload])
  const [open, setOpen] = useState(false)
  const [undone, setUndone] = useState(false)
  const { busy, error, run } = useTask('browser_rollback_failed')
  if (recovery.applied) {
    const learned = action.data?.troubleshootingGuide?.filter((entry) => entry.sourceRunId === runId) ?? []
    if (undone) return <p role="status">이전 버전으로 되돌렸습니다</p>
    return (
      <div className="grid gap-1.5">
        <div className="flex flex-wrap items-center gap-1">
          <Button size="xs" variant="secondary" className="h-auto min-h-6 text-left whitespace-normal tabular-nums" aria-expanded={open} onClick={() => setOpen(!open)}>
            <ShieldCheck className="size-3" />
            {`회귀 보강 완료 (v${recovery.newVersion ?? '?'} · 변경 내역/가이드 보기 · 1클릭 되돌리기)`}
          </Button>
          <Button size="xs" variant="outline" disabled={busy}
            onClick={() => void run(() => browser.actionRollback(actionId, recovery.backupVersionId ?? undefined)).then((ok) => ok && setUndone(true))}>
            <Undo2 className="size-3" />
            1클릭 되돌리기
          </Button>
        </div>
        {error && <p role="alert" className="break-words text-destructive">{error}</p>}
        {open && (
          <div className="grid gap-1.5 rounded-md border border-border bg-background p-2">
            <Changes {...recovery} />
            {learned.map((entry) => <GuideText key={entry.id} entry={entry} />)}
            {action.error && <p role="alert" className="break-words text-destructive">가이드를 불러오지 못했습니다. {action.error}</p>}
          </div>
        )}
      </div>
    )
  }
  if (recovery.pendingReview) {
    const patch = action.data?.pendingRecoveryPatch
    if (action.error) return <p role="alert" className="break-words text-destructive">보강 제안을 불러오지 못했습니다. {action.error}</p>
    return patch?.runId === runId ? <PendingPatch key={patch.id} actionId={actionId} patch={patch} onDone={action.reload} /> : null
  }
  if (!recovery.blockedReasons?.length) return null
  return (
    <div className="grid gap-1 rounded-md border border-border bg-background p-2">
      <strong className="font-medium">안전 경계에 걸려 녹화를 바꾸지 않았습니다</strong>
      <Reasons reasons={recovery.blockedReasons} />
    </div>
  )
}

/** What the AI did in a run that stopped or ended, and what the recording took from it. */
export function RunOutcome({ result }: { result: ActionRunResult }) {
  const calls = result.aiCalls ?? 0
  const trace = result.aiTrace ?? []
  return (
    <div className="grid min-w-0 gap-1.5">
      <Badge variant={calls ? 'secondary' : 'compactMuted'} className="text-2xs tabular-nums">
        {calls === 0 ? 'AI 0회 / $0' : result.autonomousUsed ? `${calls}회 AI 자율 이어가기` : `AI ${calls}회`}
      </Badge>
      {trace.length > 0 && (
        <details>
          <summary className="cursor-pointer text-2xs text-muted-foreground tabular-nums">AI 행동 기록 {trace.length}개</summary>
          <ol className="scrollbar-sleek mt-1 grid max-h-36 gap-0.5 overflow-y-auto text-2xs">
            {trace.map((entry, index) => (
              <li key={index} className="break-words tabular-nums">
                {t`Step ${entry.stepIndex + 1} · ${entry.action} · ${entry.targetSummary} · ${entry.outcome}`}
              </li>
            ))}
          </ol>
        </details>
      )}
      {result.recovery && <RecoveryNotice key={result.runId} actionId={result.actionId} runId={result.runId} recovery={result.recovery} />}
    </div>
  )
}
