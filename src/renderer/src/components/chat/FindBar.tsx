import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { CaseSensitive, ChevronDown, ChevronUp, X } from 'lucide-react'
import { Input } from '@/components/ui/input'
import type { ChatSearchSpeaker } from '@/lib/chatSearch'
import { jumpTo, messageNode } from '@/lib/chat-jump'
import { log, type Message } from '@/lib/ipc'
import { isPrimaryMod, isShortcutKey } from '@/lib/keyboard/shortcut-platform'
import { countMatches, type Highlight } from '@/lib/textHighlight'
import { IconButton } from '../shell/IconButton'

const DEBOUNCE_MS = 120
/** A chat that was just opened formats its messages for about this long. */
const SETTLE_MS = 1500
/** With more marks than this, later messages get none and the total ends in a plus. */
export const MAX_MARKS = 1000
/** Of a long selection only the start is looked for, for no text across lines is one match. */
const MAX_QUERY = 200

type Target = { messageId: number; tool: boolean }
type Request = Highlight & { speaker: ChatSearchSpeaker; target?: Target }
const NONE: Request = { query: '', caseSensitive: false, speaker: 'all' }

export function SpeakerSelect({ value, onChange }: { value: ChatSearchSpeaker; onChange: (speaker: ChatSearchSpeaker) => void }) {
  return (
    <select aria-label="발화자" value={value} onChange={(event) => onChange(event.target.value as ChatSearchSpeaker)}
      className="h-7 min-w-0 rounded-md border border-input bg-background px-1.5 text-xs text-foreground outline-none focus-visible:border-ring">
      <option value="all">전체</option>
      <option value="user">내 질문</option>
      <option value="assistant">에이전트 응답</option>
    </select>
  )
}

export function CaseToggle({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return (
    <IconButton label="대소문자 구분" side="bottom" aria-pressed={on} className="aria-pressed:bg-accent aria-pressed:text-accent-foreground" onClick={() => onChange(!on)}>
      <CaseSensitive />
    </IconButton>
  )
}

type Searched = Pick<Message, 'id' | 'role' | 'content' | 'tools' | 'toolCalls' | 'error'>

/** Which messages get marks: all of the chosen speaker, until there are too many. */
function plan(messages: Searched[], { query, caseSensitive, speaker, target }: Request): { ids: Set<number>; capped: boolean } {
  const ids = new Set<number>()
  let marks = 0
  for (const message of messages) {
    if (speaker !== 'all' && speaker !== message.role) continue
    if (marks >= MAX_MARKS && message.id !== target?.messageId) continue
    ids.add(message.id)
    const texts = [message.content, message.error ?? '', ...message.tools, ...(message.toolCalls ?? []).flatMap((tool) => [tool.name, tool.target, tool.output ?? ''])]
    for (const text of texts) marks += countMatches(text, query, caseSensitive)
  }
  return { ids, capped: marks >= MAX_MARKS }
}

/**
 * Search in the chat inside `pane`. It counts the marks that are really there, so the number, the marks and the
 * jumps agree. While it is closed only the shortcut listens.
 */
export function useFind(pane: RefObject<HTMLElement | null>, messages: Searched[] | null, anywhere = false): {
  /** What to mark in a message. */
  marks: (id: number) => Highlight | undefined
  isOpen: boolean
  toggle: () => void
  jump: (to: Highlight & Target) => void
  /** Opens the bar with this text in it, or only the bar without any. */
  search: (text: string) => void
  bar: ReactNode
} {
  const [open, setOpen] = useState(false)
  const [request, setRequest] = useState<Request>(NONE)
  // A new one starts the bar over: with the text of a jump, or with the caret in the field.
  const [round, setRound] = useState({ n: 0, focus: true })
  const back = useRef<Element | null>(null)
  const show = useCallback(() => {
    const field = pane.current?.querySelector<HTMLInputElement>('[data-find-bar] input')
    if (field) {
      field.focus()
      return field.select()
    }
    back.current = document.activeElement
    setOpen(true)
    setRound(({ n }) => ({ n: n + 1, focus: true }))
  }, [pane])
  const hide = useCallback(() => {
    setOpen(false)
    setRequest(NONE)
    if (back.current instanceof HTMLElement && back.current.isConnected) back.current.focus({ preventScroll: true })
    back.current = null
  }, [])
  useEffect(() => {
    // Keys pressed in the page of the built-in browser never get here; those in other panels are theirs.
    const mine = ({ target }: KeyboardEvent): boolean =>
      target instanceof Node && !!pane.current?.contains(target) || anywhere && (target === document.body || target === window)
    const onKey = (event: KeyboardEvent): void => {
      if (event.isComposing || event.defaultPrevented || !mine(event)) return
      if (isPrimaryMod(event) && !event.altKey && !event.shiftKey && isShortcutKey(event, 'f')) show()
      else if (open && event.key === 'Escape') hide()
      else return
      event.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [pane, anywhere, open, show, hide])

  const active = open && request.query.trim() ? request : null
  const planned = useMemo(() => (active && messages ? plan(messages, active) : null), [active, messages])
  return {
    isOpen: open,
    toggle: open ? hide : show,
    marks: (id) => (active && planned?.ids.has(id) ? active : undefined),
    jump: useCallback(({ query, caseSensitive, messageId, tool }) => {
      setRequest({ query, caseSensitive, speaker: 'all', target: { messageId, tool } })
      setOpen(true)
      setRound(({ n }) => ({ n: n + 1, focus: false }))
    }, []),
    search: useCallback((text) => {
      const query = text.split('\n').map((line) => line.trim()).find(Boolean)?.slice(0, MAX_QUERY)
      if (!query) return show()
      back.current ??= document.activeElement
      setRequest({ ...NONE, query })
      setOpen(true)
      setRound(({ n }) => ({ n: n + 1, focus: true }))
    }, [show]),
    bar: open ? <FindBar key={`find-${round.n}`} focus={round.focus} pane={pane} request={request} capped={planned?.capped ?? false} onChange={setRequest} onClose={hide} /> : null
  }
}

function FindBar({ focus, pane, request, capped, onChange, onClose }: {
  focus: boolean
  pane: RefObject<HTMLElement | null>
  request: Request
  capped: boolean
  onChange: (request: Request) => void
  onClose: () => void
}) {
  const [typed, setTyped] = useState(request.query)
  const field = useRef<HTMLInputElement>(null)
  const hits = useRef<HTMLElement[]>([])
  const at = useRef(0)
  /** Until the chat that was opened for a match has settled, or the user goes on to another. */
  const aiming = useRef(false)
  const [count, setCount] = useState({ at: 0, total: 0 })
  useEffect(() => {
    if (focus) field.current?.select()
  }, [focus])
  const apply = (query: string): void => onChange({ query, caseSensitive: request.caseSensitive, speaker: request.speaker })
  const latest = useRef(apply)
  latest.current = apply
  useEffect(() => {
    if (typed === request.query) return
    const timer = setTimeout(() => latest.current(typed), DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [typed, request.query])

  const activate = useCallback((index: number, scroll: boolean) => {
    const root = pane.current
    root?.querySelectorAll('mark[data-active]').forEach((mark) => mark.removeAttribute('data-active'))
    const total = hits.current.length
    at.current = total === 0 ? 0 : (index + total) % total
    setCount({ at: total === 0 ? 0 : at.current + 1, total })
    const hit = hits.current[at.current]
    if (!root || !hit) return
    const all = [...root.querySelectorAll('mark[data-match]')]
    const first = all.indexOf(hit)
    const next = all.findIndex((mark, i) => i > first && mark.getAttribute('data-match') === 'start')
    all.slice(first, next < 0 ? undefined : next).forEach((mark) => mark.setAttribute('data-active', ''))
    if (scroll) jumpTo(hit)
  }, [pane])

  useEffect(() => {
    const root = pane.current
    if (!root) return
    const collect = (): void => { hits.current = [...root.querySelectorAll<HTMLElement>('mark[data-match="start"]')] }
    collect()
    const { target } = request
    let until = 0
    aiming.current = !!target
    /** The match the user chose elsewhere. Its message may have come without one, as when only its markup matched. */
    const aim = (last: boolean): boolean => {
      if (until && performance.now() > until) aiming.current = false
      const message = target && aiming.current && messageNode(root, target.messageId)
      if (!message) return false
      const own = hits.current.filter((hit) => message.contains(hit))
      const hit = own.find((one) => !!one.closest('details') === target.tool) ?? own[0]
      if (!hit && !last) return false
      until ||= performance.now() + SETTLE_MS
      if (hit) activate(hits.current.indexOf(hit), false)
      jumpTo(hit ?? message, 'center', message)
      return true
    }
    if (!aim(false)) activate(0, !target)
    // Replies grow, formatted text arrives late and a chat that opens may build its list twice; the match stays.
    const observer = new MutationObserver(() => {
      const current = hits.current[at.current]
      collect()
      if (aim(false)) return
      const kept = hits.current.indexOf(current)
      activate(kept >= 0 ? kept : Math.min(at.current, Math.max(0, hits.current.length - 1)), false)
    })
    observer.observe(root, { childList: true, subtree: true })
    const settle = target ? setTimeout(() => {
      if (!until && !aim(true)) log('warn', 'chat_jump_missed', { messageId: target.messageId })
    }, 400) : undefined
    return () => {
      observer.disconnect()
      clearTimeout(settle)
    }
  }, [pane, request, activate])

  const go = (step: number): void => {
    aiming.current = false
    // Enter right after typing means the new text.
    if (typed !== request.query) apply(typed)
    else activate(at.current + step, true)
  }
  return (
    <div data-find-bar role="search" aria-label="대화 내 검색" className="flex min-w-0 shrink-0 flex-wrap items-center gap-1 border-b border-border bg-background px-2 py-1 text-xs">
      <Input ref={field} density="compact" autoFocus={focus} aria-label="대화에서 찾기" placeholder="대화에서 찾기" value={typed} spellCheck={false}
        autoComplete="off" autoCapitalize="off" autoCorrect="off" className="min-w-28 flex-1 basis-32"
        onChange={(event) => setTyped(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
          event.preventDefault()
          go(event.shiftKey ? -1 : 1)
        }} />
      <span role="status" aria-label="검색 결과" className="min-w-12 shrink-0 text-center text-muted-foreground tabular-nums">
        {count.at} / {count.total}{capped ? '+' : ''}
      </span>
      <IconButton label="이전 결과" side="bottom" disabled={count.total === 0} onClick={() => go(-1)}><ChevronUp /></IconButton>
      <IconButton label="다음 결과" side="bottom" disabled={count.total === 0} onClick={() => go(1)}><ChevronDown /></IconButton>
      <SpeakerSelect value={request.speaker} onChange={(speaker) => onChange({ query: typed, caseSensitive: request.caseSensitive, speaker })} />
      <CaseToggle on={request.caseSensitive} onChange={(caseSensitive) => onChange({ query: typed, caseSensitive, speaker: request.speaker })} />
      <IconButton label="검색 닫기" side="bottom" onClick={onClose}><X /></IconButton>
    </div>
  )
}
