import type { ReactNode } from 'react'

export function Group({ title, hint, action, children }: { title: string; hint?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <div className="mb-3 flex items-end gap-3">
        <div className="flex-1">
          <h2 className="text-settings-heading font-semibold">{title}</h2>
          {hint ? <p className="text-settings-detail text-muted-foreground">{hint}</p> : null}
        </div>
        {action}
      </div>
      <div className="divide-y divide-border rounded-xl border border-border bg-card px-5">{children}</div>
    </section>
  )
}

export function Row({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex min-h-11 items-center gap-4 py-2">
      <div className="min-w-0 flex-1">
        <div className="text-sm">{label}</div>
        {hint ? <div className="text-settings-detail break-all text-muted-foreground select-text">{hint}</div> : null}
      </div>
      {children}
    </div>
  )
}
