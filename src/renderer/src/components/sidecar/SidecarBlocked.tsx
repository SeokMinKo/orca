import { lazy, Suspense, useState } from 'react'
import { Button } from '@/components/ui/button'
import type { Sidecar } from '@/lib/sidecar'
import { t } from '@/lib/i18n'
import { PermissionDetails } from './SidecarPermissions'

const SidecarTrustReview = lazy(() => import('./SidecarTrustReview').then(({ SidecarTrustReview }) => ({ default: SidecarTrustReview })))

export function SidecarBlocked({ sidecar, onChanged, reason }: {
  sidecar: Sidecar; onChanged: () => void; reason?: string
}) {
  const [review, setReview] = useState(false)
  const status = reason ?? sidecar.reason
  return <div role="status" className="m-3 grid gap-2 rounded-md border border-border bg-muted/50 p-3 text-xs">
    <p className="font-medium">{status === 'changed' ? t('Package changed. Review it to approve the new files.') : t('Review and approve this package to use it.')}</p>
    {sidecar.permissions && <PermissionDetails permissions={sidecar.permissions} />}
    {sidecar.sha256 && <code className="break-all select-all">{sidecar.sha256}</code>}
    <Button size="xs" className="justify-self-start" onClick={() => setReview(true)}>{t('Review Package')}</Button>
    {review && <Suspense fallback={<p>{t('Loading package review…')}</p>}>
      <SidecarTrustReview sidecar={sidecar} onChanged={onChanged} onClose={() => setReview(false)} />
    </Suspense>}
  </div>
}
