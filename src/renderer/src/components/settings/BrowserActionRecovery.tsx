import { useState } from 'react'
import { Pencil, Plus, Trash2, Undo2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { browser, type BrowserAction, type RecoveryMode, type TroubleshootingEntry } from '@/lib/browser'
import { useLoad } from '@/lib/use-load'
import { t } from '@/lib/i18n'
import { Field, FormDialog, IconButton } from '../shell/common'
import { GuideText, useTask } from '../sidecar/SidecarBrowserRun'

const NO_SECRETS = '비밀번호·토큰·인증 코드는 적지 마세요. 가이드는 AI에게 그대로 전달됩니다.'
const FIELDS = [
  { key: 'symptom', label: '증상' },
  { key: 'cause', label: '원인' },
  { key: 'resolution', label: '해결 조치' },
  { key: 'guidance', label: '실행 주의' }
] as const

function GuideDialog({ entry, onSave, onClose }: {
  entry: TroubleshootingEntry
  onSave: (next: TroubleshootingEntry) => Promise<unknown>
  onClose: () => void
}) {
  const [draft, setDraft] = useState(entry)
  const { busy, error, run } = useTask('browser_guide_save_failed')
  const submit = async () => {
    const next = { ...draft }
    for (const { key } of FIELDS) next[key] = draft[key].trim()
    if (await run(() => onSave(next))) onClose()
  }
  return (
    <FormDialog title={entry.symptom ? '가이드 항목 수정' : '가이드 항목 추가'} description={NO_SECRETS} submit="가이드 저장" busy={busy} error={error}
      disabled={FIELDS.some(({ key }) => !draft[key].trim())} onSubmit={() => void submit()} onClose={onClose}>
      {FIELDS.map(({ key, label }) => (
        <Field key={key} label={label}>
          {key === 'symptom'
            ? <Input autoFocus maxLength={500} value={draft[key]} onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} />
            : <Textarea rows={2} maxLength={500} value={draft[key]} onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} />}
        </Field>
      ))}
    </FormDialog>
  )
}

/** How a recording learns from AI help: the mode, what it learned, and the way back. */
export function BrowserActionRecovery({ action, onChanged }: { action: BrowserAction; onChanged: () => Promise<void> }) {
  const versions = useLoad(`browser-action-versions-${action.id}/${action.version}/${action.updatedAt}`, () => browser.actionVersions(action.id))
  const [editing, setEditing] = useState<TroubleshootingEntry | null>(null)
  const { busy, error, run } = useTask('browser_action_recovery_failed')
  const guide = action.troubleshootingGuide ?? []
  const saveGuide = (next: TroubleshootingEntry[]) => browser.actionUpdateGuide(action.id, next).then(onChanged)

  return (
    <div aria-label={`보강 설정 ${action.displayName}`} className="grid gap-4 border-t border-border bg-muted/20 p-4 text-xs">
      <Field label="AI 이어가기 후 회귀 보강">
        <select
          aria-label={`회귀 보강 모드 ${action.displayName}`}
          className="h-7 min-w-0 rounded-md border border-input bg-background px-2 text-xs outline-none focus-visible:border-ring"
          value={action.recoveryMode ?? 'auto'}
          disabled={busy}
          onChange={(e) => {
            const mode = e.target.value as RecoveryMode
            void run(() => browser.actionSetRecoveryMode(action.id, mode).then(onChanged))
          }}
        >
          <option value="auto">안전 패치 자동 회귀 보강 (기본 ON, 1클릭 롤백 지원)</option>
          <option value="manual">제안 검토 후 수동 적용</option>
        </select>
      </Field>
      {error && <p role="alert" className="break-words text-destructive">{error}</p>}

      <section aria-label="트러블슈팅 가이드" className="grid gap-2 border-t border-border pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-foreground tabular-nums">트러블슈팅 가이드 ({guide.length})</span>
          <Button size="xs" variant="outline" disabled={busy}
            onClick={() => setEditing({ id: '', symptom: '', cause: '', resolution: '', guidance: '', updatedAt: 0 })}>
            <Plus className="size-3" />
            가이드 추가
          </Button>
        </div>
        <p className="text-muted-foreground">{NO_SECRETS}</p>
        {guide.map((entry, index) => (
          <div key={entry.id || index} className="flex items-start gap-1 rounded-lg bg-muted/50 p-2.5">
            <div className="grid min-w-0 flex-1 gap-1">
              <GuideText entry={entry} />
              <time className="text-2xs text-muted-foreground tabular-nums" dateTime={new Date(entry.updatedAt).toISOString()}>
                {new Date(entry.updatedAt).toLocaleString()} 갱신
              </time>
            </div>
            <IconButton label={`가이드 수정 ${entry.symptom}`} disabled={busy} onClick={() => setEditing(entry)}><Pencil /></IconButton>
            <IconButton label={`가이드 삭제 ${entry.symptom}`} disabled={busy}
              onClick={() => void run(() => saveGuide(guide.filter((other) => other !== entry)))}><Trash2 /></IconButton>
          </div>
        ))}
      </section>

      <section aria-label="버전 백업" className="grid gap-2 border-t border-border pt-3">
        <span className="font-medium text-foreground tabular-nums">버전 백업 (현재 v{action.version ?? 1})</span>
        {versions.error && <p role="alert" className="break-words text-destructive">{versions.error}</p>}
        {versions.data?.length === 0 && <p className="text-muted-foreground">아직 백업이 없습니다. 스텝이 바뀔 때마다 이전 버전이 여기에 남습니다.</p>}
        <ul className="scrollbar-sleek grid max-h-48 gap-1 overflow-y-auto">
          {versions.data?.map((version) => (
            <li key={version.versionId} className="flex flex-wrap items-center gap-1.5">
              <Badge variant="compactMuted" className="tabular-nums">v{version.version}</Badge>
              <span className="min-w-0 flex-1 basis-40 break-words tabular-nums">
                {t`${new Date(version.createdAt).toLocaleString()} · ${version.steps.length} steps · ${version.reason}`}
              </span>
              <Button size="xs" variant="outline" disabled={busy} aria-label={`이 버전으로 되돌리기 v${version.version}`}
                onClick={() => void run(() => browser.actionRollback(action.id, version.versionId).then(onChanged))}>
                <Undo2 className="size-3" />
                이 버전으로 되돌리기
              </Button>
            </li>
          ))}
        </ul>
      </section>

      {editing && <GuideDialog entry={editing} onClose={() => setEditing(null)}
        onSave={(next) => saveGuide(editing.id
          ? guide.map((other) => (other.id === editing.id ? { ...next, updatedAt: Date.now() } : other))
          : [...guide, next])} />}
    </div>
  )
}
