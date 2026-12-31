import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { Check, Pencil, Sparkles, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { browser } from '@/lib/browser'
import { errorText, log, type UnifiedSkill } from '@/lib/ipc'
import { local, type Context } from '@/lib/local'
import { filterSkills, insertMention, mentionAt, mentions, replaceMention, skillsIn, SOURCES } from '@/lib/skill-mention'
import { useLoad } from '@/lib/use-load'
import { t } from '@/lib/i18n'
import { Floating } from '../shell/Floating'

/** The title and the word after `@` of a recorded skill; its id and what it does stay. */
export function RenameSkill({ skill, onClose, onSaved }: { skill: UnifiedSkill; onClose: () => void; onSaved: (saved: UnifiedSkill) => void }) {
  const [title, setTitle] = useState(skill.displayName)
  const [name, setName] = useState(skill.name)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const save = async (): Promise<void> => {
    if (busy || !title.trim() || !name.trim()) return
    setBusy(true)
    try {
      onSaved(await local.userSkill.rename(skill.id, title.trim(), name.trim()))
    } catch (e) {
      log('warn', 'skill_not_renamed', { id: skill.id, reason: errorText(e) })
      setError(errorText(e))
      setBusy(false)
    }
  }
  const onEnter = (event: KeyboardEvent): void => {
    if (event.key === 'Enter') {
      event.preventDefault()
      void save()
    }
  }
  // No form element: the composer around it is one already.
  return (
    <div role="group" aria-label={t`Rename ${skill.displayName}`} className="grid gap-2 p-2">
      <label className="grid gap-1"><span className="text-muted-foreground">{t('Title')}</span>
        <Input density="compact" autoFocus aria-label={t('Skill title')} value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} onKeyDown={onEnter} />
      </label>
      <label className="grid gap-1"><span className="text-muted-foreground">{t('Name after @')}</span>
        <Input density="compact" aria-label={t('Skill name')} value={name} maxLength={64} spellCheck={false} autoCapitalize="off" autoCorrect="off"
          onChange={(e) => setName(e.target.value)} onKeyDown={onEnter} />
      </label>
      {error && <p role="alert" className="break-words text-destructive">{error}</p>}
      <div className="flex justify-end gap-1">
        <Button type="button" size="xs" variant="ghost" onClick={onClose}>{t('Cancel')}</Button>
        <Button type="button" size="xs" disabled={busy || !title.trim() || !name.trim()} onClick={() => void save()}>{t('Rename')}</Button>
      </div>
    </div>
  )
}

/**
 * The `@` list, the Skills button and the chips of a composer. The message itself holds what is picked: every
 * chip is an `@name` in it, so text, chips and what is sent cannot disagree.
 */
export function useSkills({ context, text, onText, field, locked }: {
  context: Context | null
  text: string
  onText: (text: string) => void
  field: RefObject<HTMLTextAreaElement | null>
  /** Why nothing can be picked now. */
  locked?: string
}): {
  idsIn: (message: string) => string[]
  /** Runs before the composer's own keys; true when the list took the key. */
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean
  /** For every change of the text or the caret. */
  look: (node: HTMLTextAreaElement) => void
  aria: { 'aria-controls'?: string; 'aria-activedescendant'?: string }
  button: ReactNode
  chips: ReactNode
} {
  const key = JSON.stringify(context)
  const list = useLoad('skills:' + key, () => (context ? local.pickSkills(context) : Promise.resolve([])))
  useEffect(() => browser.onActionsChanged(() => { void list.reload() }), [list.reload])
  const all = Array.isArray(list.data) ? list.data : []
  const [chosen, setChosen] = useState<Record<string, string>>({})
  const [mode, setMode] = useState<'word' | 'button' | null>(null)
  const [word, setWord] = useState<{ start: number; query: string } | null>(null)
  const [search, setSearch] = useState('')
  const [active, setActive] = useState(0)
  const [renaming, setRenaming] = useState<UnifiedSkill | null>(null)
  useEffect(() => {
    if (locked && mode) {
      setMode(null)
      setRenaming(null)
      setSearch('')
    }
  }, [locked, mode])
  const caret = useRef<number | null>(null)
  const dismissed = useRef<number | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const id = useId()
  const found = mode ? filterSkills(all, mode === 'word' ? word?.query ?? '' : search) : []
  const usable = found.filter((skill) => skill.enabled)
  const current = usable[Math.min(active, usable.length - 1)]
  const picked = skillsIn(text, all, chosen)

  const close = (): void => {
    setMode(null)
    setRenaming(null)
    setSearch('')
  }
  const open = (next: 'word' | 'button'): void => {
    // One may have been recorded or switched off since.
    void list.reload()
    setActive(0)
    setMode(next)
  }
  const look = (node: HTMLTextAreaElement): void => {
    const at = node.selectionStart === node.selectionEnd ? mentionAt(node.value, node.selectionStart) : null
    if (!at) dismissed.current = null
    if (!at || locked || dismissed.current === at.start) {
      if (mode === 'word' && !renaming) close()
      return
    }
    if (at.query !== word?.query || at.start !== word.start) setActive(0)
    setWord(at)
    if (mode !== 'word') open('word')
  }
  const place = (next: { text: string; caret: number }): void => {
    caret.current = next.caret
    onText(next.text)
  }
  // As soon as React has put the text there: a frame later the user may have typed on.
  useLayoutEffect(() => {
    if (caret.current === null) return
    const at = caret.current
    caret.current = null
    field.current?.focus()
    field.current?.setSelectionRange(at, at)
  })
  const drop = (skill: UnifiedSkill): void => onText(replaceMention(text, skill.name))
  const pick = (skill: UnifiedSkill): void => {
    if (!skill.enabled) return
    if (mode === 'button' && picked.some((s) => s.id === skill.id)) return drop(skill)
    setChosen((old) => ({ ...old, [skill.name]: skill.id }))
    if (mode === 'word' && word) {
      place(insertMention(text, skill.name, word.start, word.start + 1 + word.query.length))
      close()
    } else if (!mentions(text, skill.name)) {
      const at = field.current?.selectionEnd ?? text.length
      onText(insertMention(text, skill.name, at, at).text)
    }
  }
  const onKeyDown = (event: KeyboardEvent): boolean => {
    if (!mode || renaming || event.nativeEvent.isComposing) return false
    if (event.key === 'Escape') {
      dismissed.current = mode === 'word' ? word?.start ?? null : null
      close()
      if (mode === 'button') trigger.current?.focus()
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && usable.length > 0) {
      const at = Math.min(active, usable.length - 1) + (event.key === 'ArrowDown' ? 1 : -1)
      setActive((at + usable.length) % usable.length)
    } else if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey && current) {
      pick(current)
    } else {
      return false
    }
    event.preventDefault()
    event.stopPropagation()
    return true
  }
  const option = (skill: UnifiedSkill): string => `${id}-${skill.id}`
  const panel = mode && !locked && (
    <Floating anchor={mode === 'word' ? field : trigger} label={t('Skills')} width={360} onClose={close}>
      {renaming ? (
        <RenameSkill skill={renaming} onClose={() => setRenaming(null)} onSaved={(saved) => {
          setRenaming(null)
          if (saved.name !== renaming.name && picked.some((s) => s.id === saved.id)) {
            setChosen((old) => ({ ...old, [saved.name]: saved.id }))
            onText(replaceMention(text, renaming.name, saved.name))
          }
          void list.reload()
        }} />
      ) : <>
        {mode === 'button' && <div className="border-b border-border p-1.5">
          <Input density="compact" autoFocus aria-label={t('Search skills')} placeholder={t('Search skills')} value={search} spellCheck={false}
            aria-controls={`${id}-list`} aria-activedescendant={current && option(current)}
            onChange={(e) => { setSearch(e.target.value); setActive(0) }} onKeyDown={onKeyDown} />
        </div>}
        <p className="px-2 pt-1.5 text-2xs font-medium text-muted-foreground">{t('Skills')}</p>
        <ul id={`${id}-list`} role="listbox" aria-label={t('Skill list')} aria-multiselectable={mode === 'button'}
          className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto p-1">
          {found.map((skill) => {
            const on = picked.some((s) => s.id === skill.id)
            return (
              <li key={skill.id} role="presentation" className="flex items-center gap-0.5">
                <div id={option(skill)} role="option" aria-selected={skill === current} aria-disabled={!skill.enabled || undefined} data-picked={on || undefined}
                  ref={(node) => { if (node && skill === current) node.scrollIntoView({ block: 'nearest' }) }}
                  // The caret stays in the message.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => pick(skill)}
                  className="flex min-w-0 flex-1 cursor-default items-center gap-2 rounded-sm px-2 py-1 hover:bg-accent aria-disabled:opacity-50 aria-selected:bg-accent aria-selected:text-accent-foreground">
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate font-medium">{skill.displayName}</span>
                      {skill.displayName !== skill.name && <span className="truncate text-2xs text-muted-foreground">@{skill.name}</span>}
                    </span>
                    <span className="block truncate text-2xs text-muted-foreground">{skill.enabled ? skill.description : t('Switched off on the Skills page')}</span>
                  </span>
                  <Badge variant="compactMuted">{SOURCES[skill.source]}</Badge>
                  <Check className={on ? 'size-3.5 shrink-0' : 'invisible size-3.5 shrink-0'} aria-hidden="true" />
                </div>
                {!skill.readonly && <Button type="button" size="icon-xs" variant="ghost-muted" aria-label={t`Rename ${skill.displayName}`} title={t('Rename')}
                  onClick={() => setRenaming(skill)}><Pencil /></Button>}
              </li>
            )
          })}
        </ul>
        {list.error ? <p role="alert" className="px-3 pb-2 break-words text-destructive">{list.error}</p>
          : list.data === null ? <p role="status" className="px-3 pb-2 text-muted-foreground">{t('Loading skills…')}</p>
            : found.length > 0 ? null
              : <p role="status" className="px-3 pb-2 text-muted-foreground">{all.length > 0 ? t('No matching skill') : t('No skills yet. Add one on the Skills page.')}</p>}
      </>}
    </Floating>
  )
  return {
    idsIn: (message) => skillsIn(message, all, chosen).map((skill) => skill.id),
    onKeyDown,
    look,
    aria: mode === 'word' && !renaming ? { 'aria-controls': `${id}-list`, 'aria-activedescendant': current && option(current) } : {},
    button: (
      <span title={locked}>
        <Button ref={trigger} type="button" size="xs" variant="outline" className="h-7 font-normal" aria-label={t('Skills')} aria-haspopup="dialog" aria-expanded={mode === 'button'}
          disabled={!!locked} onClick={() => (mode === 'button' ? close() : open('button'))}>
          <Sparkles />
          {t`Skills${picked.length > 0 ? ` · ${picked.length}` : ''}`}
        </Button>
        {panel}
      </span>
    ),
    chips: picked.length > 0 && (
      <ul aria-label={t('Picked skills')} className="flex flex-wrap gap-1">
        {picked.map((skill) => (
          <li key={skill.id} title={skill.description} className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted py-0.5 pr-0.5 pl-1.5 text-2xs">
            <span className="truncate font-medium">{skill.displayName}</span>
            <span className="shrink-0 text-muted-foreground">{SOURCES[skill.source]}</span>
            <button type="button" aria-label={t`Remove skill ${skill.displayName}`} disabled={!!locked} onClick={() => drop(skill)}
              className="rounded p-0.5 text-muted-foreground outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring">
              <X className="size-3" />
            </button>
          </li>
        ))}
      </ul>
    )
  }
}
