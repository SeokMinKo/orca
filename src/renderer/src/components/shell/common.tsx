import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { t } from '@/lib/i18n'

export { ContentHeader, Empty, ErrorNote, Field, PillTab, SideHeading, SideRow } from './primitives'
export { IconButton } from './IconButton'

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
              {t('Cancel')}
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
