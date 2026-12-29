import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDownToLine, ArrowUpToLine, ChevronDown, ChevronUp, Code, Star, TriangleAlert, Wrench } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/class-names'
import { JUMP_EVENT, JUMP_MS, jumpTo, messageNode, scrollBehavior } from '@/lib/chat-jump'
import { turnsOf, useOutline, type Turn } from '@/lib/chat-outline'
import { chatSearch } from '@/lib/chatSearch'
import { shortTime } from '@/lib/format'
import { report } from '@/lib/ipc'
import { countMatches } from '@/lib/textHighlight'
import { useLoad } from '@/lib/use-load'
import { Empty, ErrorNote } from '../shell/common'
import { IconButton } from '../shell/IconButton'
import { Marked } from './Marked'

const SYNC_MS = 80
/** A question this far below the top edge is the one being read. */
const READING_LINE = 96

/** The turn on screen. Timers and no frames, as a hidden window draws none. */
function useActiveTurn(box: HTMLElement | null, turns: Turn[]): [active: number | null, set: (id: number) => void] {
  const [active, setActive] = useState<number | null>(null)
  const heldUntil = useRef(0)
  useEffect(() => {
    if (!box || turns.length === 0) return
    let timer: number | undefined
    const sync = (): void => {
      timer = undefined
      if (performance.now() < heldUntil.current) return
      const line = box.getBoundingClientRect().top + READING_LINE
      let found = turns[0].id
      if (box.scrollHeight - box.scrollTop - box.clientHeight < 4) {
        found = turns[turns.length - 1].id
      } else {
        const nodes = box.querySelectorAll<HTMLElement>('[data-message-id][data-role="user"]')
        let [low, high] = [0, nodes.length - 1]
        while (low <= high) {
          const middle = (low + high) >> 1
          if (nodes[middle].getBoundingClientRect().top <= line) {
            found = Number(nodes[middle].dataset.messageId)
            low = middle + 1
          } else {
            high = middle - 1
          }
        }
      }
      setActive(found)
    }
    const onScroll = (): void => { timer ??= window.setTimeout(sync, SYNC_MS) }
    // A search in the chat moves it too; look again once it has arrived.
    let arrived: number | undefined
    const onJump = (): void => {
      window.clearTimeout(arrived)
      arrived = window.setTimeout(sync, JUMP_MS)
    }
    sync()
    box.addEventListener('scroll', onScroll, { passive: true })
    box.addEventListener(JUMP_EVENT, onJump)
    return () => {
      window.clearTimeout(timer)
      window.clearTimeout(arrived)
      box.removeEventListener('scroll', onScroll)
      box.removeEventListener(JUMP_EVENT, onJump)
    }
  }, [box, turns])
  return [active, (id) => {
    // The last turns cannot reach the top, so the chosen one stays until the user scrolls on.
    heldUntil.current = performance.now() + JUMP_MS + SYNC_MS
    setActive(id)
  }]
}

function Row({ turn, active, pinned, ready, query, onOpen, onPin }: {
  turn: Turn
  active: boolean
  pinned: boolean
  /** The stars are loaded. Before that every turn looks unstarred, and a click would take its star away. */
  ready: boolean
  query: string
  onOpen: () => void
  onPin: () => void
}) {
  const row = useRef<HTMLLIElement>(null)
  useEffect(() => {
    if (active) row.current?.scrollIntoView({ block: 'nearest' })
  }, [active])
  const find = useMemo(() => ({ query, caseSensitive: false }), [query])
  return (
    <li ref={row} data-turn={turn.number} className={cn('flex min-w-0 items-start gap-0.5 rounded-md pr-1', active ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/50')}>
      <button type="button" aria-current={active ? 'true' : undefined} onClick={onOpen}
        className="flex min-w-0 flex-1 items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring">
        <span className="shrink-0 text-muted-foreground tabular-nums">#{turn.number}</span>
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 wrap-anywhere"><Marked text={turn.summary} find={find} /></span>
          <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-2xs text-muted-foreground [&_svg]:size-3">
            <time className="tabular-nums" dateTime={new Date(turn.createdAt).toISOString()} title={new Date(turn.createdAt).toLocaleString()}>{shortTime(turn.createdAt)}</time>
            {turn.code ? <span role="img" aria-label="코드" title="코드"><Code /></span> : null}
            {turn.tools ? <span role="img" aria-label="도구 실행" title="도구 실행"><Wrench /></span> : null}
            {turn.failed ? <span role="img" aria-label="오류" title="오류" className="text-status-warning-text"><TriangleAlert /></span> : null}
          </span>
        </span>
      </button>
      <IconButton label={`질문 ${turn.number} ${pinned ? '별표 해제' : '별표'}`} aria-pressed={pinned} disabled={!ready} className="mt-1" onClick={onPin}>
        <Star className={pinned ? 'fill-current text-foreground' : undefined} />
      </IconButton>
    </li>
  )
}

/** The questions of the chat on screen, in order. */
export default function ChatNavigator() {
  const { threadId, messages, box } = useOutline()
  const turns = useMemo(() => turnsOf(messages), [messages])
  const [active, setActive] = useActiveTurn(box, turns)
  const [query, setQuery] = useState('')
  const [pinnedOnly, setPinnedOnly] = useState(false)
  const pins = useLoad(`pins:${threadId}`, () => (threadId === null ? Promise.resolve([]) : chatSearch.listPins(threadId)))
  const pinned = useMemo(() => new Set(pins.data?.map((pin) => pin.messageId)), [pins.data])
  const [saving, setSaving] = useState(false)
  const shown = turns.filter((turn) => (!pinnedOnly || pinned.has(turn.id)) &&
    (!query.trim() || `#${turn.number}` === query.trim() || countMatches(turn.text, query.trim(), false, 1) > 0))

  if (threadId === null || !box) return <Empty title="열린 대화가 없습니다">대화를 열면 질문 목차가 여기에 표시됩니다.</Empty>

  const open = (turn: Turn): void => {
    const node = messageNode(box, turn.id)
    if (!node) return
    jumpTo(node, 'start', node)
    setActive(turn.id)
  }
  const step = (by: 1 | -1): void => {
    const now = turns.find((turn) => turn.id === active)?.number ?? 0
    const next = by > 0 ? shown.find((turn) => turn.number > now) : shown.findLast((turn) => turn.number < now)
    if (next) open(next)
  }
  const edge = (top: number, turn: Turn | undefined): void => {
    box.dispatchEvent(new CustomEvent(JUMP_EVENT))
    box.scrollTo({ top, behavior: scrollBehavior() })
    if (turn) setActive(turn.id)
  }
  const pin = async (turn: Turn): Promise<void> => {
    setSaving(true)
    try {
      await chatSearch.togglePin(threadId, turn.id)
      await pins.reload()
    } catch (error) {
      report('별표를 저장하지 못했습니다', error)
    } finally {
      setSaving(false)
    }
  }
  return (
    <section aria-label="대화 네비게이터" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="grid shrink-0 grid-cols-1 gap-1 border-b border-border p-2">
        <Input density="compact" aria-label="질문 필터" placeholder="질문 필터" value={query} spellCheck={false} onChange={(event) => setQuery(event.target.value)} />
        <div className="flex flex-wrap items-center gap-0.5">
          <IconButton label="맨 위로" onClick={() => edge(0, turns[0])}><ArrowUpToLine /></IconButton>
          <IconButton label="이전 질문" onClick={() => step(-1)}><ChevronUp /></IconButton>
          <IconButton label="다음 질문" onClick={() => step(1)}><ChevronDown /></IconButton>
          <IconButton label="맨 아래로" onClick={() => edge(box.scrollHeight, turns.at(-1))}><ArrowDownToLine /></IconButton>
          <IconButton label="별표한 질문만" aria-pressed={pinnedOnly} className="aria-pressed:bg-accent aria-pressed:text-accent-foreground"
            onClick={() => setPinnedOnly(!pinnedOnly)}><Star /></IconButton>
          <span role="status" className="ml-auto text-2xs text-muted-foreground tabular-nums">
            {shown.length === turns.length ? `질문 ${turns.length}개` : `${shown.length} / ${turns.length}`}
          </span>
        </div>
      </div>
      {pins.error ? <ErrorNote retry={pins.reload}>{pins.error}</ErrorNote> : null}
      {shown.length === 0 ? (
        <Empty title={turns.length === 0 ? '아직 질문이 없습니다' : pinnedOnly && pinned.size === 0 ? '별표한 질문이 없습니다' : '맞는 질문이 없습니다'} />
      ) : (
        <ol aria-label="질문 목차" className="scrollbar-sleek grid min-h-0 flex-1 auto-rows-max grid-cols-1 gap-0.5 overflow-x-hidden overflow-y-auto p-1">
          {shown.map((turn) => (
            <Row key={turn.id} turn={turn} active={turn.id === active} pinned={pinned.has(turn.id)} ready={pins.data !== null} query={query.trim()}
              onOpen={() => open(turn)} onPin={() => { if (!saving) void pin(turn) }} />
          ))}
        </ol>
      )}
    </section>
  )
}
