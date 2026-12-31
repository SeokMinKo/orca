import type { ComponentProps, ReactNode } from 'react'
import { NativeButton } from '@/components/ui/native-button'
import { t } from '@/lib/i18n'

export function ErrorNote({ children, retry }: { children: ReactNode; retry?: () => void }) {
  return (
    <div role="alert" className="m-3 flex items-start gap-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs">
      <span className="min-w-0 flex-1 break-words whitespace-pre-wrap text-destructive select-text">{children}</span>
      {retry ? (
        <NativeButton type="button" size="xs" variant="outline" onClick={retry}>
          {t('Retry')}
        </NativeButton>
      ) : null}
    </div>
  )
}

export function PillTab({
  active,
  children,
  ...props
}: Omit<ComponentProps<'button'>, 'role'> & { active: boolean }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      className={[
        'inline-flex h-pill shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring [&_svg]:size-3.5',
        active
          ? 'bg-pill-active-bg text-tab-active-foreground'
          : 'bg-pill-bg text-tab-inactive-foreground hover:bg-pill-hover-bg'
      ].join(' ')}
      {...props}
    >
      {children}
    </button>
  )
}
