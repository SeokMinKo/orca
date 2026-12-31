import { useState } from 'react'
import { ExternalLink, MessageCircleQuestion, TrendingDown, TrendingUp } from 'lucide-react'
import { NativeButton as Button } from '@/components/ui/native-button'
import { inputBase } from '@/components/ui/input-base'
import { ImeInput } from '@/lib/text-input/ime/ime-text-field'
import { clsx } from 'clsx'
import { call, errorText, report } from '@/lib/ipc'
import { t } from '@/lib/i18n'
import { allowedAction, askBot, botPrompt, httpAddress, runSidecarAction, sidecarBlocked,
  type Card, type Cards, type CardSection, type Cell, type Metric, type Sidecar } from '@/lib/sidecar'
import { SidecarIcon } from './SidecarIcon'

const cell = (value: Cell): string => value == null ? '' : String(value)
const words = (values: unknown[]): string => values.filter((value) => value != null).join(' ').toLowerCase()

function CardBadge({ children }: { children: string }) {
  return <span data-slot="badge" data-variant="compactMuted"
    className="inline-flex w-fit shrink-0 items-center justify-center overflow-hidden rounded-full border border-border px-2 py-0.5 text-2xs font-medium whitespace-nowrap text-muted-foreground">
    {children}
  </span>
}

function Metrics({ items }: { items?: Metric[] }) {
  if (!items?.length) return null
  return <dl className="grid gap-1 text-xs">
    {items.map(({ label, value, unit, trend, tone }, index) => <div key={index} className="flex flex-wrap items-baseline gap-x-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={clsx('flex items-center gap-1 break-all font-medium tabular-nums',
        tone === 'warning' && 'text-status-warning-text', tone === 'error' && 'text-destructive')}>
        {cell(value)}{unit && <span>{unit}</span>}
        {trend === 'up' ? <TrendingUp aria-label={t('Up')} className="size-3" /> :
          trend === 'down' ? <TrendingDown aria-label={t('Down')} className="size-3" /> : null}
      </dd>
    </div>)}
  </dl>
}

function ActionButtons({ ids, sidecar, onChanged }: { ids?: string[]; sidecar: Sidecar; onChanged: () => void }) {
  const [running, setRunning] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{ message: string; failed?: boolean } | null>(null)
  const actions = ids?.flatMap((id) => {
    const action = allowedAction(sidecar, id)
    return action ? [action] : []
  })
  if (!actions?.length) return null
  const run = async (id: string) => {
    setRunning(id)
    setFeedback(null)
    try {
      const result = await runSidecarAction(sidecar, id)
      if (result.kind === 'open_url') {
        if (!httpAddress(result.url)) throw new Error(t('Use an HTTP or HTTPS URL'))
        await call('open_external', { url: result.url })
      } else if (result.kind === 'ask_bot') {
        if (!botPrompt(result.prompt)) throw new Error(t('Enter a question of up to 8 KB'))
        if (!await askBot(result.bot, result.prompt)) throw new Error(t('Could not send the question'))
      } else {
        setFeedback({ message: result.output || t('Action completed') })
        onChanged()
      }
    } catch (error) {
      report(t('Could not run the sidecar action'), error)
      setFeedback({ message: errorText(error), failed: true })
    } finally {
      setRunning(null)
    }
  }
  return <div className="grid gap-1">
    <div className="flex flex-wrap gap-1">
      {actions.map((action) => <Button key={action.id} size="xs" variant="outline" disabled={running !== null}
        aria-busy={running === action.id} onClick={() => void run(action.id)}>
        <SidecarIcon name={action.icon} />{running === action.id ? t('Working…') : action.label}
      </Button>)}
    </div>
    {feedback && <p role={feedback.failed ? 'alert' : 'status'} className="break-words whitespace-pre-wrap text-xs">{feedback.message}</p>}
  </div>
}

function CardRow({ card, sidecar, onChanged }: { card: Card; sidecar: Sidecar; onChanged: () => void }) {
  const legacy = sidecar.schemaVersion == null || sidecar.schemaVersion === 1
  const authorized = sidecar.trusted && !sidecarBlocked(sidecar)
  const url = httpAddress(card.url) && (legacy || authorized && sidecar.permissions?.openUrl) ? card.url : null
  const prompt = card.promptForBot && (legacy || authorized && sidecar.permissions?.askBot && botPrompt(card.promptForBot))
    ? card.promptForBot : null
  const bot = sidecar.botSlug ?? null
  return (
    <li className="group grid gap-1 rounded-md border border-border bg-card p-2.5 text-xs">
      <div className="flex items-start gap-2">
        <span className="min-w-0 flex-1 font-medium break-words select-text">{card.title}</span>
        {card.badge && <CardBadge>{card.badge}</CardBadge>}
        {card.time && <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">{card.time}</span>}
      </div>
      {card.subtitle && <p className="break-words text-muted-foreground select-text">{card.subtitle}</p>}
      <Metrics items={card.fields} />
      {card.tags?.length ? <div className="flex flex-wrap gap-1">
        {card.tags.map((tag) => <CardBadge key={tag}>{tag}</CardBadge>)}
      </div> : null}
      {(url || prompt) && <div className="flex flex-wrap gap-1">
        {prompt && <Button size="xs" variant="outline" title={prompt} onClick={() => void askBot(bot, prompt)}>
          <MessageCircleQuestion />{bot ? t('Ask Bot') : t('Send to Chat')}
        </Button>}
        {url && <Button size="xs" variant="ghost" title={url}
          onClick={() => call('open_external', { url }).catch((error) => report(t('Could not open the link'), error))}>
          <ExternalLink />{t('Open')}
        </Button>}
      </div>}
      <ActionButtons ids={card.actions} sidecar={sidecar} onChanged={onChanged} />
    </li>
  )
}

function Section({ section, query, tag, sidecar, onChanged }: {
  section: CardSection; query: string; tag: string | null; sidecar: Sidecar; onChanged: () => void
}) {
  const [collapsed, setCollapsed] = useState(section.collapsed ?? false)
  const items = section.items.filter((card) =>
    (!tag || card.tags?.includes(tag)) &&
    words([card.title, card.subtitle, card.badge, card.time, ...(card.tags ?? []),
      ...(card.fields ?? []).flatMap((field) => [field.label, field.value, field.unit])]).includes(query))
  const rows = section.table?.rows.filter((row) => words(row).includes(query))
  const heading = <><SidecarIcon name={section.icon} />{section.title}</>
  return <section aria-label={section.title}>
    <h3 className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
      {section.collapsed === undefined ? heading :
        <Button size="xs" variant="ghost" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>{heading}</Button>}
      <span className="font-normal tabular-nums">{items.length}</span>
    </h3>
    {!collapsed && <div className="grid gap-2">
      <Metrics items={section.metrics} />
      {section.table && <div className="overflow-x-auto"><table className="w-full text-left text-xs">
        <thead><tr>{section.table.columns.map((name, index) =>
          <th key={index} scope="col" className="border-b border-border p-1 font-medium">{name}</th>)}</tr></thead>
        <tbody>{rows?.map((row, index) => <tr key={index}>
          {row.map((value, column) => <td className="border-b border-border p-1" key={column}>{cell(value)}</td>)}
        </tr>)}</tbody>
      </table></div>}
      {items.length ? <ul className="grid gap-1.5">
        {items.map((card, index) => <CardRow key={card.id ?? index} card={card} sidecar={sidecar} onChanged={onChanged} />)}
      </ul> : !section.table && <p className="text-2xs text-muted-foreground">{query || tag ? t('No matching cards') : t('Nothing here')}</p>}
    </div>}
  </section>
}

export function SidecarCards({ cards, sidecar, onChanged }: { cards: Cards; sidecar: Sidecar; onChanged: () => void }) {
  const [search, setSearch] = useState('')
  const [tag, setTag] = useState<string | null>(null)
  const tags = cards.filters ? [...new Set(cards.sections.flatMap(({ items }) => items.flatMap((card) => card.tags ?? [])))].sort() : []
  return <div className="grid gap-4 p-3">
    {cards.summary && <p className="break-words text-xs text-muted-foreground select-text">{cards.summary}</p>}
    {cards.search && <ImeInput data-slot="input" dir="auto" className={inputBase} type="search" value={search} aria-label={t('Search cards')} placeholder={t('Search cards')}
      onChange={(event) => setSearch(event.target.value)} />}
    {tags.length > 0 && <div role="group" aria-label={t('Card filters')} className="flex flex-wrap gap-1">
      {tags.map((value) => <Button key={value} size="xs" variant={tag === value ? 'secondary' : 'outline'}
        aria-pressed={tag === value} onClick={() => setTag(tag === value ? null : value)}>{value}</Button>)}
    </div>}
    <Metrics items={cards.metrics} />
    <ActionButtons ids={cards.actions} sidecar={sidecar} onChanged={onChanged} />
    {cards.sections.map((section, index) => <Section key={section.id ?? index} section={section}
      query={cards.search ? search.trim().toLowerCase() : ''} tag={tag && tags.includes(tag) ? tag : null} sidecar={sidecar} onChanged={onChanged} />)}
  </div>
}
