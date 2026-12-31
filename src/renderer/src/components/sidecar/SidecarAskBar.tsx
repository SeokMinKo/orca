import { useState } from 'react'
import { SendHorizontal } from 'lucide-react'
import { NativeButton } from '@/components/ui/native-button'
import { call, report, type Bot, type TurnOptions } from '@/lib/ipc'
import { askBot, type View } from '@/lib/sidecar'
import { ImeTextarea } from '@/lib/text-input/ime/ime-text-field'
import { useLoad } from '@/lib/use-load'
import { t } from '@/lib/i18n'
import { ContextChip } from './ContextChip'

const CHAT = ':chat'

/** Asks about what is on screen, which goes along unless the user leaves it out. Shared by both windows. */
export function SidecarAskBar({ preferred, view }: { preferred: string | null; view: View | null }) {
  const bots = useLoad('sidecar-bots', () => call<Bot[]>('bots_list'))
  const [chosen, setChosen] = useState<string | null>(null)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  // Leaving it out is for one question about one view.
  const [without, setWithout] = useState<string | null>(null)
  const included = view !== null && without !== view.label
  const known = (slug: string | null) => bots.data?.some((bot) => bot.slug === slug)
  const target = chosen ?? (known(preferred) ? preferred! : CHAT)
  const send = async (): Promise<void> => {
    const prompt = text.trim()
    if (!prompt || busy) return
    setBusy(true)
    try {
      const options: TurnOptions | undefined = view ? included ? { context: await view.read(), includeContext: true } : { includeContext: false } : undefined
      if (await askBot(target === CHAT ? null : target, prompt, options)) {
        setText((now) => (now.trim() === prompt ? '' : now))
        setWithout(null)
      }
    } catch (error) {
      // Never the question alone while the chip says otherwise.
      report(t('Could not attach what you see'), error)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form className="grid shrink-0 grid-cols-1 gap-1.5 border-t border-border p-2" onSubmit={(event) => {
      event.preventDefault()
      void send()
    }}>
      {view && <ContextChip key={view.label} view={view} included={included} disabled={busy} toggle={() => setWithout(included ? view.label : null)} />}
      <ImeTextarea aria-label={t('Question')} value={text} rows={2} placeholder={t('Ask about what you see here')}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            void send()
          }
        }}
        className="scrollbar-sleek field-sizing-content max-h-32 min-h-12 resize-none rounded-md border border-input bg-background px-2 py-1.5 text-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring" />
      <div className="flex items-center gap-1.5">
        {/* The system's own menu; the styled one would add megabytes to this small window. */}
        <select aria-label={t('Send to')} value={target} onChange={(event) => setChosen(event.target.value)}
          className="h-6 min-w-0 rounded-md border border-input bg-background px-1.5 text-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/60">
          <option value={CHAT}>{t('Worktree chat')}</option>
          {bots.data?.map((bot) => <option key={bot.slug} value={bot.slug}>{bot.name}</option>)}
        </select>
        <div className="flex-1" />
        <NativeButton type="submit" className="shrink-0" size="xs" disabled={busy || !text.trim()}>
          <SendHorizontal />
          {target === CHAT ? t('Send to Chat') : t('Ask Bot')}
        </NativeButton>
      </div>
    </form>
  )
}
