import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'

const GAP = 4
const EDGE = 8

/** A list or small form beside its anchor. It hangs on the body, so no pane can clip it. */
export function Floating({ anchor, label, width, onClose, children }: {
  anchor: RefObject<HTMLElement | null>
  label: string
  width: number
  onClose: () => void
  children: ReactNode
}) {
  const panel = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose
  const [place, setPlace] = useState<React.CSSProperties>({ visibility: 'hidden' })
  useLayoutEffect(() => {
    const sync = (): void => {
      const box = anchor.current?.getBoundingClientRect()
      if (!box) return
      const wide = Math.min(width, window.innerWidth - 2 * EDGE)
      const left = Math.max(EDGE, Math.min(box.left, window.innerWidth - wide - EDGE))
      const above = box.top - GAP - EDGE
      const below = window.innerHeight - box.bottom - GAP - EDGE
      setPlace(above >= below
        ? { left, width: wide, bottom: window.innerHeight - box.top + GAP, maxHeight: Math.max(above, 120) }
        : { left, width: wide, top: box.bottom + GAP, maxHeight: Math.max(below, 120) })
    }
    sync()
    const resize = new ResizeObserver(sync)
    if (anchor.current) resize.observe(anchor.current)
    window.addEventListener('resize', sync)
    window.addEventListener('scroll', sync, true)
    return () => {
      resize.disconnect()
      window.removeEventListener('resize', sync)
      window.removeEventListener('scroll', sync, true)
    }
  }, [anchor, width])
  useEffect(() => {
    const outside = (event: PointerEvent): void => {
      const target = event.target as Node
      if (!panel.current?.contains(target) && !anchor.current?.contains(target)) close.current()
    }
    document.addEventListener('pointerdown', outside, true)
    return () => document.removeEventListener('pointerdown', outside, true)
  }, [anchor])
  return createPortal(
    // The native browser view steps aside for a dialog on the page.
    <div ref={panel} role="dialog" aria-label={label} style={place}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.stopPropagation()
          onClose()
          anchor.current?.focus()
        }
      }}
      className="fixed z-[60] flex flex-col overflow-hidden rounded-md border border-border bg-popover text-xs text-popover-foreground shadow-floating">
      {children}
    </div>, document.body)
}
