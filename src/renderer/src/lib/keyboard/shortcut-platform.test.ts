import { afterEach, expect, it, vi } from 'vitest'
import { formatShortcut, isPrimaryMod, shortcutOf } from './shortcut-platform'

const on = (system: string) => vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(system)
const keys = (held: Partial<KeyboardEvent>) => ({ metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, code: '', ...held })
afterEach(() => vi.restoreAllMocks())

it('writes and reads shortcuts the way each system does', () => {
  on('Macintosh')
  expect(['CmdOrCtrl+K', 'CmdOrCtrl+\\', 'CmdOrCtrl+Shift+Space', 'Ctrl+Alt+KeyB'].map(formatShortcut)).toEqual(['⌘K', '⌘\\', '⌘⇧Space', '⌃⌥B'])
  expect([isPrimaryMod(keys({ metaKey: true })), isPrimaryMod(keys({ ctrlKey: true }))]).toEqual([true, false])
  on('Windows NT 10.0')
  expect(['CmdOrCtrl+K', 'CmdOrCtrl+\\', 'CmdOrCtrl+Shift+Space'].map(formatShortcut)).toEqual(['Ctrl+K', 'Ctrl+\\', 'Ctrl+Shift+Space'])
  expect([isPrimaryMod(keys({ metaKey: true })), isPrimaryMod(keys({ ctrlKey: true }))]).toEqual([false, true])
  expect(isPrimaryMod(keys({ ctrlKey: true, metaKey: true }))).toBe(false)
})

it('records a shortcut only once it is one', () => {
  expect(shortcutOf(keys({ metaKey: true, shiftKey: true, code: 'KeyB' }))).toBe('Cmd+Shift+KeyB')
  for (const incomplete of [{ metaKey: true, code: 'MetaLeft' }, { shiftKey: true, code: 'KeyB' }, { code: 'KeyB' }]) {
    expect(shortcutOf(keys(incomplete))).toBeNull()
  }
})
