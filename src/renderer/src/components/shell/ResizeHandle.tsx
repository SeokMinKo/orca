import { useRef, type PointerEvent } from 'react'
import { cn } from '@/lib/class-names'

/** Drags one side of a column. `side` is the side the handle is on. */
export function ResizeHandle({
  label,
  side,
  width,
  min,
  max,
  onResize
}: {
  label: string
  side: 'left' | 'right'
  width: number
  min: number
  max: number
  onResize: (width: number) => void
}) {
  const drag = useRef<{ x: number; width: number } | null>(null)
  const grow = side === 'right' ? 1 : -1
  const move = (event: PointerEvent): void => {
    if (drag.current) {
      onResize(drag.current.width + grow * (event.clientX - drag.current.x))
    }
  }
  return (
    <div
      role="separator"
      data-side={side}
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      className={cn(
        'absolute inset-y-0 z-20 w-2 cursor-col-resize outline-none focus-visible:bg-ring/50',
        // The columns that grow to the left clip what sticks out of them.
        side === 'right' ? '-right-1' : 'left-0'
      )}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { x: event.clientX, width }
      }}
      onPointerMove={move}
      onPointerUp={() => (drag.current = null)}
      onPointerCancel={() => (drag.current = null)}
      onKeyDown={(event) => {
        const step = { ArrowLeft: -16, ArrowRight: 16 }[event.key]
        if (step) {
          onResize(width + grow * step)
        }
      }}
    />
  )
}
