import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Copy, File, FilePlus, Folder, FolderPlus, FolderSearch, Pencil, RefreshCw, Search, Trash2, Undo2, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { fileManager, formatShortcut, isMac } from '@/lib/keyboard/shortcut-platform'
import { cn } from '@/lib/class-names'
import { baseName, dirName } from '@/lib/format'
import {
  call,
  errorText,
  on,
  report,
  type Draft,
  type Entry,
  type FileContent,
  type SearchMatch,
  type SearchResult,
  type SidecarViewContext
} from '@/lib/ipc'
import { keptMap } from '@/lib/kept'
import { useLoad } from '@/lib/use-load'
import { useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { DeferredMarkdown as Markdown } from '../chat/DeferredMarkdown'
import { ChatMenu } from '../chat/ChatMenu'
import { ContentHeader, Empty, ErrorNote, Field, FormDialog, IconButton, PillTab } from '../shell/common'
import type { Look } from './CodeEditor'

const CodeEditor = lazy(() => import('./CodeEditor'))
const DRAFT_DELAY_MS = 300
// The text on screen, saved or not, by worktree and path.
const onScreen = new Map<string, () => Look>()

/** The open file as the user sees it, or the top of the tree while none is open. */
export async function fileView(workspace: string, path: string | undefined): Promise<SidecarViewContext> {
  if (!path) {
    const entries = await call<Entry[]>('fs_list', { workspace, path: '' })
    return { kind: 'other', label: t('Files'), title: t('Files'), cwd: workspace, content: entries.map((e) => e.path + (e.isDir ? '/' : '')).join('\n') || t('Empty folder') }
  }
  const view = { kind: 'file', path, label: baseName(path), title: baseName(path), language: /\.([^./\\]+)$/.exec(path)?.[1] ?? null } as const
  const shown = onScreen.get(`${workspace}\n${path}`)
  if (shown) {
    const { text, ...lines } = shown()
    return { ...view, ...lines, content: text || '(empty file)' }
  }
  const [file, kept] = await Promise.all([call<FileContent>('fs_read', { workspace, path }), call<Draft[]>('drafts_list', { workspace })])
  return { ...view, content: kept?.find((draft) => draft.path === path)?.content ?? file.content ?? file.reason ?? '(empty file)' }
}

type Target = { path: string; line?: number; column?: number; id: number }

// By file: the last write of its draft. The core answers in any order, so the next one waits for it.
const drafts = new Map<string, Promise<unknown>>()

function inTurn(workspace: string, path: string, write: () => Promise<unknown>): Promise<unknown> {
  const key = `${workspace}\n${path}`
  const done = (drafts.get(key) ?? Promise.resolve()).then(write)
  const settled = done.catch(() => undefined).then(() => {
    if (drafts.get(key) === settled) drafts.delete(key)
  })
  drafts.set(key, settled)
  return done
}

export function Directory({
  workspace,
  path,
  depth,
  selected,
  revision,
  onOpen,
  onMenu
}: {
  workspace: string
  path: string
  depth: number
  selected: string | null
  revision: number
  onOpen: (path: string) => void
  onMenu?: (at: { x: number; y: number }, entry: Entry) => void
}) {
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const list = useLoad(`dir:${workspace}:${path}`, () => call<Entry[]>('fs_list', { workspace, path }))
  const { reload } = list
  useEffect(() => {
    if (revision > 0) {
      void reload()
    }
  }, [revision, reload])
  if (list.error) {
    return <ErrorNote retry={reload}>{list.error}</ErrorNote>
  }
  const indent = { paddingLeft: 8 + depth * 12 }
  if (list.data?.length === 0) {
    return (
      <p style={indent} className="py-1 text-2xs text-muted-foreground">
        {t('Empty')}
      </p>
    )
  }
  return (
    <ul>
      {list.data?.map((entry) => {
        const expanded = open[entry.path] ?? false
        return (
          <li key={entry.path}>
            <button
              type="button"
              data-file-explorer-row
              data-selected={entry.path === selected || undefined}
              aria-expanded={entry.isDir ? expanded : undefined}
              title={entry.path}
              style={indent}
              onClick={() =>
                entry.isDir ? setOpen({ ...open, [entry.path]: !expanded }) : onOpen(entry.path)
              }
              onContextMenu={onMenu && ((event) => {
                event.preventDefault()
                event.stopPropagation()
                // The key for menus has no place of its own.
                const box = event.currentTarget.getBoundingClientRect()
                onMenu(event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : { x: box.left + 24, y: box.bottom }, entry)
              })}
              className={cn(
                'flex h-6 w-full items-center gap-1.5 pr-2 text-left text-xs outline-none hover:bg-accent focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset',
                entry.path === selected && 'bg-accent text-accent-foreground'
              )}
            >
              {entry.isDir ? (
                expanded ? (
                  <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
                )
              ) : (
                <span className="w-3 shrink-0" />
              )}
              {entry.isDir ? (
                <Folder className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <File className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate">{entry.name}</span>
            </button>
            {entry.isDir && expanded ? (
              <Directory
                workspace={workspace}
                path={entry.path}
                depth={depth + 1}
                selected={selected}
                revision={revision}
                onOpen={onOpen}
                onMenu={onMenu}
              />
            ) : null}
          </li>
        )
      })}
    </ul>
  )
}

function SearchPanel({ workspace, onOpen }: { workspace: string; onOpen: (path: string, line: number) => void }) {
  const [query, setQuery] = useState('')
  const [isRegex, setIsRegex] = useState(false)
  const [matchCase, setMatchCase] = useState(false)
  const [state, setState] = useState<{ result?: SearchResult; error?: string; busy?: boolean }>({})
  const run = useRef(0)

  useEffect(() => {
    const id = ++run.current
    if (!query) {
      setState({})
      return
    }
    const timer = setTimeout(() => {
      setState((old) => ({ ...old, busy: true }))
      call<SearchResult>('fs_search', { workspace, query, isRegex, matchCase }).then(
        (result) => id === run.current && setState({ result }),
        (error) => id === run.current && setState({ error: errorText(error) })
      )
    }, 200)
    return () => clearTimeout(timer)
  }, [workspace, query, isRegex, matchCase])

  const { result } = state
  const groups = new Map<string, SearchMatch[]>()
  for (const match of result?.matches ?? []) {
    groups.set(match.path, [...(groups.get(match.path) ?? []), match])
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 p-2">
        <Input
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t('Search in files')}
          aria-label={t('Search in files')}
          aria-invalid={!!state.error}
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          className="h-7 text-xs"
        />
        {[
          { label: t('Match case'), text: 'Aa', on: matchCase, set: setMatchCase },
          { label: t('Regular expression'), text: '.*', on: isRegex, set: setIsRegex }
        ].map(({ label, text, on: pressed, set }) => (
          <IconButton
            key={label}
            label={label}
            aria-pressed={pressed}
            className={cn('font-mono text-2xs', pressed && 'bg-accent text-accent-foreground')}
            onClick={() => set(!pressed)}
          >
            {text}
          </IconButton>
        ))}
      </div>
      <p role="status" className="px-3 pb-1 text-2xs text-muted-foreground">
        {state.error ? (
          <span className="text-destructive">{state.error}</span>
        ) : result ? (
          t`${result.matches.length}${result.truncated ? '+' : ''} ${result.matches.length === 1 ? 'match' : 'matches'}, ${result.filesSearched} ${result.filesSearched === 1 ? 'file' : 'files'} in ${result.elapsedMs} ms`
        ) : state.busy ? (
          t('Searching')
        ) : (
          t('Files ignored by Git are skipped')
        )}
      </p>
      <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto pb-2">
        {[...groups].map(([path, matches]) => (
          <section key={path} aria-label={path}>
            <h3 className="flex gap-1.5 truncate px-3 pt-2 pb-0.5 text-xs" title={path}>
              <span className="font-medium">{baseName(path)}</span>
              <span className="truncate text-muted-foreground">{dirName(path)}</span>
            </h3>
            {matches.map((match) => (
              <button
                key={match.line}
                type="button"
                onClick={() => onOpen(path, match.line)}
                className="flex w-full gap-2 px-3 py-0.5 text-left font-mono text-2xs outline-none hover:bg-accent focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <span className="w-8 shrink-0 text-right text-muted-foreground">{match.line}</span>
                <span className="truncate">
                  {/* A long line must not push its own match out of view. */}
                  {match.before.length > 24 ? `…${match.before.slice(-20)}` : match.before}
                  <mark className="rounded-xs bg-search-match/40 text-inherit">{match.hit}</mark>
                  {match.after}
                </span>
              </button>
            ))}
          </section>
        ))}
      </div>
    </div>
  )
}

function FileView({ workspace, target }: { workspace: string; target: Target }) {
  const { path } = target
  const file = useLoad(`file:${workspace}:${path}`, async () => {
    // The text of the view before this one may still be on its way.
    const [content, kept] = await Promise.all([
      call<FileContent>('fs_read', { workspace, path }),
      (drafts.get(`${workspace}\n${path}`) ?? Promise.resolve()).then(() => call<Draft[]>('drafts_list', { workspace }))
    ])
    return { ...content, draft: kept.find((draft) => draft.path === path) ?? null }
  })
  const [edit, setEdit] = useState<{ text: string; base: string } | null>(null)
  const [saved, setSaved] = useState<{ content: string; version: string } | null>(null)
  const [generation, setGeneration] = useState(0)
  const [preview, setPreview] = useState(false)
  const [dialog, setDialog] = useState<'discard' | 'conflict' | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const pending = useRef<Draft | null>(null)

  const disk = saved ?? (file.data ? { content: file.data.content ?? '', version: file.data.version } : null)
  const draft = edit ?? (file.data?.draft && !saved ? { text: file.data.draft.content, base: file.data.draft.version } : null)
  const dirty = draft !== null && draft.text !== disk?.content
  const text = draft?.text ?? disk?.content ?? ''
  // What is on screen now, for work that began before the latest key.
  const now = useRef({ dirty, version: disk?.version })
  now.current = { dirty, version: disk?.version }
  const typed = useRef<string | null>(null)
  const look = useRef<(() => Look) | null>(null)
  const seen = useRef(text)
  seen.current = text
  const loaded = typeof file.data?.content === 'string'
  useEffect(() => {
    if (!loaded) return
    const key = `${workspace}\n${path}`
    const read = (): Look => look.current?.() ?? { text: seen.current }
    onScreen.set(key, read)
    return () => {
      if (onScreen.get(key) === read) onScreen.delete(key)
    }
  }, [loaded, workspace, path])
  const { line, id: jump } = target
  useEffect(() => {
    if (line) setPreview(false)
  }, [line, jump])

  const flush = useCallback(() => {
    clearTimeout(timer.current)
    const next = pending.current
    pending.current = null
    if (next) {
      inTurn(workspace, next.path, () => call('draft_put', { workspace, draft: next })).catch((e) => report(t('Could not keep your unsaved text'), e))
    }
  }, [workspace])
  useEffect(() => flush, [flush])

  const change = (next: string): void => {
    const base = draft?.base ?? disk!.version
    typed.current = next
    setEdit({ text: next, base })
    clearTimeout(timer.current)
    if (next === disk?.content) {
      pending.current = null
      void forget()
      return
    }
    pending.current = { path, content: next, version: base }
    timer.current = setTimeout(flush, DRAFT_DELAY_MS)
  }

  const forget = (): Promise<void> =>
    inTurn(workspace, path, () => call('draft_delete', { workspace, path })).then(() => undefined, (e) => report(t('Could not clear the draft'), e))

  const save = async (overwrite = false): Promise<void> => {
    if (!dirty || !draft) {
      return
    }
    clearTimeout(timer.current)
    pending.current = null
    typed.current = draft.text
    try {
      const version = await call<string>('fs_write', {
        workspace,
        path,
        content: draft.text,
        version: overwrite ? null : draft.base,
        overwrite
      })
      setSaved({ content: draft.text, version })
      // Typing may have continued while the file was written.
      const later: string = typed.current
      setEdit(later !== draft.text ? { text: later, base: version } : null)
      if (later === draft.text) {
        await forget()
      } else {
        pending.current = { path, content: later, version }
        flush()
      }
    } catch (error) {
      pending.current = { path, content: typed.current, version: draft.base }
      flush()
      if (errorText(error).includes(t('changed on disk'))) {
        setDialog('conflict')
      } else {
        report(t('Could not save the file'), error)
      }
    }
  }

  const reload = async (): Promise<void> => {
    clearTimeout(timer.current)
    pending.current = null
    setDialog(null)
    await forget()
    await file.reload()
    setEdit(null)
    setSaved(null)
    setGeneration((n) => n + 1)
  }

  // Another program changed the file: follow it, unless there is unsaved text here.
  const reads = useRef(0)
  const follow = useRef<() => void>(() => undefined)
  follow.current = () => {
    if (!dirty) {
      const run = ++reads.current
      call<FileContent>('fs_read', { workspace, path }).then(
        (file) => {
          if (run === reads.current && !now.current.dirty && file.version !== now.current.version && file.content !== null) {
            setSaved({ content: file.content, version: file.version })
            setEdit(null)
            setGeneration((n) => n + 1)
          }
        },
        () => toast.warning(t`${baseName(path)} was moved or deleted`)
      )
    }
  }
  useEffect(
    () =>
      on('fs://changed', (event) => {
        if (event.root === workspace && (event.overflow || event.paths.includes(path))) {
          follow.current()
        }
      }),
    [workspace, path]
  )

  if (file.error) {
    return <ErrorNote retry={file.reload}>{file.error}</ErrorNote>
  }
  if (!file.data) {
    return null
  }
  const isMarkdown = /\.(md|markdown)$/i.test(path)
  return (
    <>
      <ContentHeader className="px-3">
        <span className="min-w-0 truncate font-mono text-xs" title={path}>
          {path}
        </span>
        {dirty ? <span className="shrink-0 text-2xs text-status-warning-text">{t('Unsaved')}</span> : null}
        <div className="flex-1" />
        {isMarkdown && file.data.content !== null ? (
          <Button
            size="xs"
            variant="ghost"
            aria-pressed={preview}
            className={cn(preview && 'bg-accent')}
            onClick={() => setPreview(!preview)}
          >
            {t('Preview')}
          </Button>
        ) : null}
        {dirty ? (
          <>
            <IconButton label={t('Discard unsaved text')} side="bottom" onClick={() => setDialog('discard')}>
              <Undo2 />
            </IconButton>
            <Button size="xs" onClick={() => void save()}>
              {t('Save')}
            </Button>
          </>
        ) : null}
        <IconButton
          label={t`Reveal in ${fileManager()}`}
          side="bottom"
          onClick={() => call('reveal', { workspace, path }).catch((e) => report(t`Could not open ${fileManager()}`, e))}
        >
          <FolderSearch />
        </IconButton>
      </ContentHeader>
      {file.data.content === null ? (
        <Empty title={t('Cannot show this file')}>{file.data.reason}</Empty>
      ) : (
        <div className="min-h-0 flex-1 bg-editor-surface">
          {preview && isMarkdown ? (
            <div className="scrollbar-editor h-full overflow-y-auto p-6">
              <div className="mx-auto max-w-3xl">
                <Markdown text={text} />
              </div>
            </div>
          ) : (
            <Suspense fallback={<LoadingSpinner className="m-4 size-4" />}>
              <CodeEditor
                key={generation}
                path={path}
                text={text}
                line={target.line}
                column={target.column}
                jump={target.id}
                look={look}
                onChange={change}
                onSave={() => void save()}
              />
            </Suspense>
          )}
        </div>
      )}
      {dialog === 'discard' ? (
        <FormDialog
          title={t('Discard unsaved text?')}
          description={t`${baseName(path)} goes back to the version on disk.`}
          submit={t('Discard')}
          destructive
          onClose={() => setDialog(null)}
          onSubmit={() => void reload()}
        />
      ) : null}
      {dialog === 'conflict' ? (
        <FormDialog
          title={t`${baseName(path)} changed on disk`}
          description={t('Another program saved this file after you opened it. Your text is kept until you choose.')}
          submit={t('Overwrite')}
          destructive
          extra={
            <Button type="button" variant="outline" onClick={() => void reload()}>
              {t('Load the disk version')}
            </Button>
          }
          onClose={() => setDialog(null)}
          onSubmit={() => {
            setDialog(null)
            void save(true)
          }}
        />
      ) : null}
    </>
  )
}

const kept = keptMap<string[]>('file-tabs')
const MAX_TABS = 20
type Asked = { kind: 'file' | 'folder' | 'rename'; path: string; name: string } | { kind: 'delete'; path: string }

const under = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}/`)
const join = (folder: string, name: string): string => (folder ? `${folder}/${name}` : name)

function NameDialog({ asked, onClose, run }: {
  asked: Extract<Asked, { name: string }>
  onClose: () => void
  run: (path: string) => Promise<void>
}) {
  const [name, setName] = useState(asked.name)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const title = asked.kind === 'rename' ? 'Rename' : asked.kind === 'file' ? t('New file') : t('New folder')
  return (
    <FormDialog title={title} submit={asked.kind === 'rename' ? t('Rename') : t('Create')} busy={busy} error={error} onClose={onClose}
      description={asked.path ? t`In ${asked.path}` : undefined}
      disabled={!name.trim() || name === asked.name}
      onSubmit={() => {
        setBusy(true)
        run(join(asked.path, name.trim().replaceAll('\\', '/'))).then(onClose, (e) => {
          setError(errorText(e))
          setBusy(false)
        })
      }}>
      <Field label={t('Name')} hint={t('A path such as ui/Button.tsx also makes its folders.')}>
        <Input autoFocus value={name} spellCheck={false} autoCapitalize="off" autoCorrect="off" className="font-mono text-xs"
          onChange={(event) => setName(event.target.value)}
          onFocus={(event) => event.target.setSelectionRange(0, asked.name.includes('.', 1) ? asked.name.lastIndexOf('.') : asked.name.length)} />
      </Field>
    </FormDialog>
  )
}

export function FilesPane({ workspace }: { workspace: string }) {
  const [panel, setPanel] = useState<'tree' | 'search'>('tree')
  const [tabs, setTabs] = useState<string[]>(() => kept.get(workspace) ?? [])
  const [target, setTarget] = useState<Target | null>(() => {
    const path = useApp.getState().shownFiles[workspace] ?? kept.get(workspace)?.at(-1)
    return path ? { path, id: 0 } : null
  })
  const [revision, setRevision] = useState(0)
  const [menu, setMenu] = useState<{ x: number; y: number; entry: Entry | null } | null>(null)
  const [asked, setAsked] = useState<Asked | null>(null)
  const requested = useApp((state) => state.openFile)

  const keep = useCallback((change: (tabs: string[]) => string[]) => {
    const next = change(kept.get(workspace) ?? []).slice(-MAX_TABS)
    kept.set(workspace, next.length > 0 ? next : undefined)
    setTabs(next)
  }, [workspace])
  const show = useCallback((path: string | null, line?: number, column?: number) => {
    useApp.setState(({ shownFiles }) => {
      const { [workspace]: _, ...others } = shownFiles
      return { shownFiles: path === null ? others : { ...others, [workspace]: path } }
    })
    setTarget((old) => (path === null ? null : { path, line, column, id: (old?.id ?? 0) + 1 }))
  }, [workspace])
  const open = useCallback((path: string, line?: number, column?: number) => {
    keep((old) => (old.includes(path) ? old : [...old, path]))
    show(path, line, column)
  }, [keep, show])
  useEffect(() => {
    if (requested && (requested.workspace ?? workspace) === workspace) {
      useApp.setState({ openFile: null })
      open(requested.path, requested.line, requested.column)
    }
  }, [requested, open, workspace])
  useEffect(
    () => on('fs://changed', (event) => event.root === workspace && setRevision((n) => n + 1)),
    [workspace]
  )

  /** Closes these tabs. Text not saved stays as a draft of its file. */
  const close = (gone: (path: string) => boolean): void => {
    const at = tabs.findIndex((path) => path === target?.path)
    const left = tabs.filter((path) => !gone(path))
    keep(() => left)
    if (target && gone(target.path)) {
      show(tabs.slice(at + 1).find((path) => !gone(path)) ?? tabs.slice(0, Math.max(0, at)).findLast((path) => !gone(path)) ?? null)
    }
  }
  const change = async (path: string): Promise<void> => {
    if (asked?.kind === 'rename') {
      const from = join(asked.path, asked.name)
      await call('fs_rename', { workspace, from, to: path })
      const moved = (old: string): string => (under(old, from) ? path + old.slice(from.length) : old)
      keep((old) => old.map(moved))
      if (target && under(target.path, from)) show(moved(target.path))
    } else {
      await call('fs_create', { workspace, path, isDir: asked?.kind === 'folder' })
      if (asked?.kind === 'file') open(path)
    }
    setRevision((n) => n + 1)
  }
  const menuFor = (entry: Entry | null) => {
    const folder = !entry ? '' : entry.isDir ? entry.path : dirName(entry.path)
    return [
      [
        { label: t('New file…'), icon: FilePlus, run: () => setAsked({ kind: 'file', path: folder, name: '' }) },
        { label: t('New folder…'), icon: FolderPlus, run: () => setAsked({ kind: 'folder', path: folder, name: '' }) }
      ],
      entry ? [
        { label: t('Rename…'), icon: Pencil, run: () => setAsked({ kind: 'rename', path: dirName(entry.path), name: entry.name }) },
        { label: t('Delete…'), icon: Trash2, run: () => setAsked({ kind: 'delete', path: entry.path }) }
      ] : [],
      entry ? [
        { label: t('Copy path'), icon: Copy, run: () => void navigator.clipboard.writeText(entry.path).then(() => toast.success(t('Path copied')), (e) => report(t('Could not copy the path'), e)) },
        { label: t`Reveal in ${fileManager()}`, icon: FolderSearch, run: () => void call('reveal', { workspace, path: entry.path }).catch((e) => report(t`Could not open ${fileManager()}`, e)) }
      ] : []
    ]
  }

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex w-64 shrink-0 flex-col border-r border-border bg-sidebar">
        <ContentHeader>
          <div role="tablist" aria-label={t('Files')} className="flex">
            <PillTab active={panel === 'tree'} onClick={() => setPanel('tree')}>
              <Folder />
              {t('Files')}
            </PillTab>
            <PillTab active={panel === 'search'} onClick={() => setPanel('search')}>
              <Search />
              {t('Search')}
            </PillTab>
          </div>
          <div className="flex-1" />
          <IconButton label={t('New file')} side="bottom" onClick={() => setAsked({ kind: 'file', path: target ? dirName(target.path) : '', name: '' })}>
            <FilePlus />
          </IconButton>
          <IconButton label={t('Refresh')} side="bottom" onClick={() => setRevision((n) => n + 1)}>
            <RefreshCw />
          </IconButton>
        </ContentHeader>
        {panel === 'tree' ? (
          <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto py-1" onContextMenu={(event) => {
            event.preventDefault()
            setMenu({ x: event.clientX, y: event.clientY, entry: null })
          }}>
            <Directory workspace={workspace} path="" depth={0} selected={target?.path ?? null} revision={revision} onOpen={open}
              onMenu={(at, entry) => setMenu({ ...at, entry })} />
          </div>
        ) : (
          <SearchPanel workspace={workspace} onOpen={open} />
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        {tabs.length > 0 ? (
          <div role="tablist" aria-label={t('Open files')} className="scrollbar-none flex shrink-0 items-center gap-1 overflow-x-auto border-b px-2 py-1">
            {tabs.map((path) => (
              <div key={path} className="relative flex shrink-0 items-center" title={path}
                onAuxClick={(event) => { if (event.button === 1) close((one) => one === path) }}>
                <PillTab active={path === target?.path} onClick={() => show(path)}>
                  <span className="pr-5">{baseName(path)}</span>
                </PillTab>
                <button type="button" aria-label={t`Close ${path}`} onClick={() => close((one) => one === path)}
                  className="absolute right-1 rounded p-0.5 text-muted-foreground outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring">
                  <X className="size-3" />
                </button>
              </div>
            ))}
          </div>
        ) : null}
        {target ? (
          <FileView key={target.path} workspace={workspace} target={target} />
        ) : (
          <Empty icon={<File />} title={t('No file open')}>
            {t`Choose a file, or press ${formatShortcut('CmdOrCtrl+P')} to find one by name.`}
          </Empty>
        )}
      </div>
      {menu ? <ChatMenu x={menu.x} y={menu.y} label={t('File menu')} groups={menuFor(menu.entry)} onClose={() => setMenu(null)} /> : null}
      {asked && asked.kind !== 'delete' ? <NameDialog asked={asked} onClose={() => setAsked(null)} run={change} /> : null}
      {asked?.kind === 'delete' ? (
        <FormDialog title={t`Delete ${baseName(asked.path)}?`} submit={t('Delete')} destructive onClose={() => setAsked(null)}
          description={isMac() ? t('It moves to the Trash.') : t('It moves to the recycle bin.')}
          onSubmit={() => {
            const { path } = asked
            setAsked(null)
            call('fs_trash', { workspace, path }).then(() => {
              close((one) => under(one, path))
              setRevision((n) => n + 1)
            }, (e) => report(t('Could not delete it'), e))
          }} />
      ) : null}
    </div>
  )
}
