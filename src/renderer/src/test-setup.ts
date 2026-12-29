import { afterEach, expect, vi } from 'vitest'
import { act } from 'react'
import { clearMocks } from '@tauri-apps/api/mocks'

afterEach(() => clearMocks())

/** Wait for observable state. End each act so React can commit a resolved Suspense boundary. */
export async function until<T>(description: string, read: () => T): Promise<NonNullable<T>> {
  const deadline = performance.now() + 4000
  const pollInterval = 10
  for (;;) {
    const value = read()
    if (value) return value
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${description}`)
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, pollInterval)))
  }
}

export const shows = (text: string, within: HTMLElement = document.body) =>
  until(text, () => within.textContent?.includes(text))

window.matchMedia ??= vi.fn((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  addListener: () => undefined,
  removeListener: () => undefined,
  dispatchEvent: () => false
})) as unknown as typeof window.matchMedia

class NoopObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
window.ResizeObserver ??= NoopObserver as unknown as typeof ResizeObserver
window.IntersectionObserver ??= NoopObserver as unknown as typeof IntersectionObserver
Element.prototype.scrollIntoView ??= () => undefined
Element.prototype.scrollBy ??= () => undefined
// CodeMirror measures text; jsdom has no layout to measure.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList

// React only prints a duplicate key or a wrong hook; here they fail the test.
const warnings: string[] = []
/** What React printed since the last call. A test that provokes a warning takes it, so it does not fail. */
export const takeWarnings = (): string[] => warnings.splice(0)
const print = console.error
console.error = (...args: unknown[]) => {
  print(...args)
  // jsdom says the same way what it cannot do, and a toast's own timer is no fault of the test.
  if (!/^Not implemented:|not wrapped in act/.test(String(args[0]))) {
    warnings.push(args.map(String).join(' '))
  }
}
afterEach(() => expect(takeWarnings(), 'console.error was called').toEqual([]))
