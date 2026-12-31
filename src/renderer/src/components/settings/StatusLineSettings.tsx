import { useEffect, useState } from 'react'
import { AnsiText } from '@/lib/ansi'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { joinArgs, splitArgs } from '@/lib/format'
import { errorText, type StatusLineConfig, type StatusLineState } from '@/lib/ipc'
import { local } from '@/lib/local'
import { isUsable, loadStatusLine, runStatusLine, setStatusLine } from '@/lib/status-line'
import { MIN_STATUS_LINE_POLL, pollSeconds, updateSettings, useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { ErrorNote, Field } from '../shell/common'
import { Group, Row } from './rows'

const plain = { spellCheck: false, autoCapitalize: 'off', autoCorrect: 'off' } as const
const EMPTY: StatusLineConfig = { command: '', shell: 'system', args: [], timeoutMs: 3000 }

function LastRun() {
  const run = useApp((state) => state.statusLineRun)
  if (!run) {
    return null
  }
  const facts = [
    [t('Exit code'), run.exitCode ?? 'none'],
    [t('Time'), `${run.durationMs} ms`],
    [t('Timed out'), run.timedOut ? 'yes' : 'no'],
    [t('Output cut off'), run.truncated ? 'yes' : 'no']
  ]
  return (
    <div className="grid gap-3 py-3 text-xs">
      <section aria-label={t('Preview')} className="min-w-0 rounded-md border border-border bg-shell-frame px-3 py-1 text-2xs leading-4 text-muted-foreground">
        {run.stdout.trim() ? <AnsiText text={run.stdout} /> : t('The command printed nothing.')}
      </section>
      <section aria-label={t('Diagnostics')} className="grid gap-2">
        {isUsable(run) ? null : <p className="text-status-warning-text">{t('This run failed or printed nothing, so the default status bar shows.')}</p>}
        <dl className="flex flex-wrap gap-x-4 gap-y-1">
          {facts.map(([name, value]) => (
            <div key={name} className="flex gap-1.5"><dt className="text-muted-foreground">{name}</dt><dd className="tabular-nums">{value}</dd></div>
          ))}
        </dl>
        {run.error ? <p role="alert" className="break-words text-destructive select-text">{run.error}</p> : null}
        {run.stderr ? (
          <pre aria-label={t('Standard error')} className="scrollbar-sleek max-h-40 overflow-auto rounded-md bg-muted p-2 font-mono text-2xs break-all whitespace-pre-wrap select-text">{run.stderr}</pre>
        ) : null}
      </section>
    </div>
  )
}

function Command({ saved }: { saved: StatusLineState | null }) {
  const initial = saved?.config ?? EMPTY
  const [command, setCommand] = useState(initial.command)
  const [shell, setShell] = useState(initial.shell)
  const [args, setArgs] = useState(joinArgs(initial.args))
  const [timeoutMs, setTimeoutMs] = useState(String(initial.timeoutMs))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const reruns = command !== initial.command || shell !== initial.shell || (shell === 'direct' && args !== joinArgs(initial.args))
  const dirty = reruns || timeoutMs !== String(initial.timeoutMs)
  const approved = saved?.approved === true && !reruns
  const act = async (work: () => Promise<unknown>): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await work()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const save = async (): Promise<void> =>
    setStatusLine(await local.statusLine.save({ command, shell, args: shell === 'direct' ? splitArgs(args) : [], timeoutMs: Number(timeoutMs) }))
  return (
    <>
      <form className="grid gap-4 py-4" onSubmit={(event) => {
        event.preventDefault()
        void act(save)
      }}>
        <Field label={t('Command')} hint={t('It gets JSON about the chat on standard input, with the field names of Claude Code. Its first two lines become the status bar.')}>
          <Textarea rows={2} value={command} onChange={(e) => setCommand(e.target.value)} placeholder="~/.claude/statusline.sh" className="font-mono text-xs md:text-xs" {...plain} />
        </Field>
        <div className="flex flex-wrap gap-4">
          <Field label={t('Run with')}>
            <select value={shell} onChange={(e) => setShell(e.target.value as typeof shell)} className="h-9 rounded-md border bg-background px-2 text-xs">
              <option value="system">{t('System shell')}</option>
              <option value="powershell">PowerShell</option>
              <option value="direct">{t('No shell, a program by its absolute path')}</option>
            </select>
          </Field>
          <Field label={t('Timeout (ms)')}>
            <Input type="number" min={100} max={10000} value={timeoutMs} onChange={(e) => setTimeoutMs(e.target.value)} className="w-28" />
          </Field>
        </div>
        {shell === 'direct' ? (
          <Field label={t('Arguments')}>
            <Input value={args} onChange={(e) => setArgs(e.target.value)} className="font-mono text-xs" {...plain} />
          </Field>
        ) : null}
        {error ? <ErrorNote>{error}</ErrorNote> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" disabled={busy || !saved?.config}
            onClick={() => void act(async () => setStatusLine(await local.statusLine.clear()))}>
            {t('Remove command')}
          </Button>
          <Button type="submit" size="sm" disabled={busy || !dirty || !command.trim()}>{t('Save command')}</Button>
        </div>
      </form>
      {saved?.config ? (
        <>
          <Row label={t('Approval')} hint={reruns ? t('Save the change, then approve the new command.') : <code>SHA-256 {saved.sha256}</code>}>
            <Badge variant="compactMuted">{approved ? t('Approved') : t('Not approved')}</Badge>
            {approved ? null : (
              <Button size="sm" disabled={busy || dirty}
                onClick={() => void act(async () => setStatusLine(await local.statusLine.approve(saved.sha256!)))}>
                {t('Approve this command')}
              </Button>
            )}
          </Row>
          <Row label={t('Test')} hint={t('Runs the approved command now, as the status bar does.')}>
            <Button size="sm" variant="outline" disabled={busy || dirty || !approved} onClick={() => void act(runStatusLine)}>
              {busy ? t('Running…') : t('Run now')}
            </Button>
          </Row>
          {approved ? <LastRun /> : null}
        </>
      ) : null}
    </>
  )
}

export function StatusLineSettings() {
  const { statusBar, statusLinePoll, showPrefillTps, showDecodeTps, showCacheHit } = useApp((state) => state.settings)
  const saved = useApp((state) => state.statusLine)
  // The command line can change it too.
  useEffect(() => void loadStatusLine(), [])
  return (
    <>
      <Group title={t('Status bar')}>
        <Row label={t('Show the status bar')} hint={t('Agent and model, context, cost, branch or bot, and whether a fallback answered')}>
          <Switch aria-label={t('Show the status bar')} checked={statusBar} onCheckedChange={(on) => updateSettings({ statusBar: on })} />
        </Row>
        <Row label="Prefill TPS" hint="프롬프트 처리 속도 (Pre). ~ 표시는 첫 토큰까지의 시간으로 계산한 추정치입니다.">
          <Switch aria-label="Prefill TPS" checked={showPrefillTps} onCheckedChange={(on) => updateSettings({ showPrefillTps: on })} />
        </Row>
        <Row label="Decode TPS" hint="답변 생성 속도 (Dec)">
          <Switch aria-label="Decode TPS" checked={showDecodeTps} onCheckedChange={(on) => updateSettings({ showDecodeTps: on })} />
        </Row>
        <Row label="Cache Hit" hint="캐시에서 읽은 토큰 수와 비율 (Cache)">
          <Switch aria-label="Cache Hit" checked={showCacheHit} onCheckedChange={(on) => updateSettings({ showCacheHit: on })} />
        </Row>
      </Group>
      <Group title={t('Custom status line')}
        hint={t('A command of yours that prints the status bar. It runs with your rights, only after you approve exactly this text, and never comes from a repository.')}>
        <Command key={JSON.stringify(saved?.config)} saved={saved} />
        <Row label={t('Also run every (seconds)')} hint={t`It runs after replies and when you switch chats. 0 adds no timer; the shortest is ${MIN_STATUS_LINE_POLL} s. The timer rests while the window is in the background.`}>
          <Input type="number" min={0} max={3600} aria-label={t('Also run every (seconds)')} defaultValue={statusLinePoll} className="h-7 w-20"
            onBlur={(event) => {
              const seconds = pollSeconds(event.target.valueAsNumber)
              event.target.value = String(seconds)
              updateSettings({ statusLinePoll: seconds })
            }} />
        </Row>
      </Group>
    </>
  )
}
