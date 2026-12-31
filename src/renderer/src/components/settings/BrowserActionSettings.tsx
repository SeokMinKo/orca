import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  Database,
  Download,
  KeyRound,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  SkipForward,
  Square,
  Trash2,
  Upload
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { Textarea } from '@/components/ui/textarea'
import {
  browser,
  type ActionInput,
  type ActionRunResult,
  type ActionStep,
  type BrowserAction,
  type ExecutionMode,
  type ExtractColumn,
  type ExtractMode,
  type PostActionConfig,
  type StepAnchor,
  type StepExpectation,
  type VaultEntryMeta
} from '@/lib/browser'
import { call, errorText, log, report } from '@/lib/ipc'
import { useLoad } from '@/lib/use-load'
import { t } from '@/lib/i18n'
import { ModelEffort, useAgentSettings } from '../chat/ModelEffort'
import { ErrorNote, Field, FormDialog, IconButton } from '../shell/common'
import { DESKTOP_CONFIRMATION, DesktopConfirm, AiResumeButton, PendingPatch, ResumeChoices, RunOutcome, summarizeStep, VAULT_RESUME } from '../sidecar/SidecarBrowserRun'
import { BrowserActionRecovery } from './BrowserActionRecovery'
import { Group } from './rows'

type AutomationSummary = { id: number; name: string; cron?: string }
type StepKind = ActionStep['kind']
type PostMode = 'none' | 'agent_prompt' | 'automation' | 'both'

const SELECT_CLS = 'h-7 min-w-0 rounded-md border border-input bg-background px-2 text-xs outline-none focus-visible:border-ring'

const STEP_KINDS: readonly { value: StepKind; label: string }[] = [
  { value: 'navigate', label: 'navigate (이동)' },
  { value: 'click', label: 'click (클릭)' },
  { value: 'type', label: 'type (텍스트 입력)' },
  { value: 'select', label: 'select (옵션 선택)' },
  { value: 'check', label: 'check (체크박스)' },
  { value: 'key', label: 'key (키 입력)' },
  { value: 'scroll', label: 'scroll (스크롤)' },
  { value: 'reload', label: 'reload (새로고침)' },
  { value: 'back', label: 'back (뒤로)' },
  { value: 'forward', label: 'forward (앞으로)' },
  { value: 'dialog', label: 'dialog (페이지 질문에 답)' },
  { value: 'file_input', label: 'file_input (파일 첨부)' },
  { value: 'desktop', label: 'desktop (다른 프로그램 · 실행 전 확인)' },
  { value: 'wait', label: 'wait (대기)' },
  { value: 'vault_login', label: 'vault_login (Vault 로그인)' },
  { value: 'extract', label: 'extract (값 추출)' }
]

const ANCHOR_FIELDS: readonly { key: keyof StepAnchor; label: string; placeholder: string }[] = [
  { key: 'css', label: 'CSS', placeholder: '#submit-btn' },
  { key: 'ariaLabel', label: 'aria-label', placeholder: t('Submit form') },
  { key: 'role', label: 'role', placeholder: 'button' },
  { key: 'text', label: 'text', placeholder: '조회' },
  { key: 'labelText', label: 'label', placeholder: '검색어' },
  { key: 'name', label: 'name', placeholder: 'query' },
  { key: 'testId', label: 'data-testid', placeholder: 'report-table' },
  { key: 'urlPattern', label: 'URL 패턴', placeholder: 'https://example.com/app' }
]

function cleanAnchor(anchor: StepAnchor): StepAnchor {
  const next: StepAnchor = {}
  for (const { key } of ANCHOR_FIELDS) {
    const val = anchor[key]?.trim()
    if (val) next[key] = val
  }
  return next
}

function defaultStep(kind: StepKind, defaultOrigin: string, firstVault?: VaultEntryMeta): ActionStep {
  switch (kind) {
    case 'navigate':
      return { kind: 'navigate', url: defaultOrigin ? `${defaultOrigin}/` : 'https://example.com/' }
    case 'click':
      return { kind: 'click', anchor: { css: 'button' } }
    case 'type':
      return { kind: 'type', anchor: { css: 'input' }, text: '', clear: true }
    case 'select':
      return { kind: 'select', anchor: { css: 'select' }, value: '' }
    case 'check':
      return { kind: 'check', anchor: { css: 'input[type="checkbox"]' }, checked: true }
    case 'key':
      return { kind: 'key', key: 'Enter', submit: true }
    case 'scroll':
      return { kind: 'scroll', dx: 0, dy: 400 }
    case 'reload':
      return { kind: 'reload' }
    case 'back':
      return { kind: 'back' }
    case 'forward':
      return { kind: 'forward' }
    case 'dialog':
      return { kind: 'dialog', accept: true }
    case 'file_input':
      return { kind: 'file_input', anchor: { css: 'input[type="file"]' }, paths: ['file.txt'] }
    case 'desktop':
      return { kind: 'desktop', app: '', act: 'click' }
    case 'wait':
      return { kind: 'wait', ms: 1000 }
    case 'vault_login':
    case 'vault_fill':
      return {
        kind: 'vault_login',
        vaultRef: firstVault ? `vault://${firstVault.id}` : 'vault://unassigned',
        expectedOrigin: firstVault?.origin ?? (defaultOrigin || 'https://example.com')
      }
    case 'extract':
      return { kind: 'extract', key: 'result', anchor: { css: 'main' }, mode: 'single_text' }
  }
}

function convertStepKind(step: ActionStep, nextKind: StepKind, defaultOrigin: string, firstVault?: VaultEntryMeta): ActionStep {
  if (step.kind === nextKind) return step
  const existingAnchor = 'anchor' in step && step.anchor ? step.anchor : undefined
  const fresh = defaultStep(nextKind, defaultOrigin, firstVault)
  if (existingAnchor && 'anchor' in fresh) {
    return { ...fresh, anchor: existingAnchor } as ActionStep
  }
  return fresh
}

function detectPostMode(post: PostActionConfig | null | undefined): PostMode {
  const hasPrompt = !!post?.prompt?.trim()
  const hasAuto = post?.automationId != null
  if (hasPrompt && hasAuto) return 'both'
  if (hasPrompt) return 'agent_prompt'
  if (hasAuto) return 'automation'
  return 'none'
}

function cliCommandFor(actionName: string): string {
  return `orca-lite browser run ${actionName} --json`
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall through to unavailable
  }
  return false
}

function RenameActionDialog({
  action,
  onClose,
  onSaved
}: {
  action: BrowserAction
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const [displayName, setDisplayName] = useState(action.displayName)
  const [name, setName] = useState(action.name)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const submit = async () => {
    setBusy(true)
    setError('')
    try {
      await browser.actionRename(action.id, displayName.trim(), name.trim())
      await onSaved()
      onClose()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <FormDialog
      title={`이름 변경 · ${action.displayName}`}
      description="불변 ID, 녹화 바인딩, Vault 참조는 그대로 유지되며 채팅 @스킬에도 즉시 반영됩니다."
      submit="이름 변경 저장"
      busy={busy}
      disabled={!displayName.trim() || !name.trim()}
      error={error}
      onSubmit={() => void submit()}
      onClose={onClose}
    >
      <Field label="표시 이름">
        <Input
          autoFocus
          aria-label="변경할 표시 이름"
          maxLength={80}
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
        />
      </Field>
      <Field label="@슬러그 이름" hint="영문, 숫자, -, _ (최대 64자)">
        <Input
          aria-label="변경할 슬러그"
          className="font-mono text-xs"
          maxLength={64}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <p className="font-mono text-2xs text-muted-foreground">
        불변 ID: {action.id} · Skill ID: {action.skillId}
      </p>
    </FormDialog>
  )
}

function ExportActionDialog({
  action,
  json,
  onClose
}: {
  action: BrowserAction
  json: string
  onClose: () => void
}) {
  const [copied, setCopied] = useState(false)

  const download = () => {
    const blob = new Blob([json], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `${action.name}.browser-action.json`
    link.click()
    URL.revokeObjectURL(url)
  }

  return (
    <FormDialog
      wide
      title={`JSON 내보내기 · ${action.displayName}`}
      description="Vault 자격증명은 vault://<id> 참조만 포함되며 비밀번호는 0바이트도 내보내지 않습니다."
      submit="닫기"
      onSubmit={onClose}
      onClose={onClose}
      extra={
        <div className="mr-auto flex items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void copyText(json).then((ok) => ok && setCopied(true))}
          >
            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            {copied ? 'JSON 복사됨' : 'JSON 복사'}
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={download}>
            <Download className="size-3.5" />
            파일 다운로드
          </Button>
        </div>
      }
    >
      <Textarea
        readOnly
        aria-label="내보낸 액션 JSON"
        rows={14}
        value={json}
        className="scrollbar-sleek font-mono text-xs select-text"
      />
    </FormDialog>
  )
}

function ImportActionDialog({
  onClose,
  onImported
}: {
  onClose: () => void
  onImported: () => Promise<void>
}) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const submit = async () => {
    setBusy(true)
    setError('')
    try {
      await browser.actionImport(text.trim())
      await onImported()
      onClose()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <FormDialog
      wide
      title="브라우저 액션 JSON 가져오기"
      description="orca-lite-browser-action v1 JSON을 검증 후 새 액션과 @브라우저스킬로 등록합니다."
      submit="가져오기"
      busy={busy}
      disabled={!text.trim()}
      error={error}
      onSubmit={() => void submit()}
      onClose={onClose}
    >
      <Field label="JSON 파일 선택 (선택)">
        <Input
          type="file"
          aria-label="JSON 파일 선택"
          accept=".json,application/json"
          onChange={(e) => {
            const file = e.target.files?.[0]
            if (!file) return
            void file.text().then(setText).catch((err) => setError(errorText(err)))
          }}
        />
      </Field>
      <Field label="액션 JSON">
        <Textarea
          autoFocus
          aria-label="가져올 액션 JSON"
          rows={12}
          spellCheck={false}
          placeholder='{"format":"orca-lite-browser-action","version":1,"action":{...}}'
          value={text}
          onChange={(e) => setText(e.target.value)}
          className="scrollbar-sleek font-mono text-xs"
        />
      </Field>
    </FormDialog>
  )
}

function AnchorEditor({
  stepIndex,
  anchor,
  onChange
}: {
  stepIndex: number
  anchor: StepAnchor
  onChange: (next: StepAnchor) => void
}) {
  return (
    <details className="border-t border-border/60 pt-2">
      <summary className="cursor-pointer text-2xs font-medium text-muted-foreground">
        다중 시맨틱 앵커 ({Object.values(anchor).filter(Boolean).length}개 설정)
      </summary>
      <div className="mt-2 grid grid-cols-2 gap-1.5">
        {ANCHOR_FIELDS.map(({ key, label, placeholder }) => (
          <label key={key} className="grid gap-0.5 text-2xs">
            <span className="text-muted-foreground">{label}</span>
            <Input
              density="compact"
              aria-label={`스텝 ${stepIndex + 1} ${label}`}
              placeholder={placeholder}
              spellCheck={false}
              className="font-mono"
              value={anchor[key] ?? ''}
              onChange={(e) => {
                const next = { ...anchor, [key]: e.target.value || undefined }
                onChange(cleanAnchor(next))
              }}
            />
          </label>
        ))}
      </div>
    </details>
  )
}

const EXPECT_FIELDS = [
  { key: 'urlContains', label: 'URL 포함' },
  { key: 'selector', label: '셀렉터' },
  { key: 'textContains', label: '텍스트 포함' }
] as const

/** What has to be true after a step. Without a condition there is nothing to wait for, so the time goes too. */
function ExpectEditor({ stepIndex, expect, onChange }: {
  stepIndex: number
  expect: StepExpectation | undefined
  onChange: (next: StepExpectation | undefined) => void
}) {
  const count = EXPECT_FIELDS.filter(({ key }) => expect?.[key]).length
  const change = (patch: StepExpectation) => {
    const next = { ...expect, ...patch }
    onChange(EXPECT_FIELDS.some(({ key }) => next[key]) ? next : undefined)
  }
  return (
    <details className="border-t border-border/60 pt-2">
      <summary className="cursor-pointer text-2xs font-medium text-muted-foreground tabular-nums">실행 후 기대 상태 ({count}개 설정)</summary>
      <div className="mt-2 grid grid-cols-2 gap-1.5">
        {EXPECT_FIELDS.map(({ key, label }) => (
          <label key={key} className="grid gap-0.5 text-2xs">
            <span className="text-muted-foreground">{label}</span>
            <Input density="compact" aria-label={`스텝 ${stepIndex + 1} 기대 ${label}`} spellCheck={false} value={expect?.[key] ?? ''}
              onChange={(e) => change({ [key]: e.target.value || undefined })} />
          </label>
        ))}
        <label className="grid gap-0.5 text-2xs">
          <span className="text-muted-foreground">제한 시간 (ms)</span>
          <Input density="compact" type="number" min={100} max={60000} aria-label={`스텝 ${stepIndex + 1} 기대 제한 시간`} disabled={count === 0}
            value={expect?.timeoutMs ?? ''} onChange={(e) => change({ timeoutMs: e.target.value ? Number(e.target.value) : undefined })} />
        </label>
      </div>
    </details>
  )
}

function StepRowEditor({
  index,
  total,
  step,
  vaultEntries,
  defaultOrigin,
  onChange,
  onMove,
  onRemove
}: {
  index: number
  total: number
  step: ActionStep
  vaultEntries: VaultEntryMeta[]
  defaultOrigin: string
  onChange: (next: ActionStep) => void
  onMove: (delta: -1 | 1) => void
  onRemove: () => void
}) {
  const firstVault = vaultEntries[0]
  const summary = summarizeStep(step)

  return (
    <li className="grid gap-2 rounded-lg bg-muted/50 p-2.5 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant="compactMuted" className="tabular-nums">
          #{index + 1}
        </Badge>
        <select
          aria-label={`스텝 ${index + 1} 종류`}
          className={SELECT_CLS}
          value={step.kind === 'vault_fill' ? 'vault_login' : step.kind}
          onChange={(e) => onChange(convertStepKind(step, e.target.value as StepKind, defaultOrigin, firstVault))}
        >
          {STEP_KINDS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
        {summary.badge && (
          <Badge variant={summary.badge.tone === 'warn' ? 'destructive' : 'secondary'} className="font-mono text-2xs">
            {summary.badge.tone === 'extract' ? <Database className="size-2.5" /> : <KeyRound className="size-2.5" />}
            {summary.badge.text}
          </Badge>
        )}
        <div className="ml-auto flex items-center gap-0.5">
          <IconButton
            label={`스텝 ${index + 1} 위로`}
            disabled={index === 0}
            onClick={() => onMove(-1)}
          >
            <ArrowUp />
          </IconButton>
          <IconButton
            label={`스텝 ${index + 1} 아래로`}
            disabled={index === total - 1}
            onClick={() => onMove(1)}
          >
            <ArrowDown />
          </IconButton>
          <IconButton
            label={`스텝 ${index + 1} 삭제`}
            disabled={total <= 1}
            onClick={onRemove}
          >
            <Trash2 />
          </IconButton>
        </div>
      </div>

      {step.kind === 'navigate' && (
        <label className="grid gap-1 text-2xs">
          <span className="text-muted-foreground">대상 URL</span>
          <Input
            density="compact"
            aria-label={`스텝 ${index + 1} URL`}
            className="font-mono"
            spellCheck={false}
            value={step.url}
            onChange={(e) => onChange({ ...step, url: e.target.value })}
          />
        </label>
      )}

      {(step.kind === 'vault_login' || step.kind === 'vault_fill') && (
        <div className="grid grid-cols-2 gap-2">
          <label className="grid gap-1 text-2xs">
            <span className="text-muted-foreground">Vault 자격증명 참조 (vault://)</span>
            <select
              aria-label={`스텝 ${index + 1} Vault 참조`}
              className={SELECT_CLS}
              value={step.vaultRef}
              onChange={(e) => {
                const ref = e.target.value
                const matched = vaultEntries.find((v) => `vault://${v.id}` === ref)
                onChange({
                  ...step,
                  kind: 'vault_login',
                  vaultRef: ref,
                  expectedOrigin: matched?.origin ?? step.expectedOrigin
                })
              }}
            >
              {!vaultEntries.some((v) => `vault://${v.id}` === step.vaultRef) && (
                <option value={step.vaultRef}>{step.vaultRef}</option>
              )}
              {vaultEntries.map((v) => (
                <option key={v.id} value={`vault://${v.id}`}>
                  {v.name} ({v.username} · {v.origin})
                </option>
              ))}
            </select>
          </label>
          <label className="grid gap-1 text-2xs">
            <span className="text-muted-foreground">{t('Expected Origin')}</span>
            <Input
              density="compact"
              aria-label={`스텝 ${index + 1} Expected Origin`}
              className="font-mono"
              spellCheck={false}
              value={step.expectedOrigin}
              onChange={(e) => onChange({ ...step, kind: 'vault_login', expectedOrigin: e.target.value })}
            />
          </label>
        </div>
      )}

      {step.kind === 'type' && (
        <div className="grid gap-1.5">
          <div className="flex items-center gap-2">
            <label className="grid min-w-0 flex-1 gap-1 text-2xs">
              <span className="text-muted-foreground">입력 텍스트 (비밀번호 필드는 vault_login 사용)</span>
              <Input
                density="compact"
                aria-label={`스텝 ${index + 1} 입력 텍스트`}
                value={step.text}
                onChange={(e) => onChange({ ...step, text: e.target.value })}
              />
            </label>
            <label className="mt-4 flex items-center gap-1.5 text-2xs">
              <Checkbox
                size="sm"
                aria-label={`스텝 ${index + 1} 기존 값 지우기`}
                checked={!!step.clear}
                onCheckedChange={(checked) => onChange({ ...step, clear: checked === true })}
              />
              지우고 입력
            </label>
          </div>
          <AnchorEditor stepIndex={index} anchor={step.anchor} onChange={(anchor) => onChange({ ...step, anchor })} />
        </div>
      )}

      {step.kind === 'click' && (
        <AnchorEditor stepIndex={index} anchor={step.anchor} onChange={(anchor) => onChange({ ...step, anchor })} />
      )}

      {step.kind === 'select' && (
        <div className="grid gap-1.5">
          <label className="grid gap-1 text-2xs">
            <span className="text-muted-foreground">선택 값</span>
            <Input
              density="compact"
              aria-label={`스텝 ${index + 1} 선택 값`}
              value={step.value}
              onChange={(e) => onChange({ ...step, value: e.target.value })}
            />
          </label>
          <AnchorEditor stepIndex={index} anchor={step.anchor} onChange={(anchor) => onChange({ ...step, anchor })} />
        </div>
      )}

      {step.kind === 'check' && (
        <div className="grid gap-1.5">
          <label className="flex items-center gap-1.5 text-2xs">
            <Checkbox
              size="sm"
              aria-label={`스텝 ${index + 1} 체크 상태`}
              checked={step.checked}
              onCheckedChange={(checked) => onChange({ ...step, checked: checked === true })}
            />
            체크(선택) 상태
          </label>
          <AnchorEditor stepIndex={index} anchor={step.anchor} onChange={(anchor) => onChange({ ...step, anchor })} />
        </div>
      )}

      {step.kind === 'key' && (
        <div className="grid gap-1.5">
          <div className="flex items-center gap-2">
            <label className="grid min-w-0 flex-1 gap-1 text-2xs">
              <span className="text-muted-foreground">키 이름</span>
              <Input
                density="compact"
                aria-label={`스텝 ${index + 1} 키 이름`}
                value={step.key}
                onChange={(e) => onChange({ ...step, key: e.target.value })}
              />
            </label>
            <label className="mt-4 flex items-center gap-1.5 text-2xs">
              <Checkbox
                size="sm"
                aria-label={`스텝 ${index + 1} 폼 제출`}
                checked={!!step.submit}
                onCheckedChange={(checked) => onChange({ ...step, submit: checked === true })}
              />
              제출(Submit)
            </label>
            <label className="mt-4 flex items-center gap-1.5 text-2xs">
              <Checkbox
                size="sm"
                aria-label={`스텝 ${index + 1} 줄바꿈 입력`}
                checked={!!step.multiline}
                onCheckedChange={(checked) => onChange({ ...step, multiline: checked === true })}
              />
              줄바꿈
            </label>
          </div>
          <AnchorEditor
            stepIndex={index}
            anchor={step.anchor ?? {}}
            onChange={(anchor) =>
              onChange({ ...step, anchor: Object.keys(anchor).length > 0 ? anchor : undefined })
            }
          />
        </div>
      )}

      {step.kind === 'dialog' && (
        <div className="grid gap-1.5">
          <label className="flex items-center gap-1.5 text-2xs">
            <Checkbox size="sm" aria-label={`스텝 ${index + 1} 확인 누르기`} checked={step.accept}
              onCheckedChange={(checked) => onChange({ ...step, accept: checked === true })} />
            확인 누르기 (끄면 취소)
          </label>
          {([['message', '질문 내용 (비우면 어떤 질문이든)'], ['text', '입력할 답']] as const).map(([key, label]) => (
            <label key={key} className="grid gap-1 text-2xs">
              <span className="text-muted-foreground">{label}</span>
              <Input density="compact" aria-label={`스텝 ${index + 1} ${label}`} value={step[key] ?? ''}
                onChange={(e) => onChange({ ...step, [key]: e.target.value || undefined })} />
            </label>
          ))}
        </div>
      )}

      {step.kind === 'scroll' && (
        <div className="grid gap-1.5">
          <div className="grid grid-cols-2 gap-1.5">
            {([['dx', '가로 이동'], ['dy', '세로 이동']] as const).map(([axis, label]) => (
              <label key={axis} className="grid gap-1 text-2xs">
                <span className="text-muted-foreground">{label} (px)</span>
                <Input
                  density="compact"
                  type="number"
                  aria-label={`스텝 ${index + 1} ${label}`}
                  value={step[axis] ?? 0}
                  onChange={(e) => onChange({ ...step, [axis]: Number(e.target.value) || 0 })}
                />
              </label>
            ))}
          </div>
          <AnchorEditor
            stepIndex={index}
            anchor={step.anchor ?? {}}
            onChange={(anchor) =>
              onChange({ ...step, anchor: Object.keys(anchor).length > 0 ? anchor : undefined })
            }
          />
        </div>
      )}

      {step.kind === 'file_input' && (
        <div className="grid gap-1.5">
          <label className="grid gap-1 text-2xs">
            <span className="text-muted-foreground">파일 (한 줄에 하나)</span>
            <Textarea
              rows={2}
              aria-label={`스텝 ${index + 1} 파일 목록`}
              className="font-mono text-xs"
              spellCheck={false}
              value={step.paths.join('\n')}
              onChange={(e) => onChange({ ...step, paths: e.target.value.split('\n') })}
            />
          </label>
          <AnchorEditor stepIndex={index} anchor={step.anchor} onChange={(anchor) => onChange({ ...step, anchor })} />
        </div>
      )}

      {step.kind === 'desktop' && (
        <div className="grid gap-1.5">
          <div className="grid grid-cols-2 gap-1.5">
            <label className="grid gap-1 text-2xs">
              <span className="text-muted-foreground">프로그램 이름 또는 창 제목</span>
              <Input density="compact" aria-label={`스텝 ${index + 1} 프로그램`} placeholder="notepad" value={step.app}
                onChange={(e) => onChange({ ...step, app: e.target.value })} />
            </label>
            <label className="grid gap-1 text-2xs">
              <span className="text-muted-foreground">동작</span>
              <select aria-label={`스텝 ${index + 1} 동작`} className={SELECT_CLS} value={step.act}
                onChange={(e) => onChange({ ...step, act: e.target.value as typeof step.act })}>
                <option value="click">누르기</option>
                <option value="type">입력</option>
                <option value="key">키</option>
              </select>
            </label>
          </div>
          {step.act !== 'key' && (
            <label className="grid gap-1 text-2xs">
              <span className="text-muted-foreground">{step.act === 'click' ? '버튼·메뉴 이름' : '칸 이름 (비우면 커서가 있는 곳)'}</span>
              <Input density="compact" aria-label={`스텝 ${index + 1} 대상 이름`} placeholder={step.act === 'click' ? '저장' : '파일 이름'} value={step.target ?? ''}
                onChange={(e) => onChange({ ...step, target: e.target.value || undefined })} />
            </label>
          )}
          {step.act !== 'click' && (
            <label className="grid gap-1 text-2xs">
              <span className="text-muted-foreground">{step.act === 'key' ? '키 (예: Enter, ctrl+s)' : '입력할 글'}</span>
              <Input density="compact" aria-label={`스텝 ${index + 1} 내용`} value={step.text ?? ''}
                onChange={(e) => onChange({ ...step, text: e.target.value || undefined })} />
            </label>
          )}
          <p className="text-2xs text-muted-foreground">Computer Use로 실행합니다. 실행할 때마다 먼저 허용을 묻습니다.</p>
        </div>
      )}

      {step.kind === 'wait' && (
        <div className="grid gap-1.5">
          <div className="grid grid-cols-3 gap-1.5">
            <label className="grid gap-1 text-2xs">
              <span className="text-muted-foreground">대기 (ms)</span>
              <Input
                density="compact"
                type="number"
                min={0}
                max={60000}
                aria-label={`스텝 ${index + 1} 대기 ms`}
                value={step.ms ?? ''}
                onChange={(e) =>
                  onChange({
                    ...step,
                    ms: e.target.value ? Number(e.target.value) : undefined
                  })
                }
              />
            </label>
            <label className="grid gap-1 text-2xs">
              <span className="text-muted-foreground">텍스트 포함</span>
              <Input
                density="compact"
                aria-label={`스텝 ${index + 1} 대기 텍스트`}
                value={step.text ?? ''}
                onChange={(e) => onChange({ ...step, text: e.target.value || undefined })}
              />
            </label>
            <label className="grid gap-1 text-2xs">
              <span className="text-muted-foreground">URL 포함</span>
              <Input
                density="compact"
                aria-label={`스텝 ${index + 1} 대기 URL`}
                className="font-mono"
                value={step.urlContains ?? ''}
                onChange={(e) => onChange({ ...step, urlContains: e.target.value || undefined })}
              />
            </label>
          </div>
          <AnchorEditor
            stepIndex={index}
            anchor={step.anchor ?? {}}
            onChange={(anchor) =>
              onChange({ ...step, anchor: Object.keys(anchor).length > 0 ? anchor : undefined })
            }
          />
        </div>
      )}

      {step.kind === 'extract' && (
        <div className="grid gap-1.5">
          <div className="grid grid-cols-2 gap-1.5">
            <label className="grid gap-1 text-2xs">
              <span className="text-muted-foreground">추출 키 (outputs key)</span>
              <Input
                density="compact"
                aria-label={`스텝 ${index + 1} 추출 키`}
                className="font-mono"
                value={step.key}
                onChange={(e) => onChange({ ...step, key: e.target.value })}
              />
            </label>
            <label className="grid gap-1 text-2xs">
              <span className="text-muted-foreground">추출 방식</span>
              <select
                aria-label={`스텝 ${index + 1} 추출 방식`}
                className={SELECT_CLS}
                value={step.mode}
                onChange={(e) => onChange({ ...step, mode: e.target.value as ExtractMode })}
              >
                <option value="single_text">single_text</option>
                <option value="single_attr">single_attr</option>
                <option value="list">list</option>
                <option value="table">table</option>
                <option value="regex">regex</option>
                <option value="agent_json">agent_json</option>
              </select>
            </label>
          </div>

          {step.mode === 'single_attr' && (
            <label className="grid gap-1 text-2xs">
              <span className="text-muted-foreground">속성 이름</span>
              <Input
                density="compact"
                aria-label={`스텝 ${index + 1} 속성 이름`}
                className="font-mono"
                value={step.attribute ?? ''}
                onChange={(e) => onChange({ ...step, attribute: e.target.value || undefined })}
              />
            </label>
          )}

          {step.mode === 'regex' && (
            <label className="grid gap-1 text-2xs">
              <span className="text-muted-foreground">정규식 패턴</span>
              <Input
                density="compact"
                aria-label={`스텝 ${index + 1} 정규식`}
                className="font-mono"
                value={step.regex ?? ''}
                onChange={(e) => onChange({ ...step, regex: e.target.value || undefined })}
              />
            </label>
          )}

          {(step.mode === 'list' || step.mode === 'table') && (
            <div className="grid gap-1.5">
              <label className="grid gap-1 text-2xs">
                <span className="text-muted-foreground">항목 셀렉터 (선택)</span>
                <Input
                  density="compact"
                  aria-label={`스텝 ${index + 1} 항목 셀렉터`}
                  className="font-mono"
                  value={step.itemSelector ?? ''}
                  onChange={(e) => onChange({ ...step, itemSelector: e.target.value || undefined })}
                />
              </label>
              <div className="grid gap-1">
                <div className="flex items-center justify-between">
                  <span className="text-2xs text-muted-foreground">컬럼 정의 (선택)</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      onChange({
                        ...step,
                        columns: [...(step.columns ?? []), { key: '', selector: '', attribute: '' }]
                      })
                    }
                  >
                    컬럼 추가
                  </Button>
                </div>
                {(step.columns ?? []).map((col: ExtractColumn, colIdx: number) => (
                  <div key={colIdx} className="flex items-center gap-1">
                    <Input
                      density="compact"
                      aria-label={`스텝 ${index + 1} 컬럼 ${colIdx + 1} 키`}
                      placeholder="key"
                      value={col.key}
                      onChange={(e) => {
                        const cols = (step.columns ?? []).map((c, i) => (i === colIdx ? { ...c, key: e.target.value } : c))
                        onChange({ ...step, columns: cols })
                      }}
                    />
                    <Input
                      density="compact"
                      aria-label={`스텝 ${index + 1} 컬럼 ${colIdx + 1} 셀렉터`}
                      placeholder="selector"
                      className="font-mono"
                      value={col.selector ?? ''}
                      onChange={(e) => {
                        const cols = (step.columns ?? []).map((c, i) =>
                          i === colIdx ? { ...c, selector: e.target.value || undefined } : c
                        )
                        onChange({ ...step, columns: cols })
                      }}
                    />
                    <Input
                      density="compact"
                      aria-label={`스텝 ${index + 1} 컬럼 ${colIdx + 1} 속성`}
                      placeholder="attr"
                      className="font-mono"
                      value={col.attribute ?? ''}
                      onChange={(e) => {
                        const cols = (step.columns ?? []).map((c, i) =>
                          i === colIdx ? { ...c, attribute: e.target.value || undefined } : c
                        )
                        onChange({ ...step, columns: cols })
                      }}
                    />
                    <IconButton
                      label={`스텝 ${index + 1} 컬럼 ${colIdx + 1} 삭제`}
                      onClick={() => {
                        const cols = (step.columns ?? []).filter((_, i) => i !== colIdx)
                        onChange({ ...step, columns: cols.length > 0 ? cols : undefined })
                      }}
                    >
                      <Trash2 />
                    </IconButton>
                  </div>
                ))}
              </div>
            </div>
          )}

          {step.mode === 'agent_json' && (
            <label className="grid gap-1 text-2xs">
              <span className="text-muted-foreground">Agent 추출 프롬프트</span>
              <Textarea
                rows={2}
                aria-label={`스텝 ${index + 1} Agent 추출 프롬프트`}
                value={step.agentPrompt ?? ''}
                onChange={(e) => onChange({ ...step, agentPrompt: e.target.value || undefined })}
              />
            </label>
          )}

          <AnchorEditor stepIndex={index} anchor={step.anchor} onChange={(anchor) => onChange({ ...step, anchor })} />
        </div>
      )}

      {step.kind !== 'wait' && step.kind !== 'dialog' && step.kind !== 'desktop' && (
        <ExpectEditor stepIndex={index} expect={step.expect} onChange={(expect) => onChange({ ...step, expect })} />
      )}
    </li>
  )
}

function ActionEditorPanel({
  action,
  vaultEntries,
  automations,
  defaults,
  onCancel,
  onSaved
}: {
  action: BrowserAction
  vaultEntries: VaultEntryMeta[]
  automations: AutomationSummary[]
  defaults: ReturnType<typeof useAgentSettings>
  onCancel: () => void
  onSaved: () => Promise<void>
}) {
  const [description, setDescription] = useState(action.description)
  const [mode, setMode] = useState<ExecutionMode>(action.mode)
  const [originsText, setOriginsText] = useState(action.allowedOrigins.join('\n'))
  const [agentId, setAgentId] = useState(action.agentId ?? '')
  const [model, setModel] = useState<string | null>(action.model)
  const [effort, setEffort] = useState<string | null>(action.effort)
  const [steps, setSteps] = useState<ActionStep[]>(action.steps)
  const [addKind, setAddKind] = useState<StepKind>('click')

  const [postMode, setPostMode] = useState<PostMode>(() => detectPostMode(action.postAction))
  const [postPrompt, setPostPrompt] = useState(action.postAction?.prompt ?? '')
  const [postAgentId, setPostAgentId] = useState(action.postAction?.agentId ?? '')
  const [postModel, setPostModel] = useState<string | null>(action.postAction?.model ?? null)
  const [postEffort, setPostEffort] = useState<string | null>(action.postAction?.effort ?? null)
  const [postAutomationId, setPostAutomationId] = useState(
    action.postAction?.automationId != null ? String(action.postAction.automationId) : ''
  )

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const agentSettings = agentId ? defaults.of(agentId) : undefined
  const postAgentSettings = postAgentId ? defaults.of(postAgentId) : agentSettings
  const firstOrigin = originsText.split(/[\n,]+/).map((s) => s.trim()).find(Boolean) ?? action.allowedOrigins[0] ?? ''

  const moveStep = (index: number, delta: -1 | 1) => {
    const target = index + delta
    if (target < 0 || target >= steps.length) return
    setSteps((prev) => {
      const next = [...prev]
      ;[next[index], next[target]] = [next[target], next[index]]
      return next
    })
  }

  const save = async () => {
    const allowedOrigins = originsText
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (allowedOrigins.length === 0) {
      setError('허용 Origin을 1개 이상 입력하세요.')
      return
    }
    if (steps.length === 0) {
      setError('스텝을 1개 이상 유지해야 합니다.')
      return
    }

    let postAction: PostActionConfig | null = null
    const usePrompt = postMode === 'agent_prompt' || postMode === 'both'
    const useAuto = postMode === 'automation' || postMode === 'both'
    if (usePrompt || useAuto) {
      const parsedAutoId = useAuto && postAutomationId.trim() ? Number(postAutomationId.trim()) : null
      if (useAuto && (parsedAutoId == null || !Number.isInteger(parsedAutoId) || parsedAutoId <= 0)) {
        setError('후속 자동화를 선택하거나 유효한 자동화 ID를 입력하세요.')
        return
      }
      if (usePrompt && !postPrompt.trim()) {
        setError('후속 Agent 프롬프트를 입력하세요.')
        return
      }
      postAction = {
        ...(usePrompt
          ? {
              prompt: postPrompt.trim(),
              agentId: postAgentId || null,
              model: postModel,
              effort: postEffort
            }
          : {}),
        ...(useAuto ? { automationId: parsedAutoId } : {})
      }
    }

    const input: ActionInput = {
      id: action.id,
      name: action.name,
      displayName: action.displayName,
      description: description.trim(),
      allowedOrigins,
      steps: steps.map((step) =>
        step.kind === 'extract' && step.columns
          ? {
              ...step,
              columns: step.columns
                .map((c) => ({
                  key: c.key.trim(),
                  ...(c.selector?.trim() ? { selector: c.selector.trim() } : {}),
                  ...(c.attribute?.trim() ? { attribute: c.attribute.trim() } : {})
                }))
                .filter((c) => c.key)
            }
          : step.kind === 'file_input'
            ? { ...step, paths: step.paths.map((path) => path.trim()).filter(Boolean) }
            : step
      ),
      mode,
      agentId: agentId || null,
      model,
      effort,
      postAction
    }

    setBusy(true)
    setError('')
    try {
      await browser.actionSave(input)
      await onSaved()
      onCancel()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      aria-label={`액션 편집기 ${action.displayName}`}
      className="grid gap-4 border-t border-border bg-muted/20 p-4 text-xs"
    >
      <div className="grid grid-cols-2 gap-3">
        <Field label="설명">
          <Input
            aria-label="편집 설명"
            value={description}
            maxLength={500}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>
        <Field label="실행 모드">
          <select
            aria-label="편집 실행 모드"
            className={SELECT_CLS}
            value={mode}
            onChange={(e) => setMode(e.target.value as ExecutionMode)}
          >
            <option value="hybrid">hybrid (결정론 + 실패 시 자가복구)</option>
            <option value="deterministic">deterministic ($0 LLM 순수 결정론)</option>
            <option value="agent">agent (Agent 절차 가이드)</option>
          </select>
        </Field>
      </div>

      <Field label="허용 Origin" hint="줄바꿈으로 여러 Origin 입력 (예: https://example.com)">
        <Textarea
          rows={2}
          aria-label="편집 허용 Origin"
          className="font-mono text-xs"
          spellCheck={false}
          value={originsText}
          onChange={(e) => setOriginsText(e.target.value)}
        />
      </Field>

      <div className="grid gap-2 border-t border-border pt-3">
        <span className="font-medium text-foreground">연결 Agent · Model · Reasoning Effort</span>
        <div className="grid gap-2">
          <select
            aria-label="편집 연결 Agent"
            className={SELECT_CLS}
            value={agentId}
            onChange={(e) => {
              setAgentId(e.target.value)
              setModel(null)
              setEffort(null)
            }}
          >
            <option value="">기본 Agent 상속 (agent_defaults 사용)</option>
            {defaults.all.map((a) => (
              <option key={a.agentId} value={a.agentId}>
                {a.name}
              </option>
            ))}
          </select>
          {agentId ? (
            <ModelEffort
              key={agentId}
              name="Action"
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
          ) : (
            <p className="text-2xs text-muted-foreground">
              Agent를 선택하면 Action별 Model·Effort 오버라이드를 설정할 수 있습니다. 미선택 시 설정의 기본값을 상속합니다.
            </p>
          )}
        </div>
      </div>

      <div className="grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-foreground">스텝 상세 ({steps.length})</span>
          <div className="flex items-center gap-1.5">
            <select
              aria-label="추가할 스텝 종류"
              className={SELECT_CLS}
              value={addKind}
              onChange={(e) => setAddKind(e.target.value as StepKind)}
            >
              {STEP_KINDS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => setSteps((prev) => [...prev, defaultStep(addKind, firstOrigin, vaultEntries[0])])}
            >
              <Plus className="size-3" />
              스텝 추가
            </Button>
          </div>
        </div>
        <ol className="grid gap-2">
          {steps.map((step, index) => (
            <StepRowEditor
              key={index}
              index={index}
              total={steps.length}
              step={step}
              vaultEntries={vaultEntries}
              defaultOrigin={firstOrigin}
              onChange={(next) => setSteps((prev) => prev.map((s, i) => (i === index ? next : s)))}
              onMove={(delta) => moveStep(index, delta)}
              onRemove={() => setSteps((prev) => prev.filter((_, i) => i !== index))}
            />
          ))}
        </ol>
      </div>

      <div className="grid gap-2 border-t border-border pt-3">
        <span className="font-medium text-foreground">후속 동작 (Post-Action)</span>
        <select
          aria-label="후속 동작 방식"
          className={SELECT_CLS}
          value={postMode}
          onChange={(e) => setPostMode(e.target.value as PostMode)}
        >
          <option value="none">없음 (none)</option>
          <option value="agent_prompt">Agent 프롬프트 전달 (agent_prompt)</option>
          <option value="automation">후속 자동화 실행 (automation)</option>
          <option value="both">Agent 프롬프트 + 후속 자동화</option>
        </select>

        {(postMode === 'agent_prompt' || postMode === 'both') && (
          <div className="grid gap-2">
            <Field label="후속 프롬프트 템플릿" hint="{{outputs}} 위치에 untrusted_web_content로 감싼 추출값이 삽입됩니다.">
              <Textarea
                rows={3}
                aria-label="후속 프롬프트"
                placeholder={'추출된 데이터를 표로 요약해 주세요.\n\n{{outputs}}'}
                value={postPrompt}
                onChange={(e) => setPostPrompt(e.target.value)}
              />
            </Field>
            <select
              aria-label="후속 연결 Agent"
              className={SELECT_CLS}
              value={postAgentId}
              onChange={(e) => {
                setPostAgentId(e.target.value)
                setPostModel(null)
                setPostEffort(null)
              }}
            >
              <option value="">액션 연결 Agent와 동일</option>
              {defaults.all.map((a) => (
                <option key={a.agentId} value={a.agentId}>
                  {a.name}
                </option>
              ))}
            </select>
            {(postAgentId || agentId) && (
              <ModelEffort
                key={postAgentId || agentId}
                name="PostAction"
                agentId={postAgentId || agentId}
                bot={null}
                settings={postAgentSettings}
                value={{ model: postModel, effort: postEffort }}
                inherited={{
                  model: postAgentId ? postAgentSettings?.model : (model ?? postAgentSettings?.model),
                  effort: postAgentId ? postAgentSettings?.effort : (effort ?? postAgentSettings?.effort)
                }}
                save={async (next) => {
                  setPostModel(next.model)
                  setPostEffort(next.effort)
                }}
              />
            )}
          </div>
        )}

        {(postMode === 'automation' || postMode === 'both') && (
          <div className="grid grid-cols-2 gap-2">
            <Field label="후속 자동화 선택">
              <select
                aria-label="후속 자동화 선택"
                className={SELECT_CLS}
                value={automations.some((a) => String(a.id) === postAutomationId) ? postAutomationId : ''}
                onChange={(e) => setPostAutomationId(e.target.value)}
              >
                <option value="">직접 ID 입력 또는 선택</option>
                {automations.map((a) => (
                  <option key={a.id} value={String(a.id)}>
                    #{a.id} · {a.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="자동화 ID">
              <Input
                type="number"
                min={1}
                aria-label="후속 자동화 ID"
                value={postAutomationId}
                onChange={(e) => setPostAutomationId(e.target.value)}
              />
            </Field>
          </div>
        )}
      </div>

      {error && (
        <p role="alert" className="break-words text-destructive">
          {error}
        </p>
      )}

      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
          닫기
        </Button>
        <Button type="button" size="sm" disabled={busy} onClick={() => void save()}>
          {busy ? '저장 중…' : '변경 사항 저장'}
        </Button>
      </div>
    </div>
  )
}

export function BrowserActionSettings({ vaultEntries }: { vaultEntries: VaultEntryMeta[] }) {
  const actions = useLoad('browser-actions', () => browser.actionsList())
  const defaults = useAgentSettings()
  const automations = useLoad('browser-action-automations', () =>
    call<AutomationSummary[]>('automation_action', { action: 'list', input: {} }).catch(() => [])
  )

  useEffect(() => browser.onActionsChanged(() => { void actions.reload() }), [actions.reload])

  const [query, setQuery] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [recoveryId, setRecoveryId] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<BrowserAction | null>(null)
  const [deleting, setDeleting] = useState<BrowserAction | null>(null)
  const [exporting, setExporting] = useState<{ action: BrowserAction; json: string } | null>(null)
  const [importing, setImporting] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const copyTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(copyTimer.current), [])
  const [busyId, setBusyId] = useState<string | null>(null)
  const [runs, setRuns] = useState<Record<string, { running: boolean; result?: ActionRunResult; error?: string }>>({})

  const list = useMemo(() => (Array.isArray(actions.data) ? actions.data : []), [actions.data])
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return list
    return list.filter((a) =>
      [a.displayName, a.name, a.description, ...a.allowedOrigins].some((v) => v.toLowerCase().includes(q))
    )
  }, [list, query])

  const automationList = Array.isArray(automations.data) ? automations.data : []

  const agentSummary = (action: BrowserAction): string => {
    if (!action.agentId) {
      return action.model || action.effort
        ? `기본 Agent 상속 · 오버라이드 (${[action.model, action.effort].filter(Boolean).join(' / ')})`
        : '기본 Agent 상속 (agent_defaults)'
    }
    const base = defaults.of(action.agentId)
    const label = base?.name ?? action.agentId
    const effectiveModel = action.model ?? base?.model ?? '프로바이더 기본'
    const effectiveEffort = base?.supportsEffort === false ? null : (action.effort ?? base?.effort)
    const overridden = action.model != null || action.effort != null
    return `${label} · ${effectiveModel}${effectiveEffort ? ` / ${effectiveEffort}` : ''} (${overridden ? '오버라이드' : '기본값 상속'})`
  }

  /** Follows a run to its next stop. A request that failed leaves the last stop, and so the ways on from it. */
  const follow = async (actionId: string, work: () => Promise<ActionRunResult>) => {
    setRuns((prev) => ({ ...prev, [actionId]: { ...prev[actionId], running: true, error: undefined } }))
    try {
      const result = await work()
      setRuns((prev) => ({ ...prev, [actionId]: { running: false, result } }))
      await actions.reload()
    } catch (e) {
      log('warn', 'browser_action_test_failed', { action: actionId, reason: errorText(e) })
      setRuns((prev) => ({ ...prev, [actionId]: { ...prev[actionId], running: false, error: errorText(e) } }))
    }
  }

  const runTest = async (action: BrowserAction) => {
    setRuns(({ [action.id]: _, ...rest }) => rest)
    await follow(action.id, () => browser.actionRun(action.id))
  }

  const resumeTest = async (actionId: string, runId: string, skip?: boolean) =>
    follow(actionId, () => browser.actionResume(runId, skip))

  const cancelTest = async (actionId: string) => {
    try {
      await browser.actionCancel()
      // A run that is still going tells its own end.
      setRuns((prev) => prev[actionId]?.running ? prev : ({
        ...prev,
        [actionId]: {
          running: false,
          result: prev[actionId]?.result ? { ...prev[actionId].result!, status: 'cancelled' } : undefined
        }
      }))
    } catch (e) {
      report(t('Cancel browser action'), e)
    }
  }

  return (
    <Group
      title="브라우저 자동화 (Action List)"
      hint="녹화된 브라우저 액션을 관리하고 @브라우저스킬, CLI, 후속 자동화와 연동합니다."
      action={
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="outline" onClick={() => setImporting(true)}>
            <Upload className="size-3.5" />
            JSON 가져오기
          </Button>
          <IconButton label="액션 목록 새로고침" onClick={() => void actions.reload()}>
            <RefreshCw />
          </IconButton>
        </div>
      }
    >
      <div className="flex items-center gap-2 py-3">
        <Search className="size-3.5 shrink-0 text-muted-foreground" />
        <Input
          density="compact"
          aria-label="브라우저 액션 검색"
          placeholder="이름, @슬러그, 설명, Origin으로 검색…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <Badge variant="compactMuted" className="tabular-nums">
          {filtered.length}/{list.length}
        </Badge>
      </div>

      {actions.error && (
        <div className="py-3">
          <ErrorNote retry={actions.reload}>{actions.error}</ErrorNote>
        </div>
      )}

      {!actions.error && filtered.length === 0 && (
        <div className="py-6 text-center text-xs text-muted-foreground">
          {list.length === 0
            ? '녹화된 브라우저 액션이 없습니다. 사이드카 :browser 툴바에서 [녹화 시작]으로 새 액션을 기록하거나 JSON을 가져오세요.'
            : '검색 조건과 일치하는 브라우저 액션이 없습니다.'}
        </div>
      )}

      {filtered.map((action) => {
        const extractCount = action.steps.filter((s) => s.kind === 'extract').length
        const isEditing = editingId === action.id
        const run = runs[action.id]
        const cli = cliCommandFor(action.name)
        const busy = busyId === action.id || !!run?.running

        return (
          <div key={action.id} className="grid">
            <div className="grid gap-2 py-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-medium text-foreground">{action.displayName}</span>
                    <Badge variant="compactMuted" className="font-mono">
                      @{action.name}
                    </Badge>
                    <Badge variant="secondary">{action.mode}</Badge>
                    <Badge variant="compactMuted" className="tabular-nums">
                      {t`${action.steps.length} steps`}
                    </Badge>
                    {extractCount > 0 && (
                      <Badge variant="compactMuted" className="tabular-nums">
                        추출 {extractCount}
                      </Badge>
                    )}
                    {action.lastRun && (
                      <Badge
                        variant={action.lastRun.status === 'completed' ? 'compactMuted' : 'destructive'}
                        title={`최근 실행: ${new Date(action.lastRun.ranAt).toLocaleString()}`}
                      >
                        {action.lastRun.status}
                      </Badge>
                    )}
                  </div>
                  {action.description && (
                    <p className="mt-0.5 text-xs break-words text-muted-foreground">{action.description}</p>
                  )}
                  <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-2xs text-muted-foreground">
                    <span>Origin: {action.allowedOrigins.join(', ')}</span>
                    <span>{t`Agent: ${agentSummary(action)}`}</span>
                    {action.lastRun && (
                      <span>최근 실행: {new Date(action.lastRun.ranAt).toLocaleString()}</span>
                    )}
                  </div>
                  <div className="mt-1 flex items-center gap-1.5 font-mono text-2xs text-muted-foreground">
                    <code className="truncate select-text">{cli}</code>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1">
                  <Button
                    size="xs"
                    disabled={busy}
                    aria-label={`테스트 실행 ${action.displayName}`}
                    onClick={() => void runTest(action)}
                  >
                    {run?.running ? <LoadingSpinner /> : <Play className="size-3" />}
                    테스트 실행
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    aria-label={`CLI 복사 ${action.displayName}`}
                    onClick={() =>
                      void copyText(cli).then((ok) => {
                        if (ok) {
                          setCopiedId(action.id)
                          window.clearTimeout(copyTimer.current)
                          copyTimer.current = window.setTimeout(() => setCopiedId((prev) => (prev === action.id ? null : prev)), 2000)
                        }
                      })
                    }
                  >
                    {copiedId === action.id ? <Check className="size-3" /> : <Copy className="size-3" />}
                    {copiedId === action.id ? '복사됨' : 'CLI 복사'}
                  </Button>
                  <Button
                    size="xs"
                    variant={isEditing ? 'secondary' : 'outline'}
                    aria-label={`편집 ${action.displayName}`}
                    aria-expanded={isEditing}
                    onClick={() => {
                      setEditingId(isEditing ? null : action.id)
                      setRecoveryId(null)
                    }}
                  >
                    편집
                  </Button>
                  {/* A change to the recording starts the editor over, so not both at once. */}
                  <Button
                    size="xs"
                    variant={recoveryId === action.id ? 'secondary' : 'outline'}
                    aria-label={`보강·가이드 ${action.displayName}`}
                    aria-expanded={recoveryId === action.id}
                    disabled={isEditing}
                    onClick={() => setRecoveryId(recoveryId === action.id ? null : action.id)}
                  >
                    보강·가이드
                  </Button>
                  <IconButton
                    label={`이름 변경 ${action.displayName}`}
                    disabled={busy}
                    onClick={() => setRenaming(action)}
                  >
                    <Pencil />
                  </IconButton>
                  <IconButton
                    label={`복제 ${action.displayName}`}
                    disabled={busy}
                    onClick={() => {
                      setBusyId(action.id)
                      void browser
                        .actionDuplicate(action.id)
                        .then(actions.reload)
                        .catch((e) => report(t('Duplicate browser action'), e))
                        .finally(() => setBusyId(null))
                    }}
                  >
                    <Copy />
                  </IconButton>
                  <IconButton
                    label={`내보내기 ${action.displayName}`}
                    disabled={busy}
                    onClick={() => {
                      setBusyId(action.id)
                      void browser
                        .actionExport(action.id)
                        .then((json) => setExporting({ action, json }))
                        .catch((e) => report(t('Export browser action'), e))
                        .finally(() => setBusyId(null))
                    }}
                  >
                    <Download />
                  </IconButton>
                  <IconButton
                    label={`삭제 ${action.displayName}`}
                    disabled={busy}
                    onClick={() => setDeleting(action)}
                  >
                    <Trash2 />
                  </IconButton>
                </div>
              </div>

              {action.pendingRecoveryPatch && !isEditing && action.pendingRecoveryPatch.runId !== run?.result?.runId && (
                <PendingPatch key={action.pendingRecoveryPatch.id} actionId={action.id} patch={action.pendingRecoveryPatch} onDone={actions.reload} />
              )}

              {run && (
                <div
                  aria-label={`테스트 실행 결과 ${action.displayName}`}
                  className="grid gap-1.5 rounded-lg bg-muted/50 p-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    {run.running ? <LoadingSpinner /> : null}
                    <strong className="text-foreground">
                      {run.running
                        ? '테스트 실행 중…'
                        : run.result
                          ? `실행 결과: ${run.result.status}`
                          : '실행 오류'}
                    </strong>
                    {run.result && (
                      <>
                        <Badge variant="compactMuted">{run.result.mode}</Badge>
                        <Badge variant="compactMuted" className="tabular-nums">
                          {t`${run.result.completedSteps}/${run.result.stepCount} steps`}
                        </Badge>
                        <Badge variant="compactMuted" className="tabular-nums">
                          {run.result.durationMs}ms
                        </Badge>
                        {run.result.healedSteps > 0 && (
                          <Badge variant="secondary" className="tabular-nums">자가복구 {run.result.healedSteps}</Badge>
                        )}
                        {run.result.reason && (
                          <Badge variant="compactMuted" className="font-mono">
                            {run.result.reason}
                          </Badge>
                        )}
                      </>
                    )}
                    {run.running && (
                      <Button size="xs" variant="ghost" className="ml-auto" aria-label={`실행 중단 ${action.displayName}`} onClick={() => void cancelTest(action.id)}>
                        <Square className="size-3" />
                        실행 중단
                      </Button>
                    )}
                    {run.result?.status === 'failed' && run.result.resumable && (
                      <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
                        <ResumeChoices busy={run.running} onResume={(mode) => void follow(action.id, () => browser.actionResume(run.result!.runId, { mode }))} />
                      </div>
                    )}
                    {run.result?.status === 'takeover_required' && run.result.reason === DESKTOP_CONFIRMATION && (
                      <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
                        <DesktopConfirm busy={run.running} onResume={(mode) => void follow(action.id, () => browser.actionResume(run.result!.runId, { mode }))}
                          onStop={() => void cancelTest(action.id)} />
                      </div>
                    )}
                    {run.result?.status === 'takeover_required' && run.result.reason !== DESKTOP_CONFIRMATION && run.result.runId && (
                      <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
                        <Button
                          size="xs"
                          disabled={run.running}
                          onClick={() => void resumeTest(action.id, run.result!.runId)}
                        >
                          <Play className="size-3" />
                          재개
                        </Button>
                        <AiResumeButton busy={run.running} onClick={() => void follow(action.id, () => browser.actionResume(run.result!.runId, { mode: 'ai_resume' }))} />
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={run.running}
                          onClick={() => void resumeTest(action.id, run.result!.runId, true)}
                        >
                          <SkipForward className="size-3" />
                          건너뛰고 계속
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={run.running}
                          onClick={() => void resumeTest(action.id, run.result!.runId, false)}
                        >
                          다시 시도
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={run.running}
                          onClick={() => void cancelTest(action.id)}
                        >
                          <Square className="size-3" />
                          중단
                        </Button>
                      </div>
                    )}
                  </div>
                  {run.result?.status === 'takeover_required' && run.result.stoppedOnVault && <p className="break-words">{VAULT_RESUME}</p>}
                  {(run.error || run.result?.error) && (
                    <p role="alert" className="break-words whitespace-pre-wrap text-destructive">
                      {run.error || run.result?.error}
                    </p>
                  )}
                  {run.result && !run.running && <RunOutcome result={run.result} />}
                  {run.result && (
                    <pre
                      aria-label="추출 결과 JSON"
                      className="scrollbar-sleek max-h-48 overflow-auto rounded-md bg-background p-2 font-mono text-2xs select-text"
                    >
                      {JSON.stringify(run.result.outputs, null, 2)}
                    </pre>
                  )}
                  {run.result?.postAction && (
                    <p className="text-2xs text-muted-foreground">
                      후속 동작:{' '}
                      {run.result.postAction.agent
                        ? t`Agent (${run.result.postAction.agent.status})`
                        : ''}
                      {run.result.postAction.automation
                        ? t` Automation #${run.result.postAction.automation.automationId} (${run.result.postAction.automation.status})`
                        : ''}
                    </p>
                  )}
                </div>
              )}
            </div>

            {recoveryId === action.id && !isEditing && <BrowserActionRecovery action={action} onChanged={actions.reload} />}

            {isEditing && (
              <ActionEditorPanel
                key={action.id + ':' + action.updatedAt}
                action={action}
                vaultEntries={vaultEntries}
                automations={automationList}
                defaults={defaults}
                onCancel={() => setEditingId(null)}
                onSaved={actions.reload}
              />
            )}
          </div>
        )
      })}

      {renaming && (
        <RenameActionDialog
          action={renaming}
          onClose={() => setRenaming(null)}
          onSaved={actions.reload}
        />
      )}

      {deleting && (
        <FormDialog
          title={`삭제 · ${deleting.displayName}?`}
          description="이 브라우저 액션과 연결된 @브라우저스킬이 삭제됩니다. Vault 자격증명은 유지됩니다."
          submit="삭제"
          destructive
          onClose={() => setDeleting(null)}
          onSubmit={() => {
            const target = deleting
            setDeleting(null)
            if (editingId === target.id) setEditingId(null)
            void browser
              .actionDelete(target.id)
              .then(actions.reload)
              .catch((e) => report(t('Delete browser action'), e))
          }}
        />
      )}

      {exporting && (
        <ExportActionDialog
          action={exporting.action}
          json={exporting.json}
          onClose={() => setExporting(null)}
        />
      )}

      {importing && (
        <ImportActionDialog
          onClose={() => setImporting(false)}
          onImported={actions.reload}
        />
      )}
    </Group>
  )
}
