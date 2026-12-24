import React from 'react'
import { Hourglass, Loader2 } from 'lucide-react'
import { cn } from '@/lib/class-names'

// Rotate this span, not the svg inside: an SVG transform animation is repainted instead of composited.
function SpinnerFrame({
  className,
  children
}: {
  className?: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <span
      aria-hidden="true"
      className={cn('loading-spinner inline-flex shrink-0', className)}
    >
      {children}
    </span>
  )
}

// Reduced motion uses an hourglass rather than a stuck spinner. Hide it only when motion is allowed; hidden plus motion-reduce:block left it hidden.
export function LoadingSpinner({ className }: { className?: string }): React.JSX.Element {
  // Without a caller size the svg keeps its parent's svg sizing (e.g. Button's [&_svg]) and the span wraps it.
  const sized = className?.split(/\s+/).some((name) => /(^|:)(size|h|w)-/.test(name)) ?? false
  return (
    <>
      <SpinnerFrame className={cn('motion-reduce:hidden', className)}>
        <Loader2 className={sized ? 'block size-full' : 'block'} />
      </SpinnerFrame>
      <Hourglass aria-hidden="true" className={cn('motion-safe:hidden', className)} />
    </>
  )
}
