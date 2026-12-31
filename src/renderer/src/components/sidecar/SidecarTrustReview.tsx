import { useState } from 'react'
import { call, errorText, log } from '@/lib/ipc'
import { type Sidecar, type TrustDetails } from '@/lib/sidecar'
import { useLoad } from '@/lib/use-load'
import { t } from '@/lib/i18n'
import { ErrorNote, FormDialog } from '../shell/common'
import { PermissionDetails } from './SidecarPermissions'

export function SidecarTrustReview({ sidecar, onClose, onChanged }: {
  sidecar: Sidecar; onClose: () => void; onChanged: () => void
}) {
  const details = useLoad(`sidecar-review:${sidecar.id}`, () => call<TrustDetails>('sidecar_trust', { id: sidecar.id }))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const info = details.data
  const approve = async () => {
    if (!info || busy) return
    setBusy(true)
    setError(null)
    try {
      await call('sidecar_trust', { id: sidecar.id, approve: info.sha256 })
      onChanged()
      onClose()
    } catch (failure) {
      log('warn', 'sidecar_approval_failed', { id: sidecar.id, reason: errorText(failure) })
      setError(errorText(failure))
      await details.reload()
    } finally {
      setBusy(false)
    }
  }
  return <FormDialog title={t`Review ${sidecar.title}`} description={t('Approval applies to the files shown here. Native commands run with your account.')}
    submit={t('Approve Package')} disabled={!info || Boolean(details.error) || info.reason === 'approved'}
    busy={busy} error={error} onClose={onClose} onSubmit={() => void approve()}>
    {details.error ? <ErrorNote retry={details.reload}>{details.error}</ErrorNote> : info ? <>
      <p className="text-xs">{t`${info.reason} · ${info.filesCount} files`}</p>
      <div className="space-y-1 text-xs"><p>{t('Package SHA-256')}</p><code className="block break-all select-all">{info.sha256}</code></div>
      <PermissionDetails permissions={info.permissions} />
      {info.command && <pre className="whitespace-pre-wrap break-all rounded-md bg-muted p-2 text-xs">{info.command}</pre>}
      {info.files?.length > 0 && <details className="text-xs">
        <summary className="cursor-pointer">{t('Package files')}</summary>
        <ul className="scrollbar-sleek max-h-28 overflow-auto py-1">{info.files.map((file) => <li key={file} className="break-all">{file}</li>)}</ul>
      </details>}
    </> : <p className="text-xs text-muted-foreground">{t('Reading package…')}</p>}
  </FormDialog>
}
