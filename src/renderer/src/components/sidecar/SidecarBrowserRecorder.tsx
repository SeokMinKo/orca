import { useCallback, useEffect, useState } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Circle,
  Crosshair,
  ListVideo,
  Pause,
  Play,
  ShieldAlert,
  SkipForward,
  Square,
  Trash2,
  Undo2,
  X
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { Textarea } from '@/components/ui/textarea'
import {
  browser,
  type ActionRunResult,
  type ActionStep,
  type ExecutionMode,
  type ExtractColumn,
  type ExtractMode,
  type ExtractPickEvent,
  type PlaybackState,
  type RecorderState
} from '@/lib/browser'
import { errorText, log } from '@/lib/ipc'
import { useLoad } from '@/lib/use-load'
import { t } from '@/lib/i18n'
import { ModelEffort, useAgentSettings } from '../chat/ModelEffort'
import { Field, FormDialog, IconButton } from '../shell/common'
import { DESKTOP_CONFIRMATION, DesktopConfirm, AiProgress, AiResumeButton, anchorSummary, ResumeChoices, RunOutcome, StepLine, VAULT_RESUME } from './SidecarBrowserRun'

const IDLE_RECORDER: RecorderState = {
  status: 'idle',
  pickingExtract: false,
  steps: [],
  stepCount: 0,
  allowedOrigins: [],
  lastStepPreview: null,
  warnings: []
}

const IDLE_PLAYBACK: PlaybackState = {
  status: 'idle',
  runId: null,
  actionId: null,
  actionName: null,
  mode: null,
  currentStep: 0,
  stepCount: 0,
  stepDescription: null,
  healedSteps: 0,
  reason: null,
  error: null
}

const SELECT_CLS = 'h-8 min-w-0 rounded-md border border-input bg-background px-2 text-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/60'

const TAKEOVER_REASONS: Record<string, string> = {
  two_factor_detected: '2단계 인증(2FA/OTP)이 감지되었습니다. 브라우저에서 직접 인증을 마친 뒤 재개하세요.',
  captcha_detected: 'CAPTCHA 확인이 필요합니다. 브라우저에서 직접 완료한 뒤 재개하세요.',
  login_form_ambiguous_or_missing: '로그인 폼을 고유하게 찾지 못했습니다. 수동 로그인 후 재개하거나 건너뛰세요.',
  loop_guard_exceeded: '자가복구 재시도 상한에 도달했습니다. 페이지를 확인하고 수동으로 진행한 뒤 재개하세요.',
  origin_mismatch: '허용되지 않은 Origin으로 이동해 안전 차단되었습니다.',
  cross_origin_redirect: '허용되지 않은 외부 Origin으로 리다이렉트되어 안전 차단되었습니다.',
  frame_or_origin_mismatch: '프레임 또는 Origin이 일치하지 않아 안전 차단되었습니다.',
  navigation_blocked: '보안 정책에 의해 페이지 이동이 차단되었습니다.',
  desktop_confirmation: '다음 스텝은 브라우저 밖의 프로그램을 조작합니다. 아래 내용을 확인하고 허용해 주세요.',
  desktop_step_failed: '다른 프로그램을 조작하지 못했습니다.',
  password_field: '비밀번호 입력은 Vault 자동 로그인 스텝으로만 실행할 수 있습니다.'
}

function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

/** A name the core makes a slug from: at most 80 bytes, and neither a path nor a flag. */
const rawName = (text: string): string =>
  [...text.trim().replace(/\.{2,}/g, '.').replace(/^-+/, '')].slice(0, 20).join('').trim() || 'browser-action'

function ExtractStepDialog({
  picked,
  onClose,
  onSaved
}: {
  picked: ExtractPickEvent
  onClose: () => void
  onSaved: (state: RecorderState) => void
}) {
  const [key, setKey] = useState(picked.suggestedKey || 'value')
  const [mode, setMode] = useState<ExtractMode>(picked.mode)
  const [attribute, setAttribute] = useState('href')
  const [regex, setRegex] = useState('')
  const [itemSelector, setItemSelector] = useState('')
  const [columns, setColumns] = useState<ExtractColumn[]>([])
  const [agentPrompt, setAgentPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const submit = async () => {
    setBusy(true)
    setError('')
    try {
      const cleanedCols = columns
        .map((c) => ({
          key: c.key.trim(),
          ...(c.selector?.trim() ? { selector: c.selector.trim() } : {}),
          ...(c.attribute?.trim() ? { attribute: c.attribute.trim() } : {})
        }))
        .filter((c) => c.key)
      const step: ActionStep = {
        kind: 'extract',
        key: key.trim(),
        anchor: picked.anchor,
        mode,
        ...(mode === 'single_attr' && attribute.trim() ? { attribute: attribute.trim() } : {}),
        ...(mode === 'regex' && regex.trim() ? { regex: regex.trim() } : {}),
        ...((mode === 'list' || mode === 'table') && itemSelector.trim() ? { itemSelector: itemSelector.trim() } : {}),
        ...((mode === 'list' || mode === 'table') && cleanedCols.length > 0 ? { columns: cleanedCols } : {}),
        ...(mode === 'agent_json' && agentPrompt.trim() ? { agentPrompt: agentPrompt.trim() } : {})
      }
      const next = await browser.recordAddExtract(step)
      onSaved(next)
      onClose()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <FormDialog
      title="값 추출 스텝 추가"
      description="선택한 DOM 요소에서 실행 완료 후 추출할 출력 키와 방식을 지정합니다."
      submit="추출 스텝 저장"
      busy={busy}
      disabled={!key.trim()}
      error={error}
      onSubmit={() => void submit()}
      onClose={onClose}
    >
      <div className="grid gap-1 rounded-md border border-border bg-muted/40 p-2 text-xs">
        <span className="font-medium text-foreground">선택된 요소 앵커</span>
        <code className="truncate font-mono text-2xs text-muted-foreground" title={picked.anchor.css}>
          {picked.anchor.css || anchorSummary(picked.anchor)}
        </code>
        <div className="flex flex-wrap gap-1 text-2xs text-muted-foreground">
          {picked.anchor.role && <Badge variant="compactMuted">role={picked.anchor.role}</Badge>}
          {picked.anchor.ariaLabel && <Badge variant="compactMuted">aria={picked.anchor.ariaLabel}</Badge>}
          {picked.anchor.testId && <Badge variant="compactMuted">testId={picked.anchor.testId}</Badge>}
          {picked.anchor.text && <Badge variant="compactMuted">text={picked.anchor.text.slice(0, 32)}</Badge>}
        </div>
      </div>

      <Field label="출력 키" hint="outputs JSON의 필드 이름 (문자, 숫자, -, _)">
        <Input
          autoFocus
          aria-label="출력 키"
          value={key}
          maxLength={64}
          spellCheck={false}
          onChange={(e) => setKey(e.target.value)}
        />
      </Field>

      <Field label="추출 방식">
        <select
          aria-label="추출 방식"
          className={SELECT_CLS}
          value={mode}
          onChange={(e) => setMode(e.target.value as ExtractMode)}
        >
          <option value="single_text">단일 텍스트 (single_text)</option>
          <option value="single_attr">단일 속성 (single_attr)</option>
          <option value="list">리스트 (list)</option>
          <option value="table">테이블 구조화 (table)</option>
          <option value="regex">정규식 추출 (regex)</option>
          <option value="agent_json">Agent JSON 구조화 (agent_json)</option>
        </select>
      </Field>

      {mode === 'single_attr' && (
        <Field label="속성 이름" hint="예: href, data-id, title">
          <Input
            aria-label="속성 이름"
            value={attribute}
            spellCheck={false}
            onChange={(e) => setAttribute(e.target.value)}
          />
        </Field>
      )}

      {mode === 'regex' && (
        <Field label="정규식 패턴" hint="첫 번째 캡처 그룹 또는 전체 매칭을 추출합니다.">
          <Input
            aria-label="정규식 패턴"
            className="font-mono text-xs"
            placeholder="Total:\s*\$?([0-9.,]+)"
            value={regex}
            spellCheck={false}
            onChange={(e) => setRegex(e.target.value)}
          />
        </Field>
      )}

      {(mode === 'list' || mode === 'table') && (
        <div className="grid gap-2">
          <Field label="항목 셀렉터 (선택)" hint="리스트 아이템이나 테이블 행 셀렉터 (비워두면 자동 추론)">
            <Input
              aria-label="항목 셀렉터"
              className="font-mono text-xs"
              placeholder="li 또는 tbody tr"
              value={itemSelector}
              spellCheck={false}
              onChange={(e) => setItemSelector(e.target.value)}
            />
          </Field>
          <div className="grid gap-1.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium">컬럼 매핑 (선택)</span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setColumns((prev) => [...prev, { key: '', selector: '', attribute: '' }])}
              >
                컬럼 추가
              </Button>
            </div>
            {columns.map((col, idx) => (
              <div key={idx} className="flex items-center gap-1">
                <Input
                  density="compact"
                  aria-label={`컬럼 ${idx + 1} 키`}
                  placeholder="key"
                  value={col.key}
                  onChange={(e) =>
                    setColumns((prev) => prev.map((c, i) => (i === idx ? { ...c, key: e.target.value } : c)))
                  }
                />
                <Input
                  density="compact"
                  aria-label={`컬럼 ${idx + 1} 셀렉터`}
                  placeholder="selector"
                  className="font-mono"
                  value={col.selector ?? ''}
                  onChange={(e) =>
                    setColumns((prev) => prev.map((c, i) => (i === idx ? { ...c, selector: e.target.value } : c)))
                  }
                />
                <Input
                  density="compact"
                  aria-label={`컬럼 ${idx + 1} 속성`}
                  placeholder="attr"
                  className="font-mono"
                  value={col.attribute ?? ''}
                  onChange={(e) =>
                    setColumns((prev) => prev.map((c, i) => (i === idx ? { ...c, attribute: e.target.value } : c)))
                  }
                />
                <IconButton
                  label={`컬럼 ${idx + 1} 삭제`}
                  onClick={() => setColumns((prev) => prev.filter((_, i) => i !== idx))}
                >
                  <X />
                </IconButton>
              </div>
            ))}
          </div>
        </div>
      )}

      {mode === 'agent_json' && (
        <Field label="Agent 추출 프롬프트" hint="untrusted_web_content를 구조화 JSON으로 변환할 지시사항">
          <Textarea
            aria-label="Agent 추출 프롬프트"
            rows={3}
            placeholder="주문 번호, 합계 금액, 상태를 JSON 객체로 추출하세요."
            value={agentPrompt}
            onChange={(e) => setAgentPrompt(e.target.value)}
          />
        </Field>
      )}
    </FormDialog>
  )
}

function SaveRecordingDialog({
  rec,
  onClose,
  onSaved
}: {
  rec: RecorderState
  onClose: () => void
  onSaved: (state: RecorderState) => void
}) {
  const [displayName, setDisplayName] = useState('')
  const [slug, setSlug] = useState('')
  const [slugEdited, setSlugEdited] = useState(false)
  const [description, setDescription] = useState('')
  const [mode, setMode] = useState<ExecutionMode>('hybrid')
  const [agentId, setAgentId] = useState('')
  const [model, setModel] = useState<string | null>(null)
  const [effort, setEffort] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const defaults = useAgentSettings()
  const agentSettings = agentId ? defaults.of(agentId) : undefined

  const submit = async () => {
    const finalName = slug.trim() || rawName(displayName)
    setBusy(true)
    setError('')
    try {
      const stopped = await browser.recordStop({
        name: finalName,
        displayName: displayName.trim() || finalName,
        description: description.trim() || undefined,
        mode
      })
      if (stopped.action && (agentId || model || effort)) {
        await browser.actionSave({
          id: stopped.action.id,
          name: stopped.action.name,
          displayName: stopped.action.displayName,
          description: stopped.action.description,
          allowedOrigins: stopped.action.allowedOrigins,
          steps: stopped.action.steps,
          mode: stopped.action.mode,
          agentId: agentId || null,
          model,
          effort,
          postAction: stopped.action.postAction
        })
      }
      onSaved(stopped.state)
      onClose()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <FormDialog
      title="녹화 중지 및 브라우저 스킬 저장"
      description={`총 ${rec.stepCount}개 스텝 · 허용 Origin ${rec.allowedOrigins.join(', ') || '없음'}. 저장 즉시 @브라우저스킬로 등록됩니다.`}
      submit="저장 및 스킬 등록"
      busy={busy}
      disabled={!slug.trim() && !displayName.trim()}
      error={error}
      onSubmit={() => void submit()}
      onClose={onClose}
    >
      <Field label="표시 이름">
        <Input
          autoFocus
          aria-label="액션 표시 이름"
          placeholder="일일 리포트 조회"
          maxLength={80}
          value={displayName}
          onChange={(e) => {
            const next = e.target.value
            setDisplayName(next)
            if (!slugEdited) {
              // Only the core can make a slug of other scripts.
              setSlug(/^[\x20-\x7e]*$/.test(next) ? slugify(next) : '')
            }
          }}
        />
      </Field>

      <Field label="@슬러그 이름" hint="채팅에서 @슬러그로 호출합니다 (영문, 숫자, -, _). 비워두면 자동으로 만듭니다.">
        <Input
          aria-label="액션 슬러그"
          className="font-mono text-xs"
          placeholder="daily-report"
          maxLength={64}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          value={slug}
          onChange={(e) => {
            setSlugEdited(true)
            setSlug(e.target.value)
          }}
        />
      </Field>

      <Field label="설명 (선택)">
        <Input
          aria-label="액션 설명"
          placeholder="로그인 후 요약 테이블과 총액을 추출합니다."
          maxLength={500}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </Field>

      <Field label="실행 모드">
        <select
          aria-label="녹화 실행 모드"
          className={SELECT_CLS}
          value={mode}
          onChange={(e) => setMode(e.target.value as ExecutionMode)}
        >
          <option value="hybrid">Hybrid (기본 · $0 결정론 + 실패 시 Agent 자가복구)</option>
          <option value="deterministic">Deterministic (LLM 호출 0회 순수 결정론)</option>
          <option value="agent">Agent 가이드 (지정 Agent가 절차 가이드 실행)</option>
        </select>
      </Field>

      <Field label="연결 Agent (선택)" hint="비워두면 기본 Agent 및 agent_defaults를 상속합니다.">
        <select
          aria-label="녹화 연결 Agent"
          className={SELECT_CLS}
          value={agentId}
          onChange={(e) => {
            setAgentId(e.target.value)
            setModel(null)
            setEffort(null)
          }}
        >
          <option value="">기본 Agent 상속</option>
          {defaults.all.map((a) => (
            <option key={a.agentId} value={a.agentId}>
              {a.name}
            </option>
          ))}
        </select>
      </Field>

      {agentId && (
        <div className="grid gap-1">
          <span className="text-xs font-medium">Model · Effort 오버라이드 (선택)</span>
          <ModelEffort
            key={agentId}
            name={t('Recording')}
            agentId={agentId}
            bot={null}
            settings={agentSettings}
            value={{ model, effort }}
            inherited={{ model: agentSettings?.model, effort: agentSettings?.effort }}
            save={async (next) => {
              setModel(next.model)
              setEffort(next.effort)
            }}
          />
        </div>
      )}
    </FormDialog>
  )
}

/** The saved recordings, one click away. */
function QuickRun({ disabled, onRun }: { disabled: boolean; onRun: (id: string) => void }) {
  const actions = useLoad('browser-quick-actions', () => browser.actionsList())
  useEffect(() => browser.onActionsChanged(() => { void actions.reload() }), [actions.reload])
  const list = Array.isArray(actions.data) ? actions.data : []
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost-muted" size="icon-xs" aria-label="저장된 액션 실행" title="저장된 액션 실행" disabled={disabled}>
          <ListVideo />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-[min(18rem,var(--radix-dropdown-menu-content-available-height))] max-w-72">
        {list.map((action) => (
          <DropdownMenuItem key={action.id} title={`@${action.name}`} onSelect={() => onRun(action.id)}>
            <Play className="size-3.5" />
            <span className="min-w-0 flex-1 truncate">{action.displayName}</span>
            <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">{t`${action.steps.length} steps`}</span>
          </DropdownMenuItem>
        ))}
        {list.length === 0 && (
          <DropdownMenuItem disabled>{actions.error ? '액션 목록을 불러오지 못했습니다' : '저장된 액션이 없습니다. 먼저 녹화하세요.'}</DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function useBrowserRecorder({ open, fail }: { open: boolean; fail: (reason: unknown) => void }) {
  const [rec, setRec] = useState<RecorderState>(IDLE_RECORDER)
  const [play, setPlay] = useState<PlaybackState>(IDLE_PLAYBACK)
  const [picked, setPicked] = useState<ExtractPickEvent | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [saveOpen, setSaveOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [ended, setEnded] = useState<ActionRunResult | null>(null)
  const [dismissedKey, setDismissedKey] = useState('')

  useEffect(() => {
    if (!open) {
      setRec(IDLE_RECORDER)
      setPicked(null)
      setDrawerOpen(false)
      setSaveOpen(false)
      return
    }
    let active = true
    const offRec = browser.onRecorderState((next) => {
      if (!active || !next) return
      setRec(next)
      if (next.status === 'idle') {
        setPicked(null)
        setDrawerOpen(false)
      }
    })
    const offPick = browser.onExtractPicked((event) => {
      if (active && event) setPicked(event)
    })
    const offPlay = browser.onPlaybackState((next) => {
      if (!active || !next) return
      setPlay(next)
      if (next.status === 'running' || next.status === 'takeover_required' || next.status === 'blocked') {
        setDismissedKey('')
      }
    })
    const offEnd = browser.onActionRunCompleted((next) => {
      if (active && next) setEnded(next)
    })
    void browser.recordState().then((next) => {
      if (active && next && typeof next.status === 'string') setRec(next)
    }).catch((error) => log('warn', 'browser_record_state_failed', { reason: errorText(error) }))
    void browser.actionStatus().then((next) => {
      if (active && next && typeof next.status === 'string') setPlay(next)
    }).catch((error) => log('warn', 'browser_action_status_failed', { reason: errorText(error) }))
    return () => {
      active = false
      offRec()
      offPick()
      offPlay()
      offEnd()
    }
  }, [open])

  const act = useCallback(async <T,>(work: () => Promise<T>, onDone?: (value: T) => void) => {
    setBusy(true)
    try {
      const value = await work()
      onDone?.(value)
    } catch (error) {
      fail(error)
    } finally {
      setBusy(false)
    }
  }, [fail])

  const recording = rec.status === 'recording'
  const activeRecording = rec.status !== 'idle'
  const playKey = `${play.runId ?? ''}:${play.status}:${play.reason ?? ''}`
  const confirming = play.status === 'takeover_required' && play.reason === DESKTOP_CONFIRMATION && !!play.runId
  const showPlayback = play.status !== 'idle' && dismissedKey !== playKey

  const result = ended && ended.runId === play.runId && ended.status === play.status ? ended : null

  const toolbar = activeRecording ? null : (
    <>
      <IconButton label="녹화 시작" side="bottom" disabled={!open || busy || play.status === 'running'}
        onClick={() => void act(() => browser.recordStart(), (next) => next && setRec(next))}>
        <Circle className="fill-destructive text-destructive" />
      </IconButton>
      <QuickRun disabled={!open || busy || play.status === 'running' || play.status === 'takeover_required'} onRun={(id) => void act(() => browser.actionRun(id))} />
    </>
  )

  const controls = (
    <div className="flex flex-wrap items-center gap-1">
      <Button
        size="xs"
        variant="secondary"
        aria-label="녹화 스텝 미리보기"
        aria-expanded={drawerOpen}
        onClick={() => setDrawerOpen((v) => !v)}
      >
        <span
          className={
            recording
              ? 'size-2 rounded-full bg-destructive animate-pulse motion-reduce:animate-none'
              : 'size-2 rounded-full bg-muted-foreground'
          }
          aria-hidden="true"
        />
        <span className="tabular-nums">{t`${rec.stepCount} steps`}</span>
        {drawerOpen ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
      </Button>
      {recording ? (
        <Button
          size="xs"
          variant="outline"
          aria-label="녹화 일시정지"
          disabled={busy}
          onClick={() => void act(browser.recordPause, (next) => next && setRec(next))}
        >
          <Pause className="size-3" />
          일시정지
        </Button>
      ) : (
        <Button
          size="xs"
          variant="outline"
          aria-label="녹화 재개"
          disabled={busy}
          onClick={() => void act(browser.recordResume, (next) => next && setRec(next))}
        >
          <Play className="size-3" />
          재개
        </Button>
      )}
      <Button
        size="xs"
        variant={rec.pickingExtract ? 'secondary' : 'outline'}
        aria-label="값 추출"
        aria-pressed={rec.pickingExtract}
        disabled={busy || !recording}
        onClick={() => void act(() => browser.recordAddExtract(undefined, !rec.pickingExtract), (next) => next && setRec(next))}
      >
        <Crosshair className="size-3" />
        값 추출
      </Button>
      <Button
        size="xs"
        variant="outline"
        aria-label="마지막 스텝 되돌리기"
        disabled={busy || rec.stepCount === 0}
        onClick={() => void act(browser.recordUndoStep, (next) => next && setRec(next))}
      >
        <Undo2 className="size-3" />
        되돌리기
      </Button>
      <Button
        size="xs"
        aria-label="중지·저장"
        disabled={busy || rec.stepCount === 0}
        onClick={() => setSaveOpen(true)}
      >
        <Square className="size-3" />
        중지·저장
      </Button>
      <Button
        size="xs"
        variant="ghost"
        aria-label="녹화 취소"
        disabled={busy}
        onClick={() => void act(browser.recordDiscard, (next) => next && setRec(next))}
      >
        취소
      </Button>
    </div>
  )

  const banners = (
    <>
      {activeRecording && (
        <section
          aria-label="녹화 상태"
          className="grid shrink-0 gap-1.5 border-b border-border bg-muted/30 px-2 py-1.5 text-xs"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={recording ? 'destructive' : 'compactMuted'}>
              {rec.pickingExtract ? '값 추출 요소 선택 중' : recording ? '녹화 중' : '일시정지'}
            </Badge>
            {rec.recordedViewport && (
              <Badge variant="compactMuted" className="tabular-nums" title="녹화 화면 크기">
                {`${rec.recordedViewport.width}×${rec.recordedViewport.height}`}
              </Badge>
            )}
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              {rec.pickingExtract
                ? '최종 화면에서 값을 추출할 요소를 클릭하세요.'
                : rec.lastStepPreview || '페이지에서 동작을 수행하면 스텝이 자동 기록됩니다.'}
            </span>
          </div>
          {controls}

          {rec.warnings.length > 0 && (
            <div role="status" className="grid gap-0.5 text-2xs text-status-warning-text">
              {rec.warnings.map((warning) => (
                <p key={warning} className="flex items-center gap-1">
                  <AlertTriangle className="size-3 shrink-0" />
                  <span className="min-w-0 break-words">{warning}</span>
                </p>
              ))}
            </div>
          )}

          {drawerOpen && (
            <ol
              aria-label="기록된 스텝 목록"
              className="scrollbar-sleek grid max-h-36 gap-1 overflow-y-auto border-t border-border pt-1.5"
            >
              {rec.steps.length === 0 ? (
                <li className="text-2xs text-muted-foreground">기록된 스텝이 아직 없습니다.</li>
              ) : (
                rec.steps.map((step, index) => (
                  <li key={index} className="flex items-center gap-1.5 text-2xs">
                    <span className="w-5 shrink-0 text-right text-muted-foreground tabular-nums">{index + 1}.</span>
                    <StepLine step={step} />
                    <IconButton label={`스텝 ${index + 1} 삭제`} disabled={busy}
                      onClick={() => void act(() => browser.recordDeleteStep(index), (next) => next && setRec(next))}>
                      <Trash2 />
                    </IconButton>
                  </li>
                ))
              )}
            </ol>
          )}
        </section>
      )}

      {showPlayback && (
        <section
          role={play.status === 'takeover_required' || play.status === 'blocked' || play.status === 'failed' ? 'alert' : 'status'}
          aria-label="액션 재생 상태"
          className="grid shrink-0 gap-1.5 border-b border-border bg-card px-2 py-2 text-xs"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {play.status === 'running' ? (
              <LoadingSpinner />
            ) : (
              <ShieldAlert className="size-3.5 shrink-0 text-status-warning-text" />
            )}
            <strong className="text-foreground">
              {play.status === 'running'
                ? `실행 중 · @${play.actionName ?? ''}`
                : play.status === 'takeover_required'
                  ? `수동 개입 필요 (Takeover) · @${play.actionName ?? ''}`
                  : play.status === 'blocked'
                    ? `안전 차단 · @${play.actionName ?? ''}`
                    : play.status === 'completed'
                      ? `실행 완료 · @${play.actionName ?? ''}`
                      : play.status === 'cancelled'
                        ? `실행 중단 · @${play.actionName ?? ''}`
                        : `실행 실패 · @${play.actionName ?? ''}`}
            </strong>
            {play.mode && <Badge variant="compactMuted">{play.mode}</Badge>}
            {play.stepCount > 0 && (
              <Badge variant="compactMuted" className="tabular-nums">
                {t`Step ${Math.min(play.currentStep + (play.status === 'completed' ? 0 : 1), play.stepCount)}/${play.stepCount}`}
              </Badge>
            )}
            {play.healedSteps > 0 && <Badge variant="secondary" className="tabular-nums">자가복구 {play.healedSteps}</Badge>}
            {play.reason && (
              <Badge variant="compactMuted" className="font-mono">
                {play.reason}
              </Badge>
            )}
            <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
              {play.status === 'failed' && play.resumable && play.runId && (
                <ResumeChoices busy={busy} onResume={(mode) => void act(() => browser.actionResume(play.runId!, { mode }))} />
              )}
              {confirming && (
                <DesktopConfirm busy={busy} onResume={(mode) => void act(() => browser.actionResume(play.runId!, { mode }))}
                  onStop={() => void act(browser.actionCancel, (next) => next && setPlay(next))} />
              )}
              {play.status === 'takeover_required' && !confirming && play.runId && (
                <>
                  <Button
                    size="xs"
                    aria-label="액션 재개"
                    disabled={busy}
                    onClick={() => void act(() => browser.actionResume(play.runId!))}
                  >
                    <Play className="size-3" />
                    재개
                  </Button>
                  <AiResumeButton busy={busy} onClick={() => void act(() => browser.actionResume(play.runId!, { mode: 'ai_resume' }))} />
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void act(() => browser.actionResume(play.runId!, true))}
                  >
                    <SkipForward className="size-3" />
                    건너뛰고 계속
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label="스텝 다시 시도"
                    disabled={busy}
                    onClick={() => void act(() => browser.actionResume(play.runId!, false))}
                  >
                    다시 시도
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label="액션 중단"
                    disabled={busy}
                    onClick={() => void act(browser.actionCancel, (next) => next && setPlay(next))}
                  >
                    중단
                  </Button>
                </>
              )}
              {/* A resume keeps `busy` until the run stops, which must not keep the user from stopping it. */}
              {play.status === 'running' && (
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label="액션 중단"
                  onClick={() => void act(browser.actionCancel, (next) => next && setPlay(next))}
                >
                  중단
                </Button>
              )}
              {play.status !== 'running' && play.status !== 'takeover_required' && (
                <IconButton label="재생 상태 닫기" onClick={() => setDismissedKey(playKey)}>
                  <X />
                </IconButton>
              )}
            </div>
          </div>

          {(play.reason || play.error || play.stepDescription) && (
            <p className="break-words text-muted-foreground">
              {(play.reason && TAKEOVER_REASONS[play.reason]) || play.error || play.stepDescription}
            </p>
          )}
          {(confirming || play.reason === 'desktop_step_failed') && play.error && (
            <p className="rounded-md bg-muted/50 p-2 whitespace-pre-wrap wrap-anywhere select-text">{play.error}</p>
          )}
          {play.status === 'takeover_required' && play.stoppedOnVault && <p className="break-words">{VAULT_RESUME}</p>}
          {!result && <AiProgress play={play} />}
          {result && <RunOutcome result={result} />}
          {result && Object.keys(result.outputs ?? {}).length > 0 && (
            <pre aria-label="추출 결과 JSON" className="scrollbar-sleek max-h-32 overflow-y-auto rounded-md bg-muted/50 p-2 font-mono text-2xs break-words whitespace-pre-wrap select-text">
              {JSON.stringify(result.outputs, null, 2)}
            </pre>
          )}
        </section>
      )}
    </>
  )

  const dialogs = (
    <>
      {picked && (
        <ExtractStepDialog
          picked={picked}
          onClose={() => setPicked(null)}
          onSaved={(next) => next && setRec(next)}
        />
      )}
      {saveOpen && (
        <SaveRecordingDialog
          rec={rec}
          onClose={() => setSaveOpen(false)}
          onSaved={(next) => next && setRec(next)}
        />
      )}
    </>
  )

  const active = activeRecording || play.status === 'running' || play.status === 'takeover_required'
  return { toolbar, banners, dialogs, active }
}
