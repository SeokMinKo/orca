import type { ComponentProps } from 'react'
import { NativeButton } from '@/components/ui/native-button'

export function SidecarIconButton({ label, ...props }: ComponentProps<'button'> & { label: string }) {
  return <NativeButton type="button" variant="ghost-muted" size="icon-xs" aria-label={label} title={label} {...props} />
}
