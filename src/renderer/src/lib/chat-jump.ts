/** Tells the list around a node that it moves on purpose, so it stops following the newest message. */
export const JUMP_EVENT = 'orca:chat-jump'
/** How long a smooth scroll may take. */
export const JUMP_MS = 700
const FLASH_MS = 1600

/** A hidden window draws no frames, so a smooth scroll would never arrive there. */
export const scrollBehavior = (): ScrollBehavior =>
  document.hidden || '__ORCA_LITE_HIDDEN' in window || window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'

const flashes = new WeakMap<Element, number>()

function fromCenter(node: Element, box: Element): number {
  const [a, b] = [node.getBoundingClientRect(), box.getBoundingClientRect()]
  return a.top + a.height / 2 - b.top - b.height / 2
}

/** Brings a place in a chat on screen, also out of a section that was folded. */
export function jumpTo(node: Element, block: ScrollLogicalPosition = 'center', flash?: Element | null): void {
  for (let fold = node.closest('details'); fold; fold = fold.parentElement?.closest('details') ?? null) fold.open = true
  node.dispatchEvent(new CustomEvent(JUMP_EVENT, { bubbles: true }))
  const behavior = scrollBehavior()
  const output = node.closest('pre')
  if (output) output.scrollTop += fromCenter(node, output)
  node.scrollIntoView({ block, inline: 'nearest', behavior })
  // WebKit does not scroll the chat for something in a section that is still unfolding.
  const chat = block === 'center' ? node.closest('[role="log"]') : null
  chat?.scrollBy({ top: fromCenter(node, chat), behavior })
  if (!flash) return
  window.clearTimeout(flashes.get(flash))
  flash.setAttribute('data-jumped', '')
  flashes.set(flash, window.setTimeout(() => flash.removeAttribute('data-jumped'), FLASH_MS))
}

export const messageNode = (within: ParentNode, id: number): HTMLElement | null =>
  within.querySelector<HTMLElement>(`[data-message-id="${id}"]`)
