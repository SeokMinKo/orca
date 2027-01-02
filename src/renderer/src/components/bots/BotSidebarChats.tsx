import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, MessageSquare, Plus } from 'lucide-react'
import { t } from '@/lib/i18n'
import { call, log, type Bot, type BotSidebarThread } from '@/lib/ipc'
import { useLoad } from '@/lib/use-load'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { ErrorNote, IconButton, SideRow } from '../shell/common'
import { BotAvatar } from './BotAvatar'

type Sort = 'latest' | 'fixed' | 'created'
type Preference = { sort: Sort; fixedOrder: number[] | null }
const defaultOrder: Preference = { sort: 'latest', fixedOrder: null }

const pendingWrites = new Map<string, Promise<boolean>>()

async function loadOrder(slug: string): Promise<Preference> {
  await pendingWrites.get(slug)
  let raw: Partial<Preference> | null
  try {
    raw = await call<Partial<Preference> | null>('bot_sidebar_order_get', { slug })
  } catch {
    throw new Error(t('Could not load chat order'))
  }
  if (!raw) return defaultOrder
  const { sort, fixedOrder } = raw
  const validSort = sort === 'latest' || sort === 'fixed' || sort === 'created'
  const validIds = Array.isArray(fixedOrder) && fixedOrder.every((id) => Number.isSafeInteger(id) && id > 0)
  if (validSort && (validIds || sort !== 'fixed' && fixedOrder === null)) {
    return { sort, fixedOrder: validIds ? [...new Set(fixedOrder)] : null }
  }
  log('warn', 'bot_sidebar_preference_invalid')
  return defaultOrder
}

const chatName = (title: string): string => title || t('Untitled chat')
const byCreation = (a: BotSidebarThread, b: BotSidebarThread) => a.createdAt - b.createdAt || a.id - b.id

function byReply(a: BotSidebarThread, b: BotSidebarThread): number {
  if (a.lastReplyAt === null) return b.lastReplyAt === null ? b.createdAt - a.createdAt || a.id - b.id : 1
  if (b.lastReplyAt === null) return -1
  return b.lastReplyAt - a.lastReplyAt || a.id - b.id
}

function fixedRows(rows: BotSidebarThread[], ids: number[]): BotSidebarThread[] {
  const remaining = new Map(rows.map((row) => [row.id, row]))
  const ordered: BotSidebarThread[] = []
  for (const id of ids) {
    const row = remaining.get(id)
    if (row) ordered.push(row)
    remaining.delete(id)
  }
  return ordered.concat([...remaining.values()].sort(byCreation))
}

function writeOrder(slug: string, order: Preference): Promise<boolean> {
  const pending = pendingWrites.get(slug) ?? Promise.resolve()
  const write = pending.then(async () => {
    try {
      await call('bot_sidebar_order_set', { slug, order })
      return true
    } catch {
      log('warn', 'bot_sidebar_preference_write_failed', { sort: order.sort })
      return false
    }
  })
  pendingWrites.set(slug, write)
  void write.then(() => {
    if (pendingWrites.get(slug) === write) pendingWrites.delete(slug)
  })
  return write
}

export function BotSidebarChats({
  bot, chats, active, expanded, currentId, onOpenBot, onToggle, onOpenChat
}: {
  bot: Bot
  chats: BotSidebarThread[] | null
  active: boolean
  expanded: boolean
  currentId: number | null
  onOpenBot: () => void
  onToggle: () => void
  onOpenChat: (id: number | 'new') => void
}) {
  const listId = useId()
  const list = useRef<HTMLDivElement>(null)
  const restoreFocus = useRef<number | null>(null)
  const loaded = useLoad('bot-sidebar-order', () => loadOrder(bot.slug))
  const [edited, setEdited] = useState<Preference | null>(null)
  const [saveFailed, setSaveFailed] = useState(false)
  const lastWrite = useRef<Promise<boolean> | null>(null)
  const preference = edited ?? loaded.data ?? defaultOrder
  const save = useCallback((next: Preference): void => {
    setEdited(next)
    const write = writeOrder(bot.slug, next)
    lastWrite.current = write
    void write.then((saved) => {
      if (lastWrite.current === write) setSaveFailed(!saved)
    })
  }, [bot.slug])
  const { fixedOrder, sort } = preference
  const rows = chats ?? []
  const fixed = fixedOrder === null ? [] : fixedRows(rows, fixedOrder)
  const ordered = sort === 'fixed' && fixedOrder !== null
    ? fixed : [...rows].sort(sort === 'created' ? byCreation : byReply)
  const currentIds = fixed.map((row) => row.id)

  useEffect(() => {
    if (!chats || fixedOrder === null) return
    const nextOrder = fixedRows(chats, fixedOrder).map((row) => row.id)
    if (nextOrder.length === fixedOrder.length && nextOrder.every((id, index) => id === fixedOrder[index])) return
    save({ sort, fixedOrder: nextOrder })
    log('info', 'bot_sidebar_fixed_order_reconciled', { count: nextOrder.length })
  }, [chats, fixedOrder, save, sort])

  useLayoutEffect(() => {
    const id = restoreFocus.current
    if (id === null) return
    restoreFocus.current = null
    queueMicrotask(() => {
      list.current?.querySelector<HTMLButtonElement>(`[data-bot-chat-id="${id}"]`)?.focus({ preventScroll: true })
    })
  }, [preference])

  const changeSort = (next: Sort): void => {
    save({ sort: next, fixedOrder: next === 'fixed' && fixedOrder === null ? ordered.map((row) => row.id) : fixedOrder })
    log('info', 'bot_sidebar_sort_changed', { sort: next })
  }
  const move = (index: number, offset: -1 | 1): void => {
    const to = index + offset
    const id = currentIds[index]
    const other = currentIds[to]
    if (id === undefined || other === undefined) return
    currentIds[to] = id
    currentIds[index] = other
    restoreFocus.current = id
    save({ sort, fixedOrder: currentIds })
    log('info', 'bot_sidebar_chat_moved', { threadId: id, direction: offset })
  }
  const nameCounts = new Map<string, number>()
  for (const { title } of ordered) {
    const name = chatName(title)
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1)
  }

  return (
    <div className="min-w-0">
      <div className="flex min-w-0 items-center pr-1">
        <SideRow
          active={active && (!expanded || currentId === null)}
          icon={<BotAvatar slug={bot.slug} />}
          detail={bot.description || bot.slug}
          className="min-w-0 flex-1"
          aria-label={bot.name}
          title={bot.name}
          onClick={onOpenBot}
        >
          {bot.name}
        </SideRow>
        <IconButton
          label={expanded ? t`Hide ${bot.name} chats` : t`Show ${bot.name} chats`}
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={onToggle}
        >
          {expanded ? <ChevronDown /> : <ChevronRight />}
        </IconButton>
      </div>
      <div id={listId} hidden={!expanded} ref={list}>
        {expanded && (
          <div role="group" aria-label={t`${bot.name} chats`}
            className="mr-1 mb-1.5 ml-4 min-w-0 border-l border-sidebar-border pl-1">
            <div className="flex min-w-0 items-center gap-1 pr-1 pl-2">
              <select
                aria-label={t`Chat order for ${bot.name}`}
                value={sort}
                disabled={!chats || !loaded.data}
                onChange={(event) => changeSort(event.currentTarget.value as Sort)}
                className="h-6 min-w-0 flex-1 truncate rounded-md border border-input bg-background px-1.5 text-2xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <option value="latest">{t('Latest reply')}</option>
                <option value="fixed">{t('Fixed')}</option>
                <option value="created">{t('Created')}</option>
              </select>
              <IconButton label={t`New chat for ${bot.name}`} onClick={() => onOpenChat('new')}>
                <Plus />
              </IconButton>
            </div>
            {loaded.error && <ErrorNote retry={loaded.reload}>{loaded.error}</ErrorNote>}
            {saveFailed && <ErrorNote retry={() => save(preference)}>{t('Chat order could not be saved.')}</ErrorNote>}
            {chats?.length === 0 && <p className="px-3 py-1 text-2xs text-muted-foreground">{t('No chats yet')}</p>}
            <ul className="min-w-0">
              {ordered.map(({ id, title, running }, index) => {
                const name = chatName(title)
                const duplicate = (nameCounts.get(name) ?? 0) > 1
                const label = duplicate ? t`${name} (chat ${id})` : name
                return (
                  <li key={id} className="flex min-w-0 items-center">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <SideRow
                          active={currentId === id}
                          data-bot-chat-id={id}
                          aria-label={running ? t`${label} · Replying` : label}
                          title={duplicate ? label : title}
                          detail={duplicate ? (
                            <span aria-hidden="true" className="block wrap-anywhere whitespace-normal tabular-nums">#{id}</span>
                          ) : undefined}
                          className="min-w-0 flex-1 py-1"
                          icon={running ? <LoadingSpinner className="size-3 shrink-0" />
                            : <MessageSquare aria-hidden className="size-3 shrink-0 text-muted-foreground" />}
                          onClick={() => onOpenChat(id)}
                        >
                          {name}
                        </SideRow>
                      </TooltipTrigger>
                      <TooltipContent side="right" collisionPadding={8} wrap="normal"
                        className="max-w-[min(24rem,calc(100vw-2rem))] wrap-anywhere motion-reduce:animate-none">
                        {duplicate ? label : name}
                      </TooltipContent>
                    </Tooltip>
                    {sort === 'fixed' && (
                      <>
                        <IconButton label={t('Move chat up')} aria-label={t`Move ${label} up`} disabled={index === 0} onClick={() => move(index, -1)}>
                          <ChevronDown className="rotate-180" />
                        </IconButton>
                        <IconButton label={t('Move chat down')} aria-label={t`Move ${label} down`} disabled={index === ordered.length - 1} onClick={() => move(index, 1)}>
                          <ChevronDown />
                        </IconButton>
                      </>
                    )}
                  </li>
                )
              })}
            </ul>
          </div>
        )}
      </div>
    </div>
  )
}
