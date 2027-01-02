import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowUp, BookmarkPlus, Check, Copy, Flag, ListTodo, MessagesSquare, Settings2, Square, Users } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { fullTime, startStamp } from '@/lib/format'
import { EVERYONE, groupChat, mentions, typedMention, type GroupList, type GroupMessage, type GroupStep } from '@/lib/group-chat'
import { t } from '@/lib/i18n'
import { call, report, type Bot } from '@/lib/ipc'
import { keptMap } from '@/lib/kept'
import { ImeTextarea } from '@/lib/text-input/ime/ime-text-field'
import { useLoad } from '@/lib/use-load'
import { PastAccess } from '../chat/AgentPicker'
import { DeferredMarkdown } from '../chat/DeferredMarkdown'
import { DaySeparator, ReplyTime, Time } from '../chat/MessageTime'
import { ContentHeader, Empty, ErrorNote, IconButton } from '../shell/common'
import { BotAvatar } from './BotAvatar'
import { DiscussDialog, GroupDialog } from './GroupDialogs'

const drafts = keptMap<string>('group-drafts')
const PARTIAL_MS = 120
const ENDED: Partial<Record<GroupMessage['status'], string>> = { failed: t('Failed'), cancelled: t('Stopped'), interrupted: t('Interrupted') }

function BotMenu({ label, icon, bots, everyone, done = [], onPick }: {
  label: string; icon: ReactNode; bots: Bot[]; everyone?: boolean; done?: string[]; onPick: (slugs: string[], name: string) => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="xs" variant="ghost" aria-label={label}>{icon}{label}</Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuLabel>{label}</DropdownMenuLabel>
        {bots.map((bot) => (
          <DropdownMenuItem key={bot.slug} disabled={done.includes(bot.slug)} onSelect={() => onPick([bot.slug], bot.name)}>
            {bot.name}{done.includes(bot.slug) ? <Check className="ml-auto size-3.5" aria-hidden="true" /> : null}
          </DropdownMenuItem>
        ))}
        {everyone && bots.some((bot) => !done.includes(bot.slug)) ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => onPick(bots.map((bot) => bot.slug), t('All bots'))}>{t('All bots')}</DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

async function startItem(item: number, name: string): Promise<void> {
  try {
    await call('item_run', { id: item })
    toast.success(t`${name} started`)
  } catch (error) {
    report(t('Could not start the item'), error)
  }
}

function Row({ message, bots, own }: { message: GroupMessage; bots: Bot[]; own: boolean }) {
  if (message.bot === null) {
    return (
      <div data-role="user" className="flex min-w-0 flex-col items-end gap-1">
        {message.kind === 'topic' ? <Badge variant="compactMuted">{t`Discussion · ${message.rounds} rounds`}</Badge> : null}
        <div className="max-w-[80%] min-w-0 rounded-xl border border-chat-user-border bg-chat-user-surface px-3 py-2 text-sm wrap-anywhere whitespace-pre-wrap text-chat-foreground-strong select-text">
          {message.content}
        </div>
        <span className="text-xs text-chat-foreground-faint"><Time at={message.createdAt} /></span>
      </div>
    )
  }
  const running = message.status === 'running'
  const conclusion = message.kind === 'conclusion'
  // What the core would give this bot today: nobody can approve a plan in a group.
  const mode = own ? bots.find((bot) => bot.slug === message.bot)?.mode : undefined
  const now = !mode || mode === 'ask' ? 'read' : mode
  const handOver = async (slug: string, name: string): Promise<void> => {
    try {
      const { item } = await groupChat.handOver(message.id, slug)
      toast.success(t`Added to the items of ${name}`, { action: { label: t('Start now'), onClick: () => void startItem(item, name) } })
    } catch (error) {
      report(t('Could not hand it over'), error)
    }
  }
  const remember = (slugs: string[], name: string): Promise<void> => groupChat.remember(message.id, slugs)
    .then(() => void toast.success(t`Saved to the memory of ${name}`), (error) => report(t('Could not save to memory'), error))
  return (
    <article data-role="assistant" aria-busy={running} className="flex min-w-0 gap-2.5 text-chat-foreground">
      <BotAvatar slug={message.bot} />
      <div className={conclusion ? 'min-w-0 flex-1 rounded-lg border border-border bg-card p-3' : 'min-w-0 flex-1'}>
        <p className="mb-1 flex min-h-6 flex-wrap items-center gap-2 text-sm">
          <span className="font-medium">{message.name}</span>
          {conclusion ? <Badge>{t('Conclusion')}</Badge> : message.rounds > 1 ? (
            <span className="text-2xs text-chat-foreground-faint tabular-nums">{t`Round ${message.round}/${message.rounds}`}</span>
          ) : null}
        </p>
        {message.tools.length ? (
          <details className="mb-1.5 text-xs text-chat-foreground-faint">
            <summary className="cursor-pointer">{t`${message.tools.length} steps, last: ${message.tools.at(-1)}`}</summary>
            <ol className="mt-1 grid gap-0.5 border-l border-border pl-2 font-mono text-2xs select-text">
              {message.tools.map((tool, index) => <li key={index} className="break-all">{tool}</li>)}
            </ol>
          </details>
        ) : null}
        {message.content ? <DeferredMarkdown text={message.content} copyCodeBlocks /> : null}
        {message.error ? <ErrorNote>{message.error}</ErrorNote> : null}
        <footer className="mt-1.5 flex min-h-6 flex-wrap items-center gap-x-2 text-xs text-chat-foreground-faint">
          {running ? <LoadingSpinner className="size-3.5" /> : null}
          {ENDED[message.status] ? <span className="text-chat-warning">{ENDED[message.status]}</span> : null}
          <ReplyTime at={message.createdAt} took={message.durationMs} running={running} />
          {message.model ?? message.agentId ? <span className="truncate">{message.model ?? message.agentId}</span> : null}
          <PastAccess then={message.permissionMode} now={now} />
          {!running && message.content ? (
            <>
              <IconButton label={t('Copy reply')} onClick={() => void navigator.clipboard.writeText(message.content).then(() => toast.success(t('Reply copied')), (e) => report(t('Could not copy'), e))}><Copy /></IconButton>
              <BotMenu label={t('Hand over as an item')} icon={<ListTodo />} bots={bots} onPick={([slug], name) => void handOver(slug, name)} />
              <BotMenu label={t('Save to memory')} icon={<BookmarkPlus />} bots={bots} everyone done={message.remembered} onPick={(slugs, name) => void remember(slugs, name)} />
              {message.itemId ? <span>{t('Handed over')}</span> : null}
            </>
          ) : null}
        </footer>
      </div>
    </article>
  )
}

function Composer({ room, members, running, busy, onSend, onStop, onDiscuss, extra }: {
  room: number; members: Bot[]; running: boolean; busy: boolean; onSend: (text: string) => Promise<boolean>; onStop: () => void; onDiscuss: (draft: string) => void; extra?: ReactNode
}) {
  const [draft, setDraft] = useState(drafts.get(String(room)) ?? '')
  const [caret, setCaret] = useState(0)
  const [choice, setChoice] = useState(0)
  const [closed, setClosed] = useState(false)
  const field = useRef<HTMLTextAreaElement>(null)
  const type = (text: string): void => { setDraft(text); setClosed(false); drafts.set(String(room), text || undefined) }
  const typed = closed ? null : typedMention(draft, caret)
  const offers = typed ? [{ slug: ':all', name: EVERYONE }, ...members].filter(({ slug, name }) => `${name} ${slug}`.toLowerCase().includes(typed.word)) : []
  const picked = Math.min(choice, offers.length - 1)
  const insert = (name: string, from: number, to: number): void => {
    const before = draft.slice(0, from)
    const text = `${before}${before && !/\s$/.test(before) ? ' ' : ''}@${name} `
    type(text + draft.slice(to).trimStart())
    requestAnimationFrame(() => {
      field.current?.focus()
      field.current?.setSelectionRange(text.length, text.length)
      setCaret(text.length)
    })
  }
  const called = mentions(draft, members)
  const name = (slug: string): string => members.find((bot) => bot.slug === slug)?.name ?? slug
  const send = async (): Promise<void> => {
    const text = draft.trim()
    if (text && !busy && await onSend(text)) type('')
  }
  return (
    <form className="mx-auto w-full max-w-(--chat-content-max-width) shrink-0 pb-4" onSubmit={(event) => { event.preventDefault(); void send() }}>
      <div className="relative mx-6 rounded-xl border border-chat-composer-border bg-chat-composer-surface shadow-xs focus-within:border-ring">
        {offers.length ? (
          <ul role="listbox" id="group-mentions" aria-label={t('Bots to call')}
            className="scrollbar-sleek absolute bottom-full left-2 z-10 mb-1 max-h-56 min-w-48 overflow-y-auto rounded-md border border-border bg-popover p-1 text-sm text-popover-foreground shadow-floating">
            {offers.map((offer, index) => (
              <li key={offer.slug} role="option" id={`group-mention-${index}`} aria-selected={index === picked}
                className="cursor-pointer rounded-sm px-2 py-1 aria-selected:bg-accent aria-selected:text-accent-foreground"
                onMouseDown={(event) => { event.preventDefault(); insert(offer.name, typed!.from, caret) }}>
                @{offer.name}{offer.slug === ':all' ? <span className="ml-2 text-xs text-muted-foreground">{t('everyone, in order')}</span> : null}
              </li>
            ))}
          </ul>
        ) : null}
        <ImeTextarea ref={field} aria-label={t('Message')} value={draft} rows={2}
          aria-controls={offers.length ? 'group-mentions' : undefined} aria-activedescendant={offers.length ? `group-mention-${picked}` : undefined}
          placeholder={running ? t('Join in: the next bot reads it. @name lets that bot speak next.') : t('@name asks one bot, @모두 asks everyone in order')}
          className="scrollbar-sleek field-sizing-content block max-h-60 min-h-16 w-full resize-none bg-transparent px-3.5 pt-3 text-sm outline-none placeholder:text-chat-hint"
          onChange={(event) => { type(event.target.value); setCaret(event.target.selectionStart); setChoice(0) }}
          onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (offers.length) {
              const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
              if (step) { event.preventDefault(); return setChoice((picked + step + offers.length) % offers.length) }
              if (event.key === 'Escape') { event.preventDefault(); return setClosed(true) }
              // A whole name is already typed: Enter sends it.
              const whole = offers.some((offer) => offer.name.toLowerCase() === typed!.word)
              if (event.key === 'Tab' || (event.key === 'Enter' && !whole)) { event.preventDefault(); return insert(offers[picked].name, typed!.from, caret) }
            }
            if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void send() }
          }} />
        <div className="flex flex-wrap items-center gap-1.5 p-2">
          {[{ slug: ':all', name: EVERYONE }, ...members].map((bot) => (
            <Button key={bot.slug} type="button" size="xs" variant="outline" onClick={() => insert(bot.name, draft.length, draft.length)}>@{bot.name}</Button>
          ))}
          {extra}
          <div className="flex-1" />
          <Button type="button" size="sm" variant="ghost" disabled={running || members.length < 2} onClick={() => onDiscuss(draft)}><MessagesSquare /> {t('Discuss')}</Button>
          {running ? <Button type="button" size="sm" variant="secondary" onClick={onStop}><Square className="fill-current" /> {t('Stop all')}</Button> : null}
          <Button type="submit" size="icon-sm" variant="composer-primary" aria-label={t('Send')} disabled={!draft.trim() || busy}><ArrowUp /></Button>
        </div>
      </div>
      <p role="status" className="mx-8 mt-1.5 min-h-4 text-xs text-muted-foreground">
        {!draft.trim() ? null : called.length ? t`${called.map(name).join(' → ')} will answer` : running ? t('The bots that speak next will read this') : t('Nobody is called: this is only noted in the conversation')}
      </p>
    </form>
  )
}

export function GroupChat({ id, bots, list, reloadList, onDeleted }: {
  id: number; bots: Bot[]; list: GroupList; reloadList: () => Promise<void>; onDeleted: () => void
}) {
  const { data: state, error, reload } = useLoad(`group:${id}`, () => groupChat.get(id))
  const [partial, setPartial] = useState<{ id: number; content: string; tools: string[] } | null>(null)
  const [settings, setSettings] = useState(false)
  const [discussing, setDiscussing] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [composer, setComposer] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useEffect(() => on(id, () => void reload(), setPartial), [id, reload])
  const messages = (state?.messages ?? []).map((m) => (m.status === 'running' && m.id === partial?.id && partial.content.length >= m.content.length ? { ...m, ...partial } : m))
  useLayoutEffect(() => {
    if (follow.current && box.current) box.current.scrollTop = box.current.scrollHeight
  }, [state, partial])
  const members = (state?.room.members ?? []).flatMap((slug) => bots.find((bot) => bot.slug === slug) ?? [])
  const name = (slug: string): string => bots.find((bot) => bot.slug === slug)?.name ?? slug
  const act = async (what: string, run: () => Promise<unknown>): Promise<boolean> => {
    try {
      await run()
      await reload()
      return true
    } catch (e) {
      report(what, e)
      return false
    }
  }
  if (error && !state) return <ErrorNote retry={reload}>{error}</ErrorNote>
  if (!state) return <div className="flex flex-1 items-center justify-center"><LoadingSpinner className="size-5" /></div>
  const { room, rules, running, queue } = state
  const first = messages[0]
  const own = rules.access === 'own'
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-chat-pane">
      <ContentHeader className="px-3">
        <Users className="size-3.5 text-muted-foreground" aria-hidden="true" />
        <h1 className="min-w-0 truncate text-xs font-medium">{room.title}</h1>
        <span className="min-w-0 truncate text-xs text-muted-foreground">{members.map((bot) => bot.name).join(', ')}</span>
        <div className="flex-1 self-stretch" data-tauri-drag-region />
        {first ? <span className="shrink-0 px-1 text-2xs text-muted-foreground tabular-nums" title={fullTime(first.createdAt)}>{t`Started ${startStamp(first.createdAt)}`}</span> : null}
        {first && !running ? (
          <BotMenu label={t('Write a conclusion')} icon={<Flag />} bots={members} onPick={([slug]) => void act(t('Could not start'), () => groupChat.conclude(id, slug))} />
        ) : null}
        <IconButton label={t('Group chat settings')} side="bottom" onClick={() => setSettings(true)}><Settings2 /></IconButton>
      </ContentHeader>
      {first ? (
        <div ref={box} role="log" aria-label={t('Conversation')} className="scrollbar-sleek min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto"
          onScroll={({ currentTarget: at }) => { follow.current = at.scrollHeight - at.scrollTop - at.clientHeight < 40 }}>
          <div className="mx-auto flex min-w-0 max-w-(--chat-content-max-width) flex-col gap-5 px-6 py-6">
            {messages.map((message, index) => (
              <Fragment key={message.id}>
                <DaySeparator at={message.createdAt} before={messages[index - 1]?.createdAt} />
                <Row message={message} bots={members} own={own} />
              </Fragment>
            ))}
          </div>
        </div>
      ) : (
        <Empty icon={<Users />} title={t('Nothing said yet')}>
          {t('Call one bot with @name or everyone with @모두. Discuss lets them exchange views and ends with a conclusion.')}
        </Empty>
      )}
      {running && queue.length ? (
        <p role="status" className="mx-auto w-full max-w-(--chat-content-max-width) truncate px-8 pb-2 text-xs text-muted-foreground">{t`Next: ${nextUp(queue, name)}`}</p>
      ) : null}
      <Composer key={`${id}:${composer}`} room={id} members={members} running={running} busy={sending}
        onSend={async (text) => {
          setSending(true)
          follow.current = true
          const sent = await act(t('Could not send'), () => groupChat.send(id, text))
          setSending(false)
          return sent
        }}
        onStop={() => void act(t('Could not stop'), () => groupChat.stop(id))}
        onDiscuss={setDiscussing}
        extra={own ? (
          <Button type="button" size="xs" variant="outline" className="border-destructive/40 bg-destructive/10 text-destructive" onClick={() => setSettings(true)}>{t("Each bot's own access")}</Button>
        ) : null} />
      {settings ? (
        <GroupDialog room={room} bots={bots} list={list} onClose={() => setSettings(false)} onDeleted={onDeleted}
          onSaved={() => { setSettings(false); void reload(); void reloadList() }} />
      ) : null}
      {discussing !== null ? (
        <DiscussDialog state={state} bots={members} maxRounds={list.maxRounds} topic={discussing} onClose={() => setDiscussing(null)}
          onStarted={() => {
            setDiscussing(null)
            // The draft became the topic.
            drafts.set(String(id), undefined)
            setComposer(composer + 1)
            follow.current = true
            void reload()
          }} />
      ) : null}
    </div>
  )
}

function nextUp(queue: GroupStep[], name: (slug: string) => string): string {
  const shown = queue.slice(0, 4).map((step) => (step.act === 'conclude' ? t`${name(step.bot)} (conclusion)` : name(step.bot)))
  return shown.join(' → ') + (queue.length > shown.length ? t` and ${queue.length - shown.length} more` : '')
}

/** Reloads when the group changes, and reads a growing reply at most every `PARTIAL_MS`. */
function on(id: number, changed: () => void, grown: (partial: { id: number; content: string; tools: string[] } | null) => void): () => void {
  let timer: number | undefined
  const stopChanged = groupChat.onChanged(({ roomId }) => { if (roomId === id) changed() })
  const stopChunk = groupChat.onChunk(({ roomId }) => {
    if (roomId !== id || timer !== undefined) return
    timer = window.setTimeout(() => {
      timer = undefined
      // The next change shows the whole text anyway.
      groupChat.partial(id).then((partial) => { if (partial) grown(partial) }, () => undefined)
    }, PARTIAL_MS)
  })
  return () => {
    window.clearTimeout(timer)
    stopChanged()
    stopChunk()
  }
}
