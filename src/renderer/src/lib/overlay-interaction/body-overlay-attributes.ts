/** Radix mounts a Dialog backdrop only while it is modal; menus and popovers have none. */
export const MODAL_OVERLAY_SELECTOR = "[data-slot='dialog-overlay']"
// Radix keeps a closing overlay mounted through its fade; it must not hold the blur past the dim.
export const OPEN_MODAL_OVERLAY_SELECTOR = `${MODAL_OVERLAY_SELECTOR}:not([data-state='closed'])`
const MOUNTED_MODAL_OVERLAY_CHILD_SELECTOR = `:scope > ${MODAL_OVERLAY_SELECTOR}`
export const MODAL_OVERLAY_CHILD_SELECTOR = `:scope > ${OPEN_MODAL_OVERLAY_SELECTOR}`

let disposeInstalledObserver: (() => void) | null = null

/** Mirror body-level overlays onto body attributes for CSS. A body:has() rule with a descendant
 *  subject makes the engine restyle the whole document on every DOM mutation anywhere in the app. */
export function installBodyOverlayAttributes(): () => void {
  if (disposeInstalledObserver) {
    return disposeInstalledObserver
  }
  const body = document.body
  const observer = new MutationObserver(() => sync())
  const sync = (): void => {
    for (const overlay of body.querySelectorAll(MOUNTED_MODAL_OVERLAY_CHILD_SELECTOR)) {
      observer.observe(overlay, { attributes: true, attributeFilter: ['data-state'] })
    }
    const modalOpen = body.querySelector(MODAL_OVERLAY_CHILD_SELECTOR) !== null
    // toggleAttribute is a no-op when the state is unchanged, so unrelated portals cost no restyle.
    body.toggleAttribute('data-modal-overlay-open', modalOpen)
  }
  sync()
  // Overlays portal as direct body children; watching only body children and overlay state keeps
  // the callback off app mutations.
  observer.observe(body, { childList: true })
  disposeInstalledObserver = () => {
    observer.disconnect()
    disposeInstalledObserver = null
  }
  return disposeInstalledObserver
}
