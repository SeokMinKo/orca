import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import type { DiffLine } from '@/lib/diff'
import { call, errorText, report, type AccessMode, type Thread } from '@/lib/ipc'
import { isPrimaryMod } from '@/lib/keyboard/shortcut-platform'
import { local } from '@/lib/local'
import { useLoad } from '@/lib/use-load'
import { goTo, preferredAgent, useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { FullAccessBadge, useModeChoice } from '../chat/AgentPicker'
import { ErrorNote, FormDialog } from '../shell/common'

export type ReviewNote = {
  id: number; path: string; side: string; line_start: number; line_end?: number; snippet: string; body: string; status: string
}
export type CommentAt = (path: string, line: DiffLine, hunk?: string) => void

export const linesOf = ({ side, line_start: from, line_end: to }: Partial<ReviewNote>): string =>
  `${side} ${from}${to && to !== from ? `–${to}` : ''}`

export function useReview(workspace: string) {
  const [edit, setEdit] = useState<Partial<ReviewNote> | null>(null)
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [mode, setMode] = useState<AccessMode>('ask')
  const { choose, dialog } = useModeChoice(setMode)
  const [error, setError] = useState('')
  const { data, reload, error: loadError } = useLoad('review:' + workspace, () =>
    local.diff(workspace, 'list') as Promise<ReviewNote[]>)
  const notes = data ?? []
  const count = notes.filter((n) => n.status === 'open').length
  const change = (note: Partial<ReviewNote>) => {
    setEdit(note)
    setBody(note.body ?? '')
    setError('')
  }
  const at: CommentAt = (path, line, hunk) => {
    const number = line.newLine ?? line.oldLine
    if (number) change({ path, side: line.newLine ? 'new' : 'old', line_start: number, snippet: hunk ?? line.text })
  }
  /** Several lines of one side. */
  const range = (path: string, side: 'old' | 'new', lines: DiffLine[]): void => {
    const numbers = lines.map((line) => (side === 'old' ? line.oldLine : line.newLine)).filter((n) => n !== null)
    if (numbers.length === 0) return
    change({ path, side, line_start: Math.min(...numbers), line_end: Math.max(...numbers), snippet: lines.map((line) => line.text).join('\n') })
  }
  const save = async (action: 'update' | 'resolve' | 'reopen' | 'delete' | 'create') => {
    if (!edit || busy) return
    setBusy(true)
    try {
      await local.diff(workspace, action, edit.id ? { id: edit.id, body } :
        { path: edit.path, lineStart: edit.line_start, ...(edit.line_end && edit.line_end !== edit.line_start && { lineEnd: edit.line_end }), side: edit.side, snippet: edit.snippet, body })
      await reload()
      setEdit(null)
    } catch (e) { setError(errorText(e)) } finally { setBusy(false) }
  }
  const send = async () => {
    setBusy(true)
    try {
      const message = await local.diff(workspace, 'prompt')
      if (!message) throw Error(t('No unresolved comments remain'))
      const { settings, agents } = useApp.getState()
      const agent = preferredAgent(agents, settings.agentId)
      if (!agent) throw Error(t('Add an agent in Settings first'))
      const thread = await call<Thread>('thread_create', {
        kind: 'worktree', scope: workspace, agentId: agent.id, mode
      })
      const needsConfirmation = mode === 'ask' && (agent.custom || agent.id === 'gemini')
      if (!needsConfirmation) {
        await call('chat_submit', {
          threadId: thread.id,
          input: { requestId: crypto.randomUUID(), message: String(message), steer: false }
        })
      }
      useApp.setState({
        openChat: { workspace, id: thread.id },
        ...(needsConfirmation ? { ask: { kind: 'worktree', scope: workspace, prompt: String(message) } } : {})
      })
      goTo({ page: 'workspaces', workspace, tab: 'chat' })
      // It was for this one chat.
      if (mode === 'full') setMode('ask')
    } catch (e) { report(t('Could not send review'), e) } finally { setBusy(false) }
  }
  const panel = <>
    {loadError && <ErrorNote retry={reload}>{loadError}</ErrorNote>}
    {!!notes.length && <div className="flex items-start gap-2 border-b px-4 py-2 text-xs">
      <details className="min-w-0 flex-1">
        <summary className="cursor-pointer py-1">{t`${count} open · ${notes.length} comments`}</summary>
        <div className="scrollbar-sleek max-h-48 overflow-auto">
          {notes.map((n) => <button key={n.id} className="block w-full truncate rounded p-1 text-left hover:bg-accent"
            onClick={() => change(n)}>{n.status} · {n.path} · {linesOf(n)} · {n.body}</button>)}
        </div>
      </details>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <select aria-label={t('Review chat mode')} disabled={busy} value={mode}
          className="rounded-md border bg-background px-2 py-1 text-xs"
          onChange={(event) => choose(event.target.value as AccessMode)}>
          <option value="ask">{t('Ask')}</option>
          <option value="edit">{t('Workspace Edit')}</option>
          <option value="read">{t('Read only')}</option>
          <option value="full">{t('Full access')}</option>
        </select>
        {mode === 'full' && <FullAccessBadge />}
        <Button size="xs" variant="outline" disabled={!count || busy} onClick={() => void send()}>
          {t('Send open comments to Agent Chat')}
        </Button>
      </div>
    </div>}
    {dialog}
    {edit && <FormDialog title={`${edit.path} · ${linesOf(edit)}`}
      busy={busy} error={error} disabled={!body.trim()} onClose={() => setEdit(null)}
      submit={edit.id ? t('Save') : t('Add comment')} onSubmit={() => void save(edit.id ? 'update' : 'create')}>
      <pre className="max-h-40 overflow-auto rounded-md bg-muted p-3 text-xs select-text">{edit.snippet}</pre>
      <Textarea aria-label={t('Review comment')} autoFocus rows={3} value={body} onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || !isPrimaryMod(e) || !body.trim()) return
          e.preventDefault()
          void save(edit.id ? 'update' : 'create')
        }} />
      {edit.id && <div className="flex justify-between">
        <Button type="button" disabled={busy} size="sm" variant="outline" onClick={() => void save(edit.status === 'open' ? 'resolve' : 'reopen')}>
          {edit.status === 'open' ? t('Resolve') : t('Reopen')}
        </Button>
        <Button type="button" disabled={busy} size="sm" variant="ghost" className="text-destructive" onClick={() => void save('delete')}>{t('Delete')}</Button>
      </div>}
    </FormDialog>}
  </>
  return { at, range, notes, change, panel }
}
