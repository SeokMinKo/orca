import { PanelRight, PanelRightClose } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { formatShortcut } from '@/lib/keyboard/shortcut-platform'
import { SIDECAR_KEYS } from '@/lib/sidecar'
import { updateSettings, useApp } from '@/store/app-store'

/** At the end of the header of a chat, next to the edge the sidecar comes from. */
export function SidecarToggle() {
  const open = useApp((state) => state.settings.sidecarOpen)
  const label = open ? '사이드카 닫기' : '사이드카 열기'
  const Icon = open ? PanelRightClose : PanelRight
  return (
    <Button type="button" variant="ghost-muted" size="icon-xs" data-testid="header-sidecar-toggle"
      aria-label={label} title={`${label} (${formatShortcut(SIDECAR_KEYS)})`} aria-pressed={open}
      className="shrink-0 aria-pressed:bg-accent aria-pressed:text-accent-foreground"
      onClick={() => updateSettings({ sidecarOpen: !open })}>
      <Icon />
    </Button>
  )
}
