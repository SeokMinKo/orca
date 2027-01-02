import { BotHistory } from './BotHistory'
import { Orchestration, ImportBot } from './Orchestration'
import { Schedules } from './Schedules'
import { useEffect, useMemo, useState } from 'react'
import { ArrowRight, ArrowRightLeft, Bot as BotIcon, Clock, Download, Network, Plus, SlidersHorizontal, Users } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { isPrimaryMod, thisComputer } from '@/lib/keyboard/shortcut-platform'
import { timeAgo } from '@/lib/format'
import {
  call,
  errorText,
  log,
  on,
  report,
  type Bot,
  type BotItem,
  type BotMeta,
  type BotSidebarThread,
  type Handoff
} from '@/lib/ipc'
import { groupChat } from '@/lib/group-chat'
import { keptMap } from '@/lib/kept'
import { useLoad } from '@/lib/use-load'
import { preferredAgent, useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { ChatPane, type BotChatNavigation } from '../chat/ChatPane'
import { ContentHeader, Empty, ErrorNote, FormDialog, IconButton, PillTab, SideHeading, SideRow } from '../shell/common'
import { Frame } from '../shell/Frame'
import { SidecarToggle } from '../shell/SidecarToggle'
import { GroupChat } from './GroupChat'
import { GroupDefaultsDialog, GroupDialog } from './GroupDialogs'
import { BotSidebarChats } from './BotSidebarChats'
import { useBotForm } from './BotForm'
import { BotTools, PolicyFields } from './BotTools'
import { HandoffDialog, ItemBoard, STATUSES } from './ItemBoard'

type View = 'history' | 'chat' | 'items' | 'soul' | 'memory' | 'tools' | 'details'
const VIEWS: { view: View; label: string }[] = [
  { view: 'chat', label: t('Chat') },
  { view: 'history', label: t('Chats & asks') },
  { view: 'items', label: t('Items') },
  { view: 'soul', label: t('Soul') },
  { view: 'memory', label: t('Memory') },
  { view: 'tools', label: t('Skills & MCP') },
  { view: 'details', label: t('Details') }
]
const HANDOFFS = ':handoffs'
const GROUP = ':group:'
const opened = keptMap<number | 'new'>('chat-open')
// Outlives the page, so coming back opens the same bot.
let lastOpen: { bot: string | null; view: View } = { bot: null, view: 'chat' }

function NewBot({ onClose, onCreated }: { onClose: () => void; onCreated: (bot: Bot) => void }) {
  const { agents, settings } = useApp.getState()
  const { meta, set, fields } = useBotForm({
    name: '',
    description: '',
    agentId: preferredAgent(agents, settings.agentId)?.id ?? '',
    model: null,
    effort: null,
    fallbackModels: [],
    mode: 'read'
  })
  const [error, setError] = useState<string | null>(null)
  return (
    <FormDialog
      title={t('New bot')}
      description={t`A bot is an agent with its own instructions, memory and board, kept in a folder on ${thisComputer()}.`}
      submit={t('Create')}
      disabled={!meta.name.trim() || !meta.agentId}
      error={error}
      onClose={onClose}
      onSubmit={() => {
        call<Bot>('bot_create', { meta }).then(onCreated, (e) => setError(errorText(e)))
      }}
    >
      {fields}
      <PolicyFields meta={meta} set={set} />
    </FormDialog>
  )
}

function DocEditor({ bot, doc, onSaved }: { bot: Bot; doc: 'soul' | 'memory'; onSaved: () => Promise<void> }) {
  const [text, setText] = useState(bot[doc])
  // What the text started from, and what the file held when it was last read.
  const [base, setBase] = useState(text)
  const [seen, setSeen] = useState(text)
  const [busy, setBusy] = useState(false)
  const dirty = text !== base
  const show = (): void => { setBase(bot[doc]); setText(bot[doc]) }
  // The bot writes its memory itself. Text that nobody edited follows it.
  if (bot[doc] !== seen) {
    setSeen(bot[doc])
    if (!dirty) show()
  }
  useEffect(() => void onSaved(), [onSaved])
  const outdated = dirty && !busy && bot[doc] !== base
  const save = async (): Promise<void> => {
    setBusy(true)
    try {
      await call('bot_save_doc', { slug: bot.slug, doc, before: base, text })
      setBase(text)
      toast.success(t('Saved'))
    } catch (error) {
      report(t('Could not save'), error)
    } finally {
      await onSaved()
      setBusy(false)
    }
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
      <div className="flex items-center gap-3">
        <p className="flex-1 text-xs text-muted-foreground">
          {doc === 'soul'
            ? t`Who ${bot.name} is and how it works. Sent with every message.`
            : t`Facts ${bot.name} should keep in mind. Sent with every message.`}
        </p>
        <Button size="sm" variant="ghost" disabled={!dirty || busy} onClick={show}>
          {t('Revert')}
        </Button>
        <Button size="sm" disabled={!dirty || busy || outdated} onClick={() => void save()}>
          {t('Save')}
        </Button>
      </div>
      {outdated ? (
        <p role="status" className="text-xs text-status-warning-text">
          {t('This changed since you began to edit it. Copy what you want to keep, then use Revert to see the new text.')}
        </p>
      ) : null}
      <Textarea
        aria-label={doc === 'soul' ? t('Soul') : t('Memory')}
        value={text}
        spellCheck={false}
        onChange={(event) => setText(event.target.value)}
        className="scrollbar-sleek min-h-0 flex-1 resize-none bg-editor-surface font-mono text-xs leading-relaxed"
        onKeyDown={(event) => {
          if (isPrimaryMod(event) && event.key === 's') {
            event.preventDefault()
            if (dirty && !busy && !outdated) {
              void save()
            }
          }
        }}
      />
    </div>
  )
}

function BotDetails({ bot, onSaved, onDeleted }: { bot: Bot; onSaved: () => void; onDeleted: () => void }) {
  const initial: BotMeta = {
    name: bot.name,
    description: bot.description,
    agentId: bot.agentId,
    model: bot.model ?? null,
    effort: bot.effort ?? null,
    fallbackModels: bot.fallbackModels ?? [],
    mode: bot.mode
  }
  const { meta, fields } = useBotForm(initial, bot.slug)
  const [confirm, setConfirm] = useState(false)
  const dirty = JSON.stringify(meta) !== JSON.stringify(initial)
  return (
    <form
      className="mx-auto grid w-full max-w-xl gap-5 p-8"
      onSubmit={(event) => {
        event.preventDefault()
        call('bot_update', { slug: bot.slug, meta }).then(
          () => {
            onSaved()
            toast.success(t('Saved'))
          },
          (e) => report(t('Could not save the bot'), e)
        )
      }}
    >
      {fields}
      <div className="flex justify-between gap-2">
        <Button type="button" variant="ghost-destructive" onClick={() => setConfirm(true)}>
          {t('Delete bot')}
        </Button>
        <Button type="submit" disabled={!dirty || !meta.name.trim()}>
          {t('Save')}
        </Button>
      </div>
      {confirm ? (
        <FormDialog
          title={t`Delete ${bot.name}?`}
          description={t`Its instructions, memory, chats and items are deleted from ${thisComputer()}.`}
          submit={t('Delete')}
          destructive
          onClose={() => setConfirm(false)}
          onSubmit={() => {
            setConfirm(false)
            call('bot_delete', { slug: bot.slug }).then(onDeleted, (e) => report(t('Could not delete the bot'), e))
          }}
        />
      ) : null}
    </form>
  )
}

function HandoffLog({ bots }: { bots: Bot[] }) {
  const log = useLoad('handoffs', () => call<Handoff[]>('handoffs_list'))
  const [from, setFrom] = useState<Bot | null>(null)
  const name = (slug: string): string => bots.find((bot) => bot.slug === slug)?.name ?? slug
  return (
    <>
      <ContentHeader className="px-3">
        <span className="flex-1 text-xs font-medium" data-tauri-drag-region>
          {t('Handoffs')}
        </span>
        <Button size="xs" disabled={bots.length < 2} onClick={() => setFrom(bots[0])}>
          <Plus />
          {t('New handoff')}
        </Button>
      </ContentHeader>
      {log.error ? <ErrorNote retry={log.reload}>{log.error}</ErrorNote> : null}
      {log.data?.length === 0 ? (
        <Empty icon={<ArrowRightLeft />} title={t('No handoffs')}>
          {bots.length < 2
            ? t('Handoffs pass work from one bot to another. Create a second bot first.')
            : t('When one bot passes work to another, it is listed here.')}
        </Empty>
      ) : (
        <ul className="scrollbar-sleek mx-auto grid min-h-0 w-full max-w-3xl flex-1 auto-rows-max gap-2 overflow-y-auto p-6">
          {log.data?.map((handoff) => (
            <li key={handoff.id} className="rounded-lg border border-border bg-card p-3 text-sm">
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                {name(handoff.fromBot)}
                <ArrowRight className="size-3" />
                {name(handoff.toBot)}
                <span className="flex-1" />
                {timeAgo(handoff.createdAt)}
              </p>
              <p className="mt-1 flex items-start gap-2 font-medium select-text">
                <span className="min-w-0 flex-1 break-words">{handoff.title}</span>
                <Badge variant="compactMuted">
                  {STATUSES.find(({ status }) => status === handoff.itemStatus)?.label ?? t('Item deleted')}
                </Badge>
              </p>
              {handoff.body ? (
                <p className="mt-1 text-xs break-words whitespace-pre-wrap text-muted-foreground select-text">{handoff.body}</p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {from ? (
        <HandoffDialog
          key={from.slug}
          from={from}
          bots={bots}
          onClose={() => setFrom(null)}
          onSaved={() => void log.reload()}
        />
      ) : null}
    </>
  )
}

function MemoryNote({ bot, document, close }: { bot: string; document: string; close: () => void }) {
  const note = useLoad('note:' + bot + document, () => call<string>('search_memory_note', { bot, document }))
  return <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto p-4">
    <Button size="sm" variant="outline" onClick={close}>{t('Back to Memory')}</Button>
    <h2 className="my-3 text-sm font-medium">{document}</h2>
    {note.error && <ErrorNote retry={note.reload}>{note.error}</ErrorNote>}
    <pre className="text-xs whitespace-pre-wrap break-all select-text">{note.data}</pre>
  </div>
}

type Target = { slug: string; item?: number; document?: string }
type ChatChoice = { id: number | 'new'; waiting?: true }
const NO_CHATS: BotSidebarThread[] = []

async function loadBotChats(): Promise<BotSidebarThread[]> {
  try {
    return await call<BotSidebarThread[]>('bot_sidebar_threads')
  } catch {
    throw new Error('Could not load bot chats')
  }
}

function BotView({
  target,
  bot,
  bots,
  view,
  setView,
  reloadBots,
  onDeleted,
  chatNavigation,
  openHistoryChat,
  openItemChat
}: {
  bot: Bot
  bots: Bot[]
  target?: Target
  view: View
  setView: (view: View) => void
  reloadBots: () => Promise<void>
  onDeleted: () => void
  chatNavigation: BotChatNavigation
  openHistoryChat: (id: number) => void
  openItemChat: (id: number) => void
}) {
  const items = useLoad(`items:${bot.slug}`, () => call<BotItem[]>('items_list', { bot: bot.slug }))
  const { reload } = items
  useEffect(() => {
    if (view !== 'items') return
    const timer = setInterval(reload, 2200)
    return () => clearInterval(timer)
  }, [view, reload])
  useEffect(() => on('bots://changed', () => void reload()), [reload])
  const open = (items.data ?? []).filter((item) => !['done', 'cancelled'].includes(item.status)).length
  return (
    <>
      <ContentHeader>
        <div role="tablist" aria-label={bot.name} className="flex min-w-0 flex-wrap items-center gap-1">
          {VIEWS.map(({ view: id, label }) => (
            <PillTab key={id} active={view === id} onClick={() => setView(id)}>
              {label}
              {id === 'items' && open > 0 ? (
                <span className="text-2xs text-muted-foreground tabular-nums">{open}</span>
              ) : null}
            </PillTab>
          ))}
        </div>
        <div className="flex-1 self-stretch" data-tauri-drag-region />
        <div className="ml-auto flex max-w-full min-w-0 items-center">
          <span className="max-w-full min-w-0 truncate px-2 text-xs text-muted-foreground" title={bot.name}>{bot.name}</span>
          <SidecarToggle />
        </div>
      </ContentHeader>
      {view === 'history' && <BotHistory bot={bot.slug} open={openHistoryChat} onChanged={chatNavigation.threads.reload} />}
      {view === 'chat' ? (
        <ChatPane
          kind="bot"
          scope={bot.slug}
          defaults={{ agentId: bot.agentId, mode: bot.mode, model: bot.model, effort: bot.effort }}
          botChats={chatNavigation}
          placeholder={t`Message ${bot.name}`}
        />
      ) : null}
      {view === 'items' ? (
        <ItemBoard
          target={target}
          bot={bot}
          bots={bots}
          items={items.data ?? []}
          error={items.error}
          reload={reload}
          onRan={(threadId) => {
            void chatNavigation.threads.reload()
            toast.success(t`${bot.name} started`, { action: { label: t('Open chat'), onClick: () => openItemChat(threadId) } })
          }}
        />
      ) : null}
      {view === 'memory' && target?.document?.startsWith('memory/') ?
        <MemoryNote bot={bot.slug} document={target.document} close={() => setView('memory')} /> :
        view === 'soul' || view === 'memory' ? <DocEditor key={view} bot={bot} doc={view} onSaved={reloadBots} /> : null}
      {view === 'tools' ? (
        <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto"><BotTools bot={bot} /></div>
      ) : null}
      {view === 'details' ? (
        <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto">
          <BotDetails key={JSON.stringify(bot)} bot={bot} onSaved={reloadBots} onDeleted={onDeleted} />
        </div>
      ) : null}
    </>
  )
}

export function BotsPage() {
  const bots = useLoad('bots', () => call<Bot[]>('bots_list'))
  const sidebarChats = useLoad('bot-sidebar-chats', loadBotChats)
  const { data: chatSnapshot, reload: reloadChats } = sidebarChats
  const [expandedBots, setExpandedBots] = useState(() => new Map<string, boolean>())
  const [chatChoices, setChatChoices] = useState(() => new Map<string, ChatChoice>(
    opened.all().filter(([key]) => key.startsWith('bot:')).map(([key, id]) => [key.slice(4), { id }])
  ))
  useEffect(() => {
    for (const [slug, choice] of chatChoices) opened.set(`bot:${slug}`, choice.id)
  }, [chatChoices])
  const [importing, setImporting] = useState(false)
  const [selected, setSelected] = useState(lastOpen.bot)
  const [view, setView] = useState<View>(lastOpen.view)
  const [creating, setCreating] = useState(false)
  lastOpen = { bot: selected, view }
  const [target, setTarget] = useState<Target>()
  const wanted = useApp((state) => state.showBot)
  useEffect(() => {
    if (wanted) {
      setTarget(wanted)
      setSelected(wanted.slug)
      setView(wanted.view)
      useApp.setState({ showBot: null })
    }
  }, [wanted])
  const groups = useLoad('groups', () => groupChat.list())
  const { reload: reloadGroups } = groups
  const [groupDialog, setGroupDialog] = useState<'new' | 'rules' | null>(null)
  useEffect(() => groupChat.onChanged(() => void reloadGroups()), [reloadGroups])
  const rooms = groups.data?.rooms ?? []
  const group = selected?.startsWith(GROUP) ? rooms.find((room) => GROUP + room.id === selected) : undefined
  // Deleted since it was last open: the first bot takes its place.
  const missing = selected?.startsWith(GROUP) && groups.data && !group
  const list = bots.data ?? []
  const bot = selected?.startsWith(':') && !missing ? undefined : (list.find((b) => b.slug === selected) ?? list[0])
  const shown = bot?.slug ?? null
  const chatsByBot = useMemo(() => {
    if (chatSnapshot === null) return null
    const grouped = new Map<string, BotSidebarThread[]>()
    for (const chat of chatSnapshot) {
      const group = grouped.get(chat.scope)
      if (group) group.push(chat)
      else grouped.set(chat.scope, [chat])
    }
    return grouped
  }, [chatSnapshot])
  const currentChats = chatsByBot && ((shown ? chatsByBot.get(shown) : undefined) ?? NO_CHATS)
  const currentChoice = shown ? chatChoices.get(shown) : undefined
  const currentChat = currentChoice?.id ?? currentChats?.[0]?.id ?? null
  const requestedChat = useApp((state) => state.openChat)

  useEffect(() => {
    const stop = on('agent://done', () => void reloadChats())
    const timer = setInterval(reloadChats, 2200)
    return () => { stop(); clearInterval(timer) }
  }, [reloadChats])

  useEffect(() => {
    if (shown) setExpandedBots((previous) => previous.has(shown) ? previous : new Map(previous).set(shown, true))
  }, [shown])

  useEffect(() => {
    if (!shown || currentChats === null || view !== 'chat') return
    const found = currentChats.some(({ id }) => id === currentChoice?.id)
    let next: ChatChoice
    if (currentChoice?.waiting) {
      if (!found) return
      next = { id: currentChoice.id }
    } else {
      if (currentChoice?.id === 'new' || found || (!currentChoice && currentChats.length === 0)) return
      next = { id: currentChats[0]?.id ?? 'new' }
    }
    setChatChoices((previous) => previous.get(shown) === currentChoice ? new Map(previous).set(shown, next) : previous)
  }, [shown, view, currentChats, currentChoice])

  const openBotChat = (slug: string, id: number | 'new', waiting = false): void => {
    setTarget(undefined)
    setSelected(slug)
    setView('chat')
    setExpandedBots((previous) => new Map(previous).set(slug, true))
    setChatChoices((previous) => new Map(previous).set(slug, { id, ...(waiting && { waiting: true }) }))
    log('info', 'bot_sidebar_chat_selected', { threadId: id === 'new' ? null : id })
  }

  useEffect(() => {
    if (!shown || view !== 'chat' || requestedChat?.workspace !== shown) return
    const id = requestedChat.id
    setChatChoices((previous) => new Map(previous).set(shown, { id, waiting: true }))
    setExpandedBots((previous) => new Map(previous).set(shown, true))
    useApp.setState({ openChat: null })
    void reloadChats()
    log('info', 'bot_sidebar_chat_selected', { threadId: id })
  }, [shown, view, requestedChat, reloadChats])

  useEffect(() => {
    useApp.setState({ activeBot: shown })
    return () => useApp.setState({ activeBot: null })
  }, [shown])
  // The status bar names it, also after another page took over.
  useEffect(() => {
    if (bot) useApp.setState({ shownBot: bot })
  }, [bot])
  const { reload: reloadBots } = bots

  return (
    <Frame
      sidebar={
        <>
          <SideHeading
            actions={
              <IconButton label={t('New bot')} onClick={() => setCreating(true)}>
                <Plus />
              </IconButton>
            }
          >
            {t('Bots')}
          </SideHeading>
          <div className="worktree-sidebar-scrollbar flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto">
            {sidebarChats.error && <ErrorNote retry={reloadChats}>{sidebarChats.error}</ErrorNote>}
            {list.map((b) => {
              const active = b.slug === shown
              const expanded = expandedBots.get(b.slug) ?? active
              return (
                <BotSidebarChats
                  key={b.slug}
                  bot={b}
                  chats={chatsByBot && (chatsByBot.get(b.slug) ?? NO_CHATS)}
                  active={active}
                  expanded={expanded}
                  currentId={active && view === 'chat' && typeof currentChat === 'number' ? currentChat : null}
                  onOpenBot={() => { setTarget(undefined); setSelected(b.slug) }}
                  onToggle={() => {
                    setExpandedBots((previous) => new Map(previous).set(b.slug, !expanded))
                    log('info', 'bot_sidebar_disclosure_changed', { expanded: !expanded })
                  }}
                  onOpenChat={(id) => openBotChat(b.slug, id)}
                />
              )
            })}
            {groups.data ? (
              <>
                <SideHeading actions={
                  <>
                    <IconButton label={t('Default rules of group chats')} onClick={() => setGroupDialog('rules')}><SlidersHorizontal /></IconButton>
                    <IconButton label={t('New group chat')} disabled={list.length < 2} onClick={() => setGroupDialog('new')}><Plus /></IconButton>
                  </>
                }>
                  {t('Group chats')}
                </SideHeading>
                {rooms.map((room) => (
                  <SideRow key={room.id} active={room === group} icon={<Users className="size-3.5 text-muted-foreground" />}
                    detail={room.running ? t('The bots are talking') : room.members.map((slug) => list.find((b) => b.slug === slug)?.name ?? slug).join(', ')}
                    onClick={() => setSelected(GROUP + room.id)}>
                    {room.title}
                  </SideRow>
                ))}
                {rooms.length === 0 ? (
                  <p className="px-3 py-1 text-xs text-muted-foreground">
                    {list.length < 2 ? t('With two bots or more you can let them talk in one chat.') : t('Let several bots talk in one chat.')}
                  </p>
                ) : null}
              </>
            ) : null}
          </div>
          <div className="flex flex-col py-2">
            <SideRow active={false} icon={<Download className="size-3.5 text-muted-foreground" />} onClick={() => setImporting(true)}>{t('Import bot')}</SideRow>
            <SideRow active={selected === ':runs'} icon={<Network className="size-3.5 text-muted-foreground" />} onClick={() => setSelected(':runs')}>{t('Orchestration')}</SideRow>
            <SideRow active={selected === ':schedules'} icon={<Clock className="size-3.5 text-muted-foreground" />} onClick={() => setSelected(':schedules')}>{t('Automations')}</SideRow>
            <SideRow
              active={selected === HANDOFFS}
              icon={<ArrowRightLeft className="size-3.5 text-muted-foreground" />}
              onClick={() => setSelected(HANDOFFS)}
            >
              {t('Handoffs')}
            </SideRow>
          </div>
        </>
      }
    >
      {bots.error ? <ErrorNote retry={reloadBots}>{bots.error}</ErrorNote> : null}
      {importing && <ImportBot close={() => setImporting(false)} imported={(slug) => {
        setImporting(false)
        setSelected(slug)
        setView('chat')
        reloadBots()
      }} />}
      {groups.data && groupDialog === 'rules' ? <GroupDefaultsDialog list={groups.data} onClose={() => setGroupDialog(null)} onSaved={() => void reloadGroups()} /> : null}
      {groups.data && groupDialog === 'new' ? (
        <GroupDialog bots={list} list={groups.data} onClose={() => setGroupDialog(null)}
          onSaved={(room) => { setGroupDialog(null); void reloadGroups(); setSelected(GROUP + room.id) }} />
      ) : null}
      {group && groups.data ? (
        <GroupChat key={group.id} id={group.id} bots={list} list={groups.data} reloadList={reloadGroups}
          onDeleted={() => { setSelected(null); void reloadGroups() }} />
      ) : selected === ':runs' ? <Orchestration bots={list} /> :
        selected === ':schedules' ? <Schedules bots={list} /> : selected === HANDOFFS ? (
        <HandoffLog bots={list} />
      ) : bot ? (
        <BotView
          key={bot.slug}
          bot={bot}
          bots={list}
          view={view}
          target={target?.slug === bot.slug ? target : undefined}
          setView={(next) => { setTarget(undefined); setView(next) }}
          reloadBots={reloadBots}
          chatNavigation={{
            threads: { data: currentChats, error: null, reload: reloadChats },
            selection: currentChat,
            select: (id, created) => {
              setChatChoices((previous) => previous.get(bot.slug) === currentChoice
                ? new Map(previous).set(bot.slug, { id, ...(created && { waiting: true }) }) : previous)
              log('info', 'bot_sidebar_chat_selection_requested', { threadId: id === 'new' ? null : id, created: !!created })
            }
          }}
          openHistoryChat={(id) => openBotChat(bot.slug, id, true)}
          openItemChat={(id) => { openBotChat(bot.slug, id, true); void reloadChats() }}
          onDeleted={() => {
            useApp.setState({ chat: null, shownBot: null })
            setSelected(null)
            reloadBots()
          }}
        />
      ) : bots.data ? (
        <>
          <ContentHeader>{null}</ContentHeader>
          <Empty icon={<BotIcon />} title={t('No bots')}>
            <div className="grid justify-items-center gap-3">
              {t`Give an agent a role, a memory and a board of its own. Everything stays in a folder on ${thisComputer()}.`}
              <Button size="sm" onClick={() => setCreating(true)}>
                {t('New bot')}
              </Button>
            </div>
          </Empty>
        </>
      ) : null}
      {creating ? (
        <NewBot
          onClose={() => setCreating(false)}
          onCreated={(created) => {
            setCreating(false)
            setSelected(created.slug)
            reloadBots()
          }}
        />
      ) : null}
    </Frame>
  )
}
