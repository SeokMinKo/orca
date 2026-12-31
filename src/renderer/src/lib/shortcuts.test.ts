import { afterEach, expect, it, vi } from 'vitest'
import { useApp } from '@/store/app-store'
import { onShortcut } from './shortcuts'

afterEach(() => {
  vi.restoreAllMocks()
  document.body.replaceChildren()
  useApp.setState({ quitting: false, paletteOpen: false })
})

function press(key: string, inTerminal: boolean, shiftKey = false): KeyboardEvent {
  const node = document.body.appendChild(document.createElement('textarea'))
  if (inTerminal) node.className = 'xterm'
  const event = new KeyboardEvent('keydown', { key, code: `Key${key.toUpperCase()}`, ctrlKey: true, shiftKey, bubbles: true, cancelable: true })
  node.addEventListener('keydown', onShortcut)
  node.dispatchEvent(event)
  return event
}

it('leaves the keys of a shell to a terminal on Windows', () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows NT 10.0')
  expect(press('q', true).defaultPrevented).toBe(false)
  expect(useApp.getState().quitting).toBe(false)
  expect(press('p', true, true).defaultPrevented).toBe(true)
  expect(useApp.getState().paletteOpen).toBe(true)
  press('q', false)
  expect(useApp.getState().quitting).toBe(true)
})
