import type { SidecarPermissions } from '@/lib/sidecar'
import { t } from '@/lib/i18n'

export function PermissionDetails({ permissions }: { permissions: SidecarPermissions }) {
  const state = (enabled: boolean) => enabled ? t('Allowed') : t('Off')
  const fields = [
    [t('Run commands'), state(permissions.exec)],
    [t('Network declared by scripts'), state(permissions.network)],
    [t('Environment variables'), permissions.envAllow.join(', ') || t('None')],
    [t('Send questions to chat'), state(permissions.askBot)],
    [t('Open web links'), state(permissions.openUrl)],
    [t('Actions'), permissions.actions.join(', ') || t('None')]
  ]
  return <dl className="grid gap-1 text-xs">
    {fields.map(([label, value]) => <div key={label} className="grid grid-cols-2 gap-2">
      <dt className="text-muted-foreground">{label}</dt><dd className="break-words">{value}</dd>
    </div>)}
  </dl>
}
