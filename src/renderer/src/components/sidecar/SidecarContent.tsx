import { lazy, Suspense, useEffect, useState } from 'react'
import { ExternalLink, MessageCircleQuestion, RefreshCw, ShieldAlert } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/class-names'
import { call, on, report } from '@/lib/ipc'
import { askBot, type Card, type Cards, type Sidecar, type SidecarData } from '@/lib/sidecar'
import { useLoad } from '@/lib/use-load'
import { ErrorNote, IconButton, PillTab } from '../shell/common'

// Most sidecars are cards, and the parser would weigh on the separate window.
const Markdown = lazy(() => import('../chat/Markdown').then((module) => ({ default: module.Markdown })))

export function SidecarTabs({ all, active, onSelect }: { all: Sidecar[]; active?: string; onSelect: (id: string) => void }) {
  return all.map((sidecar) => (
    <PillTab key={sidecar.id} active={sidecar.id === active} title={sidecar.title} onClick={() => onSelect(sidecar.id)}>
      <span className="max-w-32 truncate">{sidecar.title}</span>
    </PillTab>
  ))
}

function CardRow({ card, bot }: { card: Card; bot: string | null }) {
  const { url, promptForBot: prompt } = card
  return (
    <li className="group grid gap-1 rounded-md border border-border bg-card p-2.5 text-xs shadow-xs">
      <div className="flex items-start gap-2">
        <span className="min-w-0 flex-1 font-medium break-words select-text">{card.title}</span>
        {card.badge ? <Badge variant="compactMuted">{card.badge}</Badge> : null}
        {card.time ? <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">{card.time}</span> : null}
      </div>
      {card.subtitle ? <p className="break-words text-muted-foreground select-text">{card.subtitle}</p> : null}
      {url || prompt ? (
        <div className="flex flex-wrap gap-1">
          {prompt ? (
            // The text comes from a file, so it can be read before it is sent.
            <Button size="xs" variant="outline" title={prompt} onClick={() => void askBot(bot, prompt)}>
              <MessageCircleQuestion />
              {bot ? 'Ask Bot' : 'Send to Chat'}
            </Button>
          ) : null}
          {url ? (
            <Button size="xs" variant="ghost" title={url}
              onClick={() => call('open_external', { url }).catch((e) => report('Could not open the link', e))}>
              <ExternalLink />
              Open
            </Button>
          ) : null}
        </div>
      ) : null}
    </li>
  )
}

function CardsView({ cards, bot }: { cards: Cards; bot: string | null }) {
  return (
    <div className="grid gap-4 p-3">
      {cards.summary ? <p className="text-xs break-words text-muted-foreground select-text">{cards.summary}</p> : null}
      {cards.sections.map((section, index) => (
        <section key={section.id ?? index} aria-label={section.title}>
          <h3 className="mb-1.5 text-xs font-semibold text-muted-foreground">
            {section.title} <span className="font-normal tabular-nums">{section.items.length}</span>
          </h3>
          <ul className="grid gap-1.5">
            {section.items.map((card, i) => <CardRow key={card.id ?? i} card={card} bot={bot} />)}
          </ul>
          {section.items.length === 0 ? <p className="text-2xs text-muted-foreground">Nothing here</p> : null}
        </section>
      ))}
    </div>
  )
}

const when = (value: string | number): string => {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString()
}

function Trust({ sidecar, onChanged }: { sidecar: Sidecar; onChanged: () => void }) {
  const approve = (): void => {
    call('sidecar_trust_approve', { id: sidecar.id, sha256: sidecar.sha256 })
      .catch((e) => report('Could not trust this command', e))
      .finally(onChanged)
  }
  return (
    <div role="status" className="m-3 mb-0 grid gap-2 rounded-md border border-border bg-muted/50 p-3 text-xs">
      <p className="flex items-center gap-1.5 font-medium">
        <ShieldAlert className="size-3.5 shrink-0" />
        This sidecar wants to run a command
      </p>
      <pre className="scrollbar-sleek max-h-32 overflow-auto rounded bg-editor-surface p-2 font-mono text-2xs break-all whitespace-pre-wrap select-text">
        {sidecar.refreshCommand}
      </pre>
      <p className="text-muted-foreground">It runs with your account. If it changes, you are asked again.</p>
      <Button size="xs" className="justify-self-start" onClick={approve}>Trust Sidecar Command</Button>
    </div>
  )
}

/** One sidecar, the same in the main window and in its own. */
export function SidecarContent({ sidecar, onChanged }: { sidecar: Sidecar; onChanged: () => void }) {
  const { id } = sidecar
  const content = useLoad(`sidecar:${id}:${sidecar.mode}:${sidecar.dataFile}`, () => call<SidecarData>('sidecar_read', { id }))
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const { reload } = content
  useEffect(() => on('sidecar://changed', (change) => {
    if (change.all || change.ids.includes(id)) {
      setFailed(change.error ?? null)
      void reload()
    }
  }), [id, reload])
  const refresh = async (): Promise<void> => {
    setBusy(true)
    try {
      await call('sidecar_refresh', { id })
      setFailed(null)
    } catch (error) {
      report('Could not refresh the sidecar', error)
    } finally {
      setBusy(false)
      await reload()
    }
  }
  const data = content.data
  const cards = data?.mode === 'cards' ? data.cards : null
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-9 shrink-0 items-center gap-2 border-b border-border px-3 text-xs">
        <h2 className="min-w-0 truncate font-medium">{sidecar.title}</h2>
        {sidecar.sample || cards?.isSample ? <Badge variant="secondary">Sample Data</Badge> : null}
        <span className="min-w-0 flex-1 truncate text-right text-2xs text-muted-foreground">
          {cards?.updatedAt != null ? when(cards.updatedAt) : null}
        </span>
        {sidecar.refreshCommand && sidecar.trusted ? (
          <IconButton label="Refresh sidecar" side="bottom" disabled={busy} onClick={() => void refresh()}>
            <RefreshCw className={cn(busy && 'animate-spin')} />
          </IconButton>
        ) : null}
      </div>
      {sidecar.refreshCommand && !sidecar.trusted ? <Trust sidecar={sidecar} onChanged={onChanged} /> : null}
      {failed ? <ErrorNote>{failed}</ErrorNote> : null}
      {content.error ? <ErrorNote retry={reload}>{content.error}</ErrorNote> : null}
      {data?.mode === 'html' ? (
        // The core removed everything active; the empty sandbox would stop it as well.
        <iframe title={sidecar.title} sandbox="" referrerPolicy="no-referrer" srcDoc={data.html}
          className="min-h-0 w-full flex-1 border-0 bg-white" />
      ) : data ? (
        <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto">
          {data.mode === 'cards' ? <CardsView cards={data.cards} bot={sidecar.botSlug ?? null} /> : (
            <div className="p-3"><Suspense><Markdown text={data.markdown} /></Suspense></div>
          )}
        </div>
      ) : null}
    </div>
  )
}
