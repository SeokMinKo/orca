import { useState } from 'react'
import { call, errorText, log } from '@/lib/ipc'
import { type Sidecar, type SidecarPermissions, type TrustDetails } from '@/lib/sidecar'
import { useLoad } from '@/lib/use-load'
import { Button } from '@/components/ui/button'
import { ErrorNote, FormDialog } from '../shell/common'

export function PermissionDetails({ permissions }: { permissions: SidecarPermissions }) {
  const state = (enabled: boolean) => enabled ? 'Allowed' : 'Off'
  const fields = [
    ['Run commands', state(permissions.exec)],
    ['Network declared by scripts', state(permissions.network)],
    ['Environment variables', permissions.envAllow.join(', ') || 'None'],
    ['Send questions to chat', state(permissions.askBot)],
    ['Open web links', state(permissions.openUrl)],
    ['Actions', permissions.actions.join(', ') || 'None']
  ]
  return <dl className="grid gap-1 text-xs">
    {fields.map(([label, value]) => <div key={label} className="grid grid-cols-2 gap-2">
      <dt className="text-muted-foreground">{label}</dt><dd className="break-words">{value}</dd>
    </div>)}
  </dl>
}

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
  return <FormDialog title={`Review ${sidecar.title}`} description="Approval applies to the files shown here. Native commands run with your account."
    submit="Approve Package" disabled={!info || Boolean(details.error) || info.reason === 'approved'}
    busy={busy} error={error} onClose={onClose} onSubmit={() => void approve()}>
    {details.error ? <ErrorNote retry={details.reload}>{details.error}</ErrorNote> : info ? <>
      <p className="text-xs">{info.reason} · {info.filesCount} files</p>
      <div className="space-y-1 text-xs"><p>Package SHA-256</p><code className="block break-all select-all">{info.sha256}</code></div>
      <PermissionDetails permissions={info.permissions} />
      {info.command && <pre className="whitespace-pre-wrap break-all rounded-md bg-muted p-2 text-xs">{info.command}</pre>}
      {info.files?.length > 0 && <details className="text-xs">
        <summary className="cursor-pointer">Package files</summary>
        <ul className="scrollbar-sleek max-h-28 overflow-auto py-1">{info.files.map((file) => <li key={file} className="break-all">{file}</li>)}</ul>
      </details>}
    </> : <p className="text-xs text-muted-foreground">Reading package…</p>}
  </FormDialog>
}

export function SidecarBlocked({ sidecar, onChanged, reason }: {
  sidecar: Sidecar; onChanged: () => void; reason?: string
}) {
  const [review, setReview] = useState(false)
  const status = reason ?? sidecar.reason
  return <div role="status" className="m-3 grid gap-2 rounded-md border border-border bg-muted/50 p-3 text-xs">
    <p className="font-medium">{status === 'changed' ? 'Package changed. Review it to approve the new files.' : 'Review and approve this package to use it.'}</p>
    {sidecar.permissions && <PermissionDetails permissions={sidecar.permissions} />}
    {sidecar.sha256 && <code className="break-all select-all">{sidecar.sha256}</code>}
    <Button size="xs" className="justify-self-start" onClick={() => setReview(true)}>Review Package</Button>
    {review && <SidecarTrustReview sidecar={sidecar} onChanged={onChanged} onClose={() => setReview(false)} />}
  </div>
}
