import { useState } from 'react'
import { ArrowDown, ArrowUp } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { call, errorText, log } from '@/lib/ipc'
import { type Sidecar, useSidecars } from '@/lib/sidecar'
import { t } from '@/lib/i18n'
import { ErrorNote, FormDialog, IconButton } from '../shell/common'
import { SidecarIcon } from '../sidecar/SidecarIcon'
import { SidecarTrustReview } from '../sidecar/SidecarTrustReview'
import { Group } from './rows'

type Validation = { valid: boolean; problem?: string }
type ImportSource = 'folder' | 'zip' | 'path'

export function SidecarPluginSettings() {
  const plugins = useSidecars()
  const all = plugins.data ?? []
  const [path, setPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [review, setReview] = useState<Sidecar | null>(null)
  const [remove, setRemove] = useState<Sidecar | null>(null)

  const mutate = async (operation: string, action: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      await action()
      await plugins.reload()
    } catch (failure) {
      log('warn', 'sidecar_management_failed', { operation, reason: errorText(failure) })
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }
  const install = (source: ImportSource) => mutate('import', async () => {
    const sourcePath = source === 'path' ? path.trim() : await call<string | null>('sidecar_pick', { kind: source })
    if (!sourcePath) return
    const validation = await call<Validation>('sidecar_validate', { sourcePath })
    if (!validation.valid) throw new Error(validation.problem ?? t('Invalid sidecar package'))
    await call('sidecar_install', { sourcePath })
    if (source === 'path') setPath('')
  })
  const move = (index: number, step: number) => {
    const ids = all.filter((sidecar) => !sidecar.problem).map((sidecar) => sidecar.id)
    const next = index + step
    if (next < 0 || next >= ids.length) return
    ;[ids[index], ids[next]] = [ids[next], ids[index]]
    void mutate('reorder', () => call('sidecar_reorder', { ids }))
  }
  const movable = all.filter((sidecar) => !sidecar.problem)
  return <Group title={t('Sidecar plugins')}>
    <div className="grid gap-2 py-4">
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void install('folder')}>{t('Import Folder')}</Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void install('zip')}>{t('Import ZIP')}</Button>
      </div>
      <form className="flex flex-wrap gap-2" onSubmit={(event) => { event.preventDefault(); if (!busy && path.trim()) void install('path') }}>
        <Input className="min-w-40 flex-1" aria-label={t('Package path')} placeholder={t('Local folder or ZIP path')} value={path}
          onChange={(event) => setPath(event.target.value)} />
        <Button size="sm" type="submit" variant="outline" disabled={busy || !path.trim()}>{t('Import Path')}</Button>
      </form>
      {plugins.error && <ErrorNote retry={plugins.reload}>{plugins.error}</ErrorNote>}
      {error && !remove && <ErrorNote>{error}</ErrorNote>}
      {plugins.data && !all.length && <p className="text-xs text-muted-foreground">{t('No plugins installed.')}</p>}
      <ul className="divide-y divide-border">
        {all.map((sidecar) => {
          const index = movable.indexOf(sidecar)
          return <li key={sidecar.id} className="grid gap-2 py-3 last:pb-0">
            <div className="flex flex-wrap items-center gap-2">
              <SidecarIcon name={sidecar.icon} />
              <h3 className="min-w-0 flex-1 break-words text-sm font-medium">{sidecar.title}</h3>
              {sidecar.mode && <Badge variant="compactMuted">{sidecar.mode}</Badge>}
              {sidecar.reason && <Badge variant="compactMuted">{sidecar.reason}</Badge>}
              <label className="flex items-center gap-2 text-xs">
                {sidecar.enabled ? t('Enabled') : t('Disabled')}
                <Switch aria-label={`${sidecar.enabled ? t('Disable') : t('Enable')} ${sidecar.title}`} checked={sidecar.enabled}
                  disabled={busy || Boolean(sidecar.problem)}
                  onCheckedChange={(enabled) => void mutate('set_enabled', () => call('sidecar_set_enabled', { id: sidecar.id, enabled }))} />
              </label>
            </div>
            <p className="break-words text-xs text-muted-foreground">{[sidecar.id, sidecar.version, sidecar.author].filter(Boolean).join(' · ')}</p>
            {sidecar.description && <p className="text-xs">{sidecar.description}</p>}
            {sidecar.problem && <ErrorNote>{sidecar.problem}</ErrorNote>}
            <div className="flex flex-wrap items-center gap-1">
              <IconButton label={t`Move ${sidecar.title} up`} disabled={busy || index <= 0} onClick={() => move(index, -1)}><ArrowUp /></IconButton>
              <IconButton label={t`Move ${sidecar.title} down`} disabled={busy || index < 0 || index >= movable.length - 1} onClick={() => move(index, 1)}><ArrowDown /></IconButton>
              <Button size="xs" variant="outline" aria-label={t`Review ${sidecar.title}`} disabled={busy || Boolean(sidecar.problem)}
                onClick={() => setReview(sidecar)}>{t('Review Package')}</Button>
              <Button size="xs" variant="ghost" aria-label={t`Remove ${sidecar.title}`} disabled={busy} onClick={() => {
                setError(null)
                setRemove(sidecar)
              }}>{t('Remove')}</Button>
            </div>
          </li>
        })}
      </ul>
    </div>
    {review && <SidecarTrustReview sidecar={review} onChanged={() => void plugins.reload()} onClose={() => setReview(null)} />}
    {remove && <FormDialog title={t`Remove ${remove.title}?`} description={t('The installed package, its local data, and its approval will be deleted.')}
      submit={t('Remove Package')} busy={busy} error={error} destructive onClose={() => { setRemove(null); setError(null) }}
      onSubmit={() => void mutate('remove', async () => {
        await call('sidecar_remove', { id: remove.id })
        setRemove(null)
      })} />}
  </Group>
}
