import type { SidecarPermissions } from '@/lib/sidecar'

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
