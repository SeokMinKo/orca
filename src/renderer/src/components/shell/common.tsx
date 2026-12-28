import type { ComponentProps, ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/class-names'

export function IconButton({
  label,
  side = 'top',
  ...props
}: ComponentProps<typeof Button> & { label: string; side?: 'top' | 'right' | 'bottom' }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button type="button" variant="ghost-muted" size="icon-xs" aria-label={label} {...props} />
      </TooltipTrigger>
      <TooltipContent side={side} sideOffset={4}>
        {label}
      </TooltipContent>
    </Tooltip>
  )
}

export function Empty({
  icon,
  title,
  children,
  className
}: {
  icon?: ReactNode
  title: string
  children?: ReactNode
  className?: string
}) {
  return (
    <div className={cn('flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center', className)}>
      {icon ? <div className="text-muted-foreground [&_svg]:size-7">{icon}</div> : null}
      <p className="text-sm font-medium">{title}</p>
      {children ? <div className="max-w-sm text-xs leading-relaxed text-muted-foreground">{children}</div> : null}
    </div>
  )
}

export function ErrorNote({ children, retry }: { children: ReactNode; retry?: () => void }) {
  return (
    <div role="alert" className="m-3 flex items-start gap-3 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs">
      <span className="min-w-0 flex-1 break-words whitespace-pre-wrap text-destructive select-text">{children}</span>
      {retry ? (
        <Button size="xs" variant="outline" onClick={retry}>
          Retry
        </Button>
      ) : null}
    </div>
  )
}

export function Field({
  label,
  hint,
  action,
  children
}: {
  label: string
  hint?: string
  /** A button beside the control, outside the label so it keeps its own name. */
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="grid gap-1.5 text-sm">
      <div className="flex items-end gap-2">
        <label className="grid min-w-0 flex-1 gap-1.5">
          <span className="font-medium">{label}</span>
          {children}
        </label>
        {action}
      </div>
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  )
}

/** A dialog whose form submits on Enter. The page keeps `busy` and `error`. */
export function FormDialog({
  title,
  description,
  submit,
  destructive,
  busy,
  disabled,
  error,
  onSubmit,
  onClose,
  children,
  wide,
  extra
}: {
  title: string
  description?: ReactNode
  submit: string
  destructive?: boolean
  busy?: boolean
  disabled?: boolean
  error?: string | null
  onSubmit: () => void
  onClose: () => void
  children?: ReactNode
  wide?: boolean
  extra?: ReactNode
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent scrollable className={wide ? 'sm:max-w-2xl' : 'sm:max-w-md'}>
        <form
          className="grid min-w-0 gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            // React passes it on to a form this dialog was opened from.
            event.stopPropagation()
            if (!busy && !disabled) {
              onSubmit()
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription className={description ? 'break-words' : 'sr-only'}>
              {description ?? title}
            </DialogDescription>
          </DialogHeader>
          {children}
          {error ? (
            <p role="alert" className="text-xs break-words whitespace-pre-wrap text-destructive select-text">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            {extra}
            <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant={destructive ? 'destructive' : 'default'} disabled={busy || disabled}>
              {submit}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** The left column's heading row. */
export function SideHeading({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex h-8 shrink-0 items-center gap-0.5 pr-2 pl-3">
      <h2 className="min-w-0 flex-1 truncate text-xs font-semibold text-muted-foreground/80">{children}</h2>
      {actions}
    </div>
  )
}

export function SideRow({
  active,
  icon,
  children,
  detail,
  className,
  ...props
}: Omit<ComponentProps<'button'>, 'children'> & {
  active: boolean
  icon?: ReactNode
  children: ReactNode
  detail?: ReactNode
}) {
  return (
    <button
      type="button"
      data-worktree-card-surface="true"
      data-worktree-card-active={active ? 'primary' : undefined}
      aria-current={active ? 'true' : undefined}
      className={cn(
        'mx-1 flex items-center gap-2 rounded-lg border border-transparent px-2 py-1.5 text-left text-[13px] outline-none select-none focus-visible:ring-1 focus-visible:ring-worktree-sidebar-ring',
        !active && 'worktree-sidebar-card-hover',
        className
      )}
      {...props}
    >
      {icon}
      <span className="min-w-0 flex-1">
        <span className="block truncate">{children}</span>
        {detail ? <span className="block truncate text-2xs text-muted-foreground">{detail}</span> : null}
      </span>
    </button>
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
      className={cn(
        'inline-flex h-pill shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring [&_svg]:size-3.5',
        active
          ? 'bg-pill-active-bg text-tab-active-foreground'
          : 'bg-pill-bg text-tab-inactive-foreground hover:bg-pill-hover-bg'
      )}
      {...props}
    >
      {children}
    </button>
  )
}

/** The 36px strip on top of the content card. It also drags the window. */
export function ContentHeader({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      data-tauri-drag-region
      className={cn('flex h-9 shrink-0 items-center gap-1 border-b border-sidebar-border px-1.5 select-none', className)}
    >
      {children}
    </div>
  )
}
