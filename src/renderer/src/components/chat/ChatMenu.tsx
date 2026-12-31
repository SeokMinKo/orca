import { Fragment, useEffect, useLayoutEffect, useRef, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import type { LucideIcon } from 'lucide-react'
import { menuItemVariants, menuSeparatorVariants } from '@/components/ui/menu-item'
import { MENU_SURFACE_CLASS } from '@/components/ui/menu-surface'
import { cn } from '@/lib/class-names'

export type ChatMenuItem = { label: string; icon: LucideIcon; run: () => void }

const EDGE = 8

/** Puts a popup here, or as near as the window allows now that its size is known. */
export function placeInside(node: HTMLElement, left: number, top: number): void {
  const { width, height } = node.getBoundingClientRect()
  node.style.left = `${Math.max(EDGE, Math.min(left, window.innerWidth - width - EDGE))}px`
  node.style.top = `${Math.max(EDGE, Math.min(top, window.innerHeight - height - EDGE))}px`
}

/** WebKit drops the selection when the focus moves, and the user still has to see what the menu is about. */
function focusItem(item: HTMLElement | null | undefined): void {
  const selection = window.getSelection()
  const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null
  item?.focus({ preventScroll: true })
  if (!selection || !range) return
  selection.removeAllRanges()
  selection.addRange(range)
}

/** The menu of a right click in a chat. Its slot and role make the page of the built-in browser step aside. */
export function ChatMenu({ x, y, groups, label: name = '채팅 메뉴', onClose }: {
  x: number; y: number; groups: ChatMenuItem[][]; label?: string; onClose: () => void
}) {
  const menu = useRef<HTMLDivElement>(null)
  const back = useRef(document.activeElement)
  const close = useRef(onClose)
  close.current = onClose
  useLayoutEffect(() => {
    placeInside(menu.current!, x, y)
    focusItem(menu.current!.querySelector<HTMLElement>('[role=menuitem]'))
  }, [x, y])
  useEffect(() => {
    const leave = (): void => close.current()
    const outside = (event: Event): void => {
      if (!menu.current?.contains(event.target as Node)) leave()
    }
    document.addEventListener('pointerdown', outside, true)
    window.addEventListener('resize', leave)
    window.addEventListener('blur', leave)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('resize', leave)
      window.removeEventListener('blur', leave)
    }
  }, [])
  /** The focus goes back first, so that an action may move it on. */
  const finish = (run?: () => void): void => {
    if (back.current instanceof HTMLElement && back.current.isConnected) back.current.focus({ preventScroll: true })
    onClose()
    run?.()
  }
  const onKeyDown = (event: KeyboardEvent): void => {
    const items = [...menu.current!.querySelectorAll<HTMLElement>('[role=menuitem]')]
    const at = items.indexOf(document.activeElement as HTMLElement)
    const to = { ArrowDown: at + 1, ArrowUp: at < 0 ? -1 : at - 1, Home: 0, End: -1 }[event.key]
    if (to !== undefined) focusItem(items.at(to % items.length))
    else if (event.key === 'Enter' || event.key === ' ') items[at]?.click()
    else if (event.key === 'Escape' || event.key === 'Tab') finish()
    else return
    event.preventDefault()
    event.stopPropagation()
  }
  return createPortal(
    <div ref={menu} data-slot="popover-content" role="menu" aria-label={name} onKeyDown={onKeyDown}
      // A press here must not take the selection away.
      onMouseDown={(event) => event.preventDefault()}
      className={cn(MENU_SURFACE_CLASS, 'scrollbar-sleek fixed z-[60] max-h-[calc(100vh-16px)] max-w-[calc(100vw-16px)] min-w-56 overflow-y-auto')}>
      {groups.filter((group) => group.length > 0).map((group, index) => (
        <Fragment key={group[0].label}>
          {index > 0 ? <div role="separator" className={menuSeparatorVariants()} /> : null}
          {group.map(({ label, icon: Icon, run }) => (
            <button key={label} type="button" role="menuitem" tabIndex={-1} onClick={() => finish(run)}
              className={cn(menuItemVariants(), 'w-full text-left hover:bg-black/8 focus-visible:ring-1 focus-visible:ring-ring dark:hover:bg-white/14')}>
              <Icon aria-hidden="true" />
              <span className="min-w-0 truncate">{label}</span>
            </button>
          ))}
        </Fragment>
      ))}
    </div>,
    document.body
  )
}
