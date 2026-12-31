import { lazy, Suspense, useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { call, on, report } from '@/lib/ipc'
import { sidecarBlocked, type Sidecar, type SidecarData } from '@/lib/sidecar'
import { useLoad } from '@/lib/use-load'
import { t } from '@/lib/i18n'
import { ErrorNote, PillTab } from '../shell/simple-controls'
import { SidecarIcon } from './SidecarIcon'
import { SidecarIconButton } from './SidecarIconButton'

import { DeferredMarkdown } from '../chat/DeferredMarkdown'

const SidecarCards = lazy(() => import('./SidecarCards').then(({ SidecarCards }) => ({ default: SidecarCards })))
const SidecarPanelFrame = lazy(() => import('./SidecarPanelFrame').then(({ SidecarPanelFrame }) => ({ default: SidecarPanelFrame })))
const SidecarBlocked = lazy(() => import('./SidecarBlocked').then(({ SidecarBlocked }) => ({ default: SidecarBlocked })))

function LoadingContent() {
  return <p role="status" className="p-3 text-xs text-muted-foreground">{t('Loading sidecar…')}</p>
}

export function SidecarTabs({ all, active, onSelect }: { all: Sidecar[]; active?: string; onSelect: (id: string) => void }) {
  return all.map((sidecar) => (
    <PillTab key={sidecar.id} active={sidecar.id === active} title={sidecar.title} onClick={() => onSelect(sidecar.id)}>
      <SidecarIcon name={sidecar.icon} />
      <span className="max-w-32 truncate">{sidecar.title}</span>
    </PillTab>
  ))
}

const when = (value: string | number): string => {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString()
}

function StaticContent({ sidecar, onChanged }: { sidecar: Sidecar; onChanged: () => void }) {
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
      report(t('Could not refresh the sidecar'), error)
    } finally {
      setBusy(false)
      await reload()
    }
  }
  const data = content.data
  const cards = data?.mode === 'cards' ? data.cards : null
  const blocked = sidecarBlocked(sidecar)
  return <>
    <div className="flex min-h-9 shrink-0 items-center gap-2 border-b border-border px-3 text-xs">
      <h2 className="min-w-0 truncate font-medium">{sidecar.title}</h2>
      {sidecar.sample || cards?.isSample ? <span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-xs font-medium text-secondary-foreground">{t('Sample Data')}</span> : null}
      <span className="min-w-0 flex-1 truncate text-right text-2xs text-muted-foreground">
        {cards?.updatedAt != null ? when(cards.updatedAt) : null}
      </span>
      {(sidecar.refresh || sidecar.refreshCommand) && sidecar.trusted && !blocked &&
        <SidecarIconButton label={t('Refresh sidecar')} disabled={busy} onClick={() => void refresh()}>
          <RefreshCw className={busy ? 'motion-safe:animate-spin' : undefined} />
        </SidecarIconButton>}
    </div>
    {blocked && <Suspense fallback={<LoadingContent />}><SidecarBlocked sidecar={sidecar} onChanged={onChanged} /></Suspense>}
    {failed && <ErrorNote>{failed}</ErrorNote>}
    {content.error && <ErrorNote retry={reload}>{content.error}</ErrorNote>}
    {data?.mode === 'html' ? (
      <iframe title={sidecar.title} sandbox="" referrerPolicy="no-referrer" srcDoc={data.html}
        className="min-h-0 w-full flex-1 border-0 bg-white" />
    ) : data && (
      <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto">
        <Suspense fallback={<LoadingContent />}>
          {data.mode === 'cards' ? <SidecarCards cards={data.cards} sidecar={sidecar} onChanged={() => void reload()} /> :
            data.mode === 'markdown' ? <div className="p-3"><DeferredMarkdown text={data.markdown} /></div> : null}
        </Suspense>
      </div>
    )}
  </>
}

/** One sidecar, shared by the Dock and the independent window. */
export function SidecarContent({ sidecar, onChanged }: { sidecar: Sidecar; onChanged: () => void }) {
  if (sidecar.enabled !== true) return null
  if (sidecar.checking) return <p role="status" className="p-3 text-xs text-muted-foreground">{t('Checking package files…')}</p>
  return <div className="flex min-h-0 flex-1 flex-col">
    {sidecar.problem ? <ErrorNote>{sidecar.problem}</ErrorNote> : sidecar.mode !== 'panel' ?
      <StaticContent sidecar={sidecar} onChanged={onChanged} /> :
      sidecarBlocked(sidecar) || !sidecar.trusted ?
        <Suspense fallback={<LoadingContent />}><SidecarBlocked sidecar={sidecar} onChanged={onChanged} /></Suspense> :
        <Suspense fallback={<LoadingContent />}><SidecarPanelFrame sidecar={sidecar} onChanged={onChanged} /></Suspense>}
  </div>
}
