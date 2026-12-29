import '@/assets/chat-find.css'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Search, X } from 'lucide-react'
import { create } from 'zustand'
import { Input } from '@/components/ui/input'
import { chatSearch, type ChatSearchHit, type ChatSearchSpeaker } from '@/lib/chatSearch'
import { timeAgo } from '@/lib/format'
import { errorText, log, report } from '@/lib/ipc'
import { formatShortcut } from '@/lib/keyboard/shortcut-platform'
import { findWorktree, goTo, useApp } from '@/store/app-store'
import { ErrorNote } from '../shell/common'
import { IconButton } from '../shell/IconButton'
import { CaseToggle, SpeakerSelect } from './FindBar'

const DEBOUNCE_MS = 150
const LIMIT = 100

type Ask = { query: string; speaker: ChatSearchSpeaker; caseSensitive: boolean }
/** Every page has a sidebar of its own, and the search goes along when a result opens another page. */
export const useChatSearch = create<Ask>(() => ({ query: '', speaker: 'all', caseSensitive: false }))

const ROLES: Record<ChatSearchHit['role'], string> = { user: '나', assistant: '에이전트', title: '제목' }

/** Opens the chat of a result; the chat itself then goes to the message. */
export function openHit(hit: ChatSearchHit, { query, caseSensitive }: Pick<Ask, 'query' | 'caseSensitive'>): void {
  const { threadId, chatKind, chatScope, messageId } = hit
  if (chatKind === 'worktree' && !findWorktree(useApp.getState().repos, chatScope)) {
    report('대화를 열지 못했습니다', `${chatScope} 작업 폴더가 목록에 없습니다`)
    return
  }
  useApp.setState({
    openChat: { workspace: chatScope, id: threadId },
    chatJump: messageId === null ? null : { threadId, messageId, query: query.trim(), caseSensitive, tool: hit.matchField === 'tool' }
  })
  if (chatKind === 'bot') {
    useApp.setState({ showBot: { slug: chatScope, view: 'chat' } })
    goTo({ page: 'bots' })
  } else {
    goTo({ page: 'workspaces', tab: 'chat', workspace: chatScope })
  }
}

function Result({ hit, onOpen }: { hit: ChatSearchHit; onOpen: () => void }) {
  const { snippet, matchStart, matchEnd } = hit
  return (
    <li>
      <button type="button" onClick={onOpen}
        className="grid w-full min-w-0 grid-cols-1 gap-0.5 rounded-lg px-2 py-1.5 text-left text-xs outline-none worktree-sidebar-card-hover focus-visible:ring-1 focus-visible:ring-worktree-sidebar-ring">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate font-medium" title={hit.chatTitle}>{hit.chatTitle || '제목 없음'}</span>
          <span className="shrink-0 rounded bg-worktree-sidebar-foreground/8 px-1 text-2xs text-muted-foreground">
            {ROLES[hit.role]}{hit.matchField === 'tool' ? ' · 도구' : ''}
          </span>
        </span>
        <span className="line-clamp-3 wrap-anywhere text-muted-foreground">
          {snippet.slice(0, matchStart)}<mark data-match="start">{snippet.slice(matchStart, matchEnd)}</mark>{snippet.slice(matchEnd)}
        </span>
        <time className="text-2xs text-muted-foreground tabular-nums" dateTime={new Date(hit.createdAt).toISOString()} title={new Date(hit.createdAt).toLocaleString()}>{timeAgo(hit.createdAt)}</time>
      </button>
    </li>
  )
}

/** The search over all chats on top of a sidebar. Its results take the place of the sidebar until it is cleared. */
export function ChatSearch({ children }: { children: ReactNode }) {
  const { query, speaker, caseSensitive } = useChatSearch()
  const wantsFocus = useApp((state) => state.chatSearchFocus)
  const field = useRef<HTMLInputElement>(null)
  const [found, setFound] = useState<{ ask: string; hits: ChatSearchHit[]; error: string | null }>({ ask: '', hits: [], error: null })
  const asking = query.trim() ? JSON.stringify({ query: query.trim(), speaker, caseSensitive, limit: LIMIT }) : ''
  useEffect(() => {
    if (!wantsFocus) return
    field.current?.focus()
    field.current?.select()
    useApp.setState({ chatSearchFocus: false })
  }, [wantsFocus])
  const [again, setAgain] = useState(0)
  useEffect(() => {
    if (!asking) return
    let active = true
    const timer = setTimeout(() => {
      chatSearch.search(JSON.parse(asking)).then(
        (hits) => { if (active) setFound({ ask: asking, hits: hits ?? [], error: null }) },
        (error) => {
          log('warn', 'chat_search_failed', { reason: errorText(error) })
          if (active) setFound({ ask: asking, hits: [], error: errorText(error) })
        })
    }, DEBOUNCE_MS)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [asking, again])
  const done = found.ask === asking
  const clear = (): void => useChatSearch.setState({ query: '' })
  return (
    <>
      <div role="search" aria-label="전체 대화 검색" className="shrink-0 px-2 pb-1">
        <div className="relative">
          <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input ref={field} density="compact" aria-label="전체 대화에서 찾기" placeholder="전체 대화 검색" title={formatShortcut('CmdOrCtrl+Shift+F')}
            className="pr-7 pl-7" value={query} spellCheck={false} autoComplete="off" autoCapitalize="off" autoCorrect="off"
            onChange={(event) => useChatSearch.setState({ query: event.target.value })}
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || event.nativeEvent.isComposing || !query) return
              event.stopPropagation()
              clear()
            }} />
          {query ? <IconButton label="전체 검색 지우기" className="absolute top-1/2 right-0.5 -translate-y-1/2" onClick={clear}><X /></IconButton> : null}
        </div>
        {asking ? (
          <div className="mt-1 flex flex-wrap items-center gap-1 text-xs">
            <SpeakerSelect value={speaker} onChange={(next) => useChatSearch.setState({ speaker: next })} />
            <CaseToggle on={caseSensitive} onChange={(next) => useChatSearch.setState({ caseSensitive: next })} />
            <span role="status" className="ml-auto text-2xs text-muted-foreground tabular-nums">
              {!done ? '검색 중…' : found.error ? '' : `${found.hits.length}건${found.hits.length === LIMIT ? '+' : ''}`}
            </span>
          </div>
        ) : null}
      </div>
      {asking ? (
        <div className="worktree-sidebar-scrollbar min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-1">
          {found.error && done ? <ErrorNote retry={() => setAgain(again + 1)}>{found.error}</ErrorNote> : null}
          {done && !found.error && found.hits.length === 0 ? <p className="p-4 text-center text-xs text-muted-foreground">맞는 대화가 없습니다</p> : null}
          <ul aria-label="전체 대화 검색 결과" className="grid grid-cols-1 gap-0.5">
            {found.hits.map((hit) => (
              <Result key={`${hit.threadId}:${hit.messageId}`} hit={hit} onOpen={() => openHit(hit, { query, caseSensitive })} />
            ))}
          </ul>
        </div>
      ) : null}
      {/* Kept, so what was folded or scrolled there stays so. */}
      <div className={asking ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>{children}</div>
    </>
  )
}
