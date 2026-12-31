import { Decision } from './Decisions'
import { local } from '@/lib/local'
import { useEffect, useState } from 'react'
import { ArrowRightLeft, MessageSquare, Play, Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { timeAgo } from '@/lib/format'
import { call, errorText, report, type Bot, type BotItem, type ItemStatus } from '@/lib/ipc'
import { t } from '@/lib/i18n'
import { DeferredMarkdown as Markdown } from '../chat/DeferredMarkdown'
import { ErrorNote, Field, FormDialog, IconButton } from '../shell/common'

export const STATUSES: { status: ItemStatus; label: string }[] = [
  { status: 'planned', label: t('Planned') },
  { status: 'in_progress', label: t('In progress') },
  { status: 'needs_you', label: t('Needs you') },
  { status: 'waiting', label: t('Waiting') },
  { status: 'cancelled', label: t('Cancelled') },
  { status: 'done', label: t('Done') }
]

type Work = (title: string, action: () => Promise<unknown>) => Promise<boolean>

function NewItem({ bot, onClose, onSaved }: { bot: string; onClose: () => void; onSaved: () => void }) {
  const [title, setTitle] = useState('')
  const [detail, setDetail] = useState('')
  const [error, setError] = useState<string | null>(null)
  return (
    <FormDialog
      title={t('New item')}
      submit={t('Add item')}
      disabled={!title.trim()}
      error={error}
      onClose={onClose}
      onSubmit={() => {
        call('item_create', { bot, title, detail }).then(
          () => {
            onSaved()
            onClose()
          },
          (e) => setError(errorText(e))
        )
      }}
    >
      <Field label={t('Title')}>
        <Input autoFocus value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
      </Field>
      <Field label={t('Details')}>
        <Textarea rows={5} value={detail} onChange={(e) => setDetail(e.target.value)} />
      </Field>
    </FormDialog>
  )
}

export function HandoffDialog({
  from,
  bots,
  title: initial = '',
  body: initialBody = '',
  onClose,
  onSaved
}: {
  from: Bot
  bots: Bot[]
  title?: string
  body?: string
  onClose: () => void
  onSaved: () => void
}) {
  const others = bots.filter((bot) => bot.slug !== from.slug)
  const [to, setTo] = useState(others[0]?.slug ?? '')
  const [title, setTitle] = useState(initial)
  const [body, setBody] = useState(initialBody)
  const [error, setError] = useState<string | null>(null)
  return (
    <FormDialog
      title={t`Hand off from ${from.name}`}
      description={t("Adds an item to the other bot's board and records the handoff.")}
      submit={t('Hand off')}
      disabled={!to || !title.trim()}
      error={error}
      onClose={onClose}
      onSubmit={() => {
        call('handoff_create', { from: from.slug, to, title, body }).then(
          () => {
            toast.success(t`Handed off to ${others.find((bot) => bot.slug === to)?.name}`)
            onSaved()
            onClose()
          },
          (e) => setError(errorText(e))
        )
      }}
    >
      <Field label={t('To')}>
        <Select value={to} onValueChange={setTo}>
          <SelectTrigger size="sm" aria-label={t('To')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {others.map((bot) => (
              <SelectItem key={bot.slug} value={bot.slug}>
                {bot.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <Field label={t('Title')}>
        <Input value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
      </Field>
      <Field label={t('Context')}>
        <Textarea rows={5} value={body} onChange={(e) => setBody(e.target.value)} />
      </Field>
    </FormDialog>
  )
}

function ItemDialog({
  item,
  work,
  onClose,
  onRun,
  onHandoff
}: {
  item: BotItem
  work: Work
  onClose: () => void
  onRun: () => void
  onHandoff: (() => void) | null
}) {
  const [title, setTitle] = useState(item.title)
  const [detail, setDetail] = useState(item.detail)
  const [comment, setComment] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [status, setStatus] = useState(item.status)
  const addComment = async (): Promise<void> => {
    if (await work(t('Could not add the comment'), () => call('item_comment', { id: item.id, body: comment }))) {
      setComment((now) => (now === comment ? '' : now))
    }
  }
  return (
    <FormDialog
      wide
      title={t('Item')}
      submit={t('Save')}
      disabled={!title.trim()}
      onClose={onClose}
      onSubmit={async () => {
        if (await work(t('Could not save the item'), () => call('item_update', { id: item.id, title, detail, status }))) {
          onClose()
        }
      }}
      extra={
        <div className="mr-auto flex gap-1">
          <IconButton
            label={t('Delete item')}
            size="icon-sm"
            onClick={() => setDeleting(true)}
          >
            <Trash2 />
          </IconButton>
          {onHandoff ? (
            <Button type="button" variant="outline" onClick={onHandoff}>
              <ArrowRightLeft />
              {t('Hand off')}
            </Button>
          ) : null}
          <Button type="button" variant="outline" disabled={item.status === 'in_progress'} onClick={onRun}>
            <Play />
            {t('Run')}
          </Button>
        </div>
      }
    >
      <div className="flex items-end gap-3">
        <div className="flex-1">
          <Field label={t('Title')}>
            <Input value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
          </Field>
        </div>
        <Select value={status} onValueChange={(next) => setStatus(next as ItemStatus)}>
          <SelectTrigger aria-label={t('Status')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {STATUSES.filter((s) => s.status !== 'needs_you' || item.status === 'needs_you').map(({ status: value, label }) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <Field label={t('Details')}>
        <Textarea rows={4} value={detail} onChange={(e) => setDetail(e.target.value)} />
      </Field>
      <section aria-label={t('Comments')} className="grid gap-2">
        <h3 className="text-sm font-medium">{t('Comments')}</h3>
        <ol className="scrollbar-sleek grid max-h-56 gap-2 overflow-y-auto">
          {item.comments.map((c) => (
            <li key={c.id} className="rounded-md bg-muted/60 p-2.5 text-xs select-text">
              <p className="mb-1 text-2xs text-muted-foreground">
                {c.author} · {timeAgo(c.createdAt)}
              </p>
              <Markdown text={c.body} />
            </li>
          ))}
        </ol>
        <div className="flex gap-2">
          <Input
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            aria-label={t('New comment')}
            placeholder={t('Add a comment')}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                // Enter would otherwise save and close the whole item.
                e.preventDefault()
                if (comment.trim()) {
                  void addComment()
                }
              }
            }}
          />
          <Button type="button" variant="secondary" disabled={!comment.trim()} onClick={() => void addComment()}>
            {t('Comment')}
          </Button>
        </div>
      </section>
      {deleting ? (
        <FormDialog title={t('Delete this item?')} submit={t('Delete')} destructive onClose={() => setDeleting(false)}
          description={t`“${item.title}” and its comments are removed for good.`}
          onSubmit={async () => {
            setDeleting(false)
            if (await work(t('Could not delete the item'), () => call('item_delete', { id: item.id }))) onClose()
          }} />
      ) : null}
    </FormDialog>
  )
}

export function ItemBoard({
  target,
  bot,
  bots,
  items,
  error,
  reload,
  onRan
}: {
  bot: Bot
  bots: Bot[]
  target?: { item?: number }
  items: BotItem[]
  error: string | null
  reload: () => Promise<void>
  onRan: (threadId: number) => void
}) {
  const [open, setOpen] = useState<number | 'new' | null>(null)
  useEffect(() => {
    if (target?.item) setOpen(target.item)
  }, [target])
  const [handoff, setHandoff] = useState<BotItem | null>(null)
  const item = items.find((i) => i.id === open)

  const work: Work = async (title, action) => {
    try {
      await action()
      return true
    } catch (e) {
      report(title, e)
      return false
    } finally {
      await reload()
    }
  }
  const run = (target: BotItem): void => {
    void work(t('Could not start the item'), async () => {
      const { threadId } = await call<{ threadId: number }>('item_run', { id: target.id })
      onRan(threadId)
    })
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {error ? <ErrorNote retry={() => void reload()}>{error}</ErrorNote> : null}
      <div className="flex flex-wrap items-center gap-3 px-4 pt-3">
        <p className="min-w-40 flex-1 text-xs text-muted-foreground">
          {t`Run gives an item to ${bot.name}. The answer comes back as a comment and waits for you.`}
        </p>
        <Button size="sm" onClick={() => setOpen('new')}>
          <Plus />
          {t('New item')}
        </Button>
      </div>
      <div className="scrollbar-sleek grid min-h-0 flex-1 auto-rows-[minmax(max-content,1fr)] grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-3 overflow-x-hidden overflow-y-auto p-4 pb-6">
        {STATUSES.filter((s) => !['needs_you', 'cancelled'].includes(s.status) || items.some((i) => i.status === s.status)).map(({ status, label }) => {
          const column = items.filter((i) => i.status === status)
          return (
            <section key={status} aria-label={label} className="flex min-h-56 flex-col rounded-lg bg-muted/50">
              <h3 className="px-3 pt-2.5 pb-1.5 text-xs font-semibold text-muted-foreground">
                {label} <span className="font-normal tabular-nums">{column.length}</span>
              </h3>
              <ul className="flex flex-col gap-2 px-2 pb-3">
                {column.map((i) => (
                  <li key={i.id} className="group relative rounded-md border border-border bg-card">
                    <button
                      type="button"
                      onClick={() => setOpen(i.id)}
                      className="grid w-full gap-1 rounded-md p-2.5 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className="pr-5 font-medium wrap-anywhere">{i.title}</span>
                      {i.detail ? <span className="line-clamp-2 break-words text-muted-foreground">{i.detail}</span> : null}
                      <span className="flex items-center gap-2 text-2xs text-muted-foreground tabular-nums">
                        {timeAgo(i.updatedAt)}
                        {i.comments.length > 0 ? (
                          <span className="flex items-center gap-1">
                            <MessageSquare className="size-3" />
                            {i.comments.length}
                          </span>
                        ) : null}
                      </span>
                    </button>
                    {status === 'needs_you' && <Decision question={i.ask || i.title} options={i.askOptions}
                      answer={async (value) => { await local.answer(i.id, value); await reload() }} />}
                    {status === 'planned' ? (
                      <IconButton label={t`Run ${i.title}`} className="absolute top-1.5 right-1.5" onClick={() => run(i)}>
                        <Play />
                      </IconButton>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          )
        })}
      </div>
      {open === 'new' ? <NewItem bot={bot.slug} onClose={() => setOpen(null)} onSaved={() => void reload()} /> : null}
      {item && !handoff ? (
        <ItemDialog
          key={`${item.id}:${item.status}`}
          item={item}
          work={work}
          onClose={() => setOpen(null)}
          onRun={() => {
            setOpen(null)
            run(item)
          }}
          onHandoff={bots.length > 1 ? () => setHandoff(item) : null}
        />
      ) : null}
      {handoff ? (
        <HandoffDialog
          from={bot}
          bots={bots}
          title={handoff.title}
          body={handoff.detail}
          onClose={() => {
            setHandoff(null)
            setOpen(null)
          }}
          onSaved={() => void reload()}
        />
      ) : null}
    </div>
  )
}
