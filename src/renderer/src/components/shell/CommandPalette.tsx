import { useEffect, useState } from 'react'
import { File, GitBranch, LogOut, MessageSquarePlus, Monitor, Moon, PanelRight, Plus, Power, Sun, Trash2 } from 'lucide-react'
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList
} from '@/components/ui/command'
import { baseName } from '@/lib/format'
import { call, report, type Theme } from '@/lib/ipc'
import { formatShortcut } from '@/lib/keyboard/shortcut-platform'
import { changeWindow } from '@/lib/sidecar'
import { useLoad } from '@/lib/use-load'
import { allWorktrees, findWorktree, goTo, openInEditor, PAGES, updateSettings, useApp } from '@/store/app-store'
import { SIDECAR_KEYS } from '@/lib/sidecar'
import { PAGE_LABELS } from './AppRail'
import { TAB_LABELS } from '../workspace/tab-labels'

const THEMES: { theme: Theme; label: string; icon: typeof Sun }[] = [
  { theme: 'light', label: 'Light theme', icon: Sun },
  { theme: 'dark', label: 'Dark theme', icon: Moon },
  { theme: 'system', label: 'Match the system theme', icon: Monitor }
]
const QUITS = [
  { label: 'Quit and keep terminals running', icon: LogOut },
  { label: 'Quit and stop all terminals', icon: Power }
]
const SIDECARS = [
  {
    label: 'Toggle sidecar',
    keys: SIDECAR_KEYS,
    run: () => updateSettings({ sidecarOpen: !useApp.getState().settings.sidecarOpen })
  },
  { label: 'Open sidecar window', keys: null, run: () => void changeWindow({ visible: true }) }
]
const MAX_FILES = 50

/** Every typed word must appear, in any order; names that match beat folders that do. */
export function matchFiles(files: string[], query: string): string[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) {
    return []
  }
  const found = files.filter((file) => words.every((word) => file.toLowerCase().includes(word)))
  const rank = (file: string): number => {
    const name = baseName(file).toLowerCase()
    return name === words[0] ? 0 : name.startsWith(words[0]) ? 1 : name.includes(words[0]) ? 2 : 3
  }
  return found.sort((a, b) => rank(a) - rank(b) || a.length - b.length).slice(0, MAX_FILES)
}

type Hit = {
  type: 'items' | 'messages' | 'memory'
  id: number
  threadId?: number
  botSlug?: string
  workspace: string
  document?: string
  snippet: string
  timestamp: number
}
type Index = { ready: boolean; counts: { messages: number; items: number; memory: number } }

async function navigate(hit: Hit) {
  const { botSlug: slug, threadId, workspace } = hit
  if (hit.type === 'messages' && threadId) {
    if (slug) await call('bot_chats_open', { bot: slug, chat: threadId })
    useApp.setState({ openChat: { workspace: slug ?? workspace, id: threadId } })
    if (!slug) {
      goTo({ page: 'workspaces', tab: 'chat', workspace })
      return
    }
  }
  if (slug) {
    const view = hit.type === 'messages' ? 'chat' : hit.type
    useApp.setState({ showBot: { slug, view, item: view === 'items' ? hit.id : undefined, document: hit.document } })
    goTo({ page: 'bots' })
  }
}

function Results({ query, scope, run }: { query: string; scope: string; run: (action: () => void) => void }) {
  const repos = useApp((state) => state.repos)
  const workspace = useApp((state) => state.settings.workspace)
  const files = useLoad(`files:${workspace}`, () =>
    workspace ? call<string[]>('fs_files', { workspace }) : Promise.resolve([])
  )
  const [result, setResult] = useState<{ query: string; scope: string; hits: Hit[] }>()
  useEffect(() => {
    if (!query.trim()) return
    let active = true
    const timer = setTimeout(() => {
      call<Hit[]>('search_query', { query, scope, limit: 30 }).then((hits) => {
        if (active) setResult({ query, scope, hits: hits ?? [] })
      }).catch((e) => { if (active) report('Search failed', e) })
    }, 180)
    return () => { active = false; clearTimeout(timer) }
  }, [query, scope])
  const hits = result?.query === query && result.scope === scope ? result.hits : []
  const wanted = query.trim().toLowerCase()
  const shows = (...texts: string[]): boolean =>
    wanted.split(/\s+/).every((word) => texts.join(' ').toLowerCase().includes(word))
  const current = findWorktree(repos, workspace)
  const removable =
    current && !current.tree.isMain && shows('remove worktree', current.tree.branch ?? baseName(current.tree.path)) ? current : null
  const trees = allWorktrees(repos).filter(
    ({ repo, tree }) => !tree.prunable && shows(repo.name, tree.branch ?? tree.head, baseName(tree.path))
  )
  const pages = PAGES.filter((page) => shows('go to', PAGE_LABELS[page].label))
  const tabs = workspace ? TAB_LABELS.filter(({ label }) => shows('go to', label)) : []
  const themes = THEMES.filter(({ label }) => shows(label))
  const sidecars = SIDECARS.filter(({ label }) => shows(label))
  const quits = QUITS.filter(({ label }) => shows(label))
  return (
    <CommandList>
      <CommandEmpty>No results</CommandEmpty>
      {hits.length > 0 && <CommandGroup heading="Search results">
        {hits.map((hit) => <CommandItem key={hit.type + hit.id} value={hit.type + ':' + hit.id}
          onSelect={() => run(() => void navigate(hit).catch((e) => report('Could not open result', e)))}>
          <span className="grid min-w-0 gap-1">
            <span className="truncate">{hit.snippet}</span>
            <span className="truncate text-xs text-muted-foreground">
              {hit.document ?? hit.type} · {hit.botSlug ?? hit.workspace} · {new Date(hit.timestamp).toLocaleString()}
            </span>
          </span>
        </CommandItem>)}
      </CommandGroup>}
      {scope === 'all' && <>
      {trees.length > 0 ? (
        <CommandGroup heading="Worktrees">
          {trees.map(({ repo, tree }) => (
            <CommandItem
              key={tree.path}
              value={`tree:${tree.path}`}
              onSelect={() => run(() => goTo({ page: 'workspaces', workspace: tree.path }))}
            >
              <GitBranch />
              <span className="truncate">{tree.branch ?? tree.head.slice(0, 8)}</span>
              <span className="ml-auto truncate text-xs text-muted-foreground">{repo.name}</span>
            </CommandItem>
          ))}
        </CommandGroup>
      ) : null}
      {wanted && files.data ? (
        <CommandGroup heading="Files">
          {matchFiles(files.data, wanted).map((file) => (
            <CommandItem key={file} value={`file:${file}`} onSelect={() => run(() => openInEditor(file))}>
              <File />
              <span className="shrink-0">{baseName(file)}</span>
              <span className="ml-auto truncate font-mono text-xs text-muted-foreground">{file}</span>
            </CommandItem>
          ))}
        </CommandGroup>
      ) : null}
      {pages.length + tabs.length > 0 ? (
        <CommandGroup heading="Go to">
          {tabs.map(({ tab, label, icon: Icon }) => (
            <CommandItem key={tab} value={`tab:${tab}`} onSelect={() => run(() => goTo({ page: 'workspaces', tab }))}>
              <Icon />
              {label}
            </CommandItem>
          ))}
          {pages.map((page) => {
            const { icon: Icon, label } = PAGE_LABELS[page]
            return (
              <CommandItem key={page} value={`page:${page}`} onSelect={() => run(() => goTo({ page }))}>
                <Icon />
                {label}
              </CommandItem>
            )
          })}
        </CommandGroup>
      ) : null}
      {shows('add repository') || shows('new worktree') || removable || themes.length + quits.length + sidecars.length > 0 ? (
        <CommandGroup heading="Actions">
          {shows('add repository') ? (
            <CommandItem value="add-repo" onSelect={() => run(() => useApp.setState({ dialog: { kind: 'add-repo' } }))}>
              <Plus />
              Add repository
            </CommandItem>
          ) : null}
          {(repos ?? [])
            .filter((repo) => shows('new worktree in', repo.name))
            .map((repo) => (
              <CommandItem
                key={repo.id}
                value={`new:${repo.id}`}
                onSelect={() => run(() => useApp.setState({ dialog: { kind: 'add-worktree', repo } }))}
              >
                <MessageSquarePlus />
                New worktree in {repo.name}
              </CommandItem>
            ))}
          {removable ? (
            <CommandItem
              value="remove-worktree"
              onSelect={() => run(() => useApp.setState({ dialog: { kind: 'remove-worktree', ...removable } }))}
            >
              <Trash2 />
              Remove worktree
              <span className="ml-auto truncate text-xs text-muted-foreground">
                {removable.tree.branch ?? baseName(removable.tree.path)}
              </span>
            </CommandItem>
          ) : null}
          {sidecars.map(({ label, keys, run: act }) => (
            <CommandItem key={label} value={label} onSelect={() => run(act)}>
              <PanelRight />
              {label}
              {keys ? <span className="ml-auto text-xs text-muted-foreground">{formatShortcut(keys)}</span> : null}
            </CommandItem>
          ))}
          {themes.map(({ theme, label, icon: Icon }) => (
            <CommandItem key={theme} value={`theme:${theme}`} onSelect={() => run(() => updateSettings({ theme }))}>
              <Icon />
              {label}
            </CommandItem>
          ))}
          {quits.map(({ label, icon: Icon }) => (
            <CommandItem
              key={label}
              value={label}
              onSelect={() => run(() => useApp.setState({ quitting: true }))}
            >
              <Icon />
              {label}
            </CommandItem>
          ))}
        </CommandGroup>
      ) : null}
      </>}
    </CommandList>
  )
}

export function CommandPalette() {
  const open = useApp((state) => state.paletteOpen)
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState('all')
  const index = useLoad('search-index', () => call<Index>('search_index_status'))
  const counts = index.data?.counts
  const setOpen = (paletteOpen: boolean): void => {
    useApp.setState({ paletteOpen })
    setQuery('')
  }
  return (
    <CommandDialog open={open} onOpenChange={setOpen} shouldFilter={false}>
      <CommandInput placeholder="Search worktrees, files and actions" value={query} onValueChange={setQuery} />
      <div className="flex items-center gap-3 border-b px-3 py-2 text-xs text-muted-foreground">
        <select aria-label="Search scope" className="rounded-md border bg-background px-2 py-1 text-foreground"
          value={scope} onKeyDown={(e) => { if (e.key !== 'Escape') e.stopPropagation() }}
          onChange={(e) => setScope(e.target.value)}>
          <option value="all">All</option><option value="messages">Messages</option>
          <option value="items">Items</option><option value="memory">Memory</option>
        </select>
        <span>FTS5 · {index.error ?? (counts ? (index.data?.ready ? 'Ready' : 'Incomplete') +
          ' · ' + counts.messages + ' messages · ' + counts.items + ' items · ' + counts.memory + ' notes' : 'Checking index…')}</span>
      </div>
      {open ? (
        <Results
          query={query}
          scope={scope}
          run={(action) => {
            setOpen(false)
            action()
          }}
        />
      ) : null}
    </CommandDialog>
  )
}
