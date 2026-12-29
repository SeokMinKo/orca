import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const css = readFileSync('src/renderer/src/assets/main.css', 'utf8')
const findCss = readFileSync('src/renderer/src/assets/chat-find.css', 'utf8')
const askBar = readFileSync('src/renderer/src/components/sidecar/SidecarAskBar.tsx', 'utf8')

type Color = number[]
/** What a theme sets last; the dark one falls back to the light one, as in the page. */
const value = (theme: ':root' | '.dark', name: string): string => {
  const blocks = [...css.matchAll(/^(:root|\.dark) \{([\s\S]*?)^\}/gm)].filter(([, where]) => where === ':root' || where === theme)
  return blocks.sort(([, a], [, b]) => Number(a === theme) - Number(b === theme))
    .flatMap(([, , body]) => [...body.matchAll(new RegExp(`^  --${name}: ([^;]+);`, 'gm'))].map(([, found]) => found)).at(-1)!
}
const hex = (color: string): Color => {
  const digits = color.slice(1)
  const full = digits.length === 3 ? digits.replace(/./g, '$&$&') : digits
  return [0, 2, 4].map((at) => parseInt(full.slice(at, at + 2), 16))
}
const mix = (over: Color, under: Color, share: number): Color => over.map((channel, i) => channel * share + under[i] * (1 - share))
const light = (color: Color): number => color.map((channel) => channel / 255)
  .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0)
const ratio = (a: Color, b: Color): number => (Math.max(light(a), light(b)) + 0.05) / (Math.min(light(a), light(b)) + 0.05)

const resolveColor = (theme: ':root' | '.dark', raw: string, under?: Color): Color => {
  const trimmed = raw.trim()
  if (trimmed.startsWith('#')) return hex(trimmed)
  const varMatch = /^var\(--([a-z0-9-]+)\)$/.exec(trimmed)
  if (varMatch) return resolveColor(theme, value(theme, varMatch[1]), under)
  const mixMatch = /^color-mix\(in srgb,\s*([^,]+?)\s+(\d+(?:\.\d+)?)%,\s*(.+)\)$/.exec(trimmed)
  if (mixMatch) {
    const over = resolveColor(theme, mixMatch[1], under)
    const share = parseFloat(mixMatch[2]) / 100
    const base = mixMatch[3].trim() === 'transparent' ? (under ?? resolveColor(theme, value(theme, 'background'))) : resolveColor(theme, mixMatch[3], under)
    return mix(over, base, share)
  }
  throw new Error(`Unsupported color expression in ${theme}: ${raw}`)
}

it.each([':root', '.dark'] as const)('keeps text at 4.5:1 and focus rings at 3:1 in %s', (theme) => {
  const color = (name: string): Color => resolveColor(theme, value(theme, name))
  const share = (name: string): number => parseFloat(value(theme, name)) / 100
  const canvas = mix(color('foreground'), color('background'), share('chat-canvas-mix'))
  const composer = mix(color('foreground'), canvas, share('chat-composer-mix'))
  const hint = mix(mix(color('muted-foreground'), canvas, share('chat-faint-mix')), canvas, share('chat-hint-mix'))
  const text = {
    hint: ratio(hint, composer),
    hintOnCanvas: ratio(hint, canvas),
    destructive: ratio(color('destructive'), mix(color('destructive'), color('background'), 0.1)),
    ...Object.fromEntries(['background', 'card', 'muted', 'worktree-sidebar'].map((on) => ['muted on ' + on, ratio(color('muted-foreground'), color(on))]))
  }
  const rings = Object.fromEntries([['ring', 'background'], ['ring', 'card'], ['worktree-sidebar-ring', 'worktree-sidebar'], ['sidebar-ring', 'sidebar']]
    .map(([ring, on]) => [`${ring} on ${on}`, ratio(color(ring), color(on))]))
  expect(Object.entries(text).filter(([, found]) => !(found >= 4.5))).toEqual([])
  expect(text.hint).toBeGreaterThanOrEqual(4.8)
  expect(Object.entries(rings).filter(([, found]) => !(found >= 3))).toEqual([])
})

it.each([':root', '.dark'] as const)('keeps diff, warning badge, placeholder, and FindBar mark highlights at WCAG AA in %s', (theme) => {
  const color = (name: string, under?: Color): Color => resolveColor(theme, value(theme, name), under)
  const share = (name: string): number => parseFloat(value(theme, name)) / 100
  const bg = color('background')
  const card = color('card')
  const editor = color('editor-surface')
  const sidebar = color('worktree-sidebar')
  const sidebarFg = color('worktree-sidebar-foreground')
  const selectedWorktree = mix(sidebarFg, sidebar, theme === '.dark' ? 0.1 : 0.08)
  const selectedDirtyBadge = mix(sidebarFg, selectedWorktree, 0.08)

  const diffAdded = color('diff-added')
  const diffRemoved = color('diff-removed')
  const diffAddedBg = color('diff-added-background', editor)
  const diffRemovedBg = color('diff-removed-background', editor)

  const warningText = color('status-warning-text')
  const gitModified = color('git-decoration-modified')

  const canvas = mix(color('foreground'), bg, share('chat-canvas-mix'))
  const userSurface = mix(color('foreground'), canvas, share('chat-user-mix'))
  const markRule = theme === '.dark'
    ? /\.dark mark\[data-match\] \{([\s\S]*?)\}/m.exec(findCss)?.[1] ?? ''
    : /^mark\[data-match\] \{([\s\S]*?)\}/m.exec(findCss)?.[1] ?? ''
  const activeRule = theme === '.dark'
    ? /\.dark mark\[data-match\]\[data-active\] \{([\s\S]*?)\}/m.exec(findCss)?.[1] ?? ''
    : /^mark\[data-match\]\[data-active\] \{([\s\S]*?)\}/m.exec(findCss)?.[1] ?? ''
  const markBgExpr = /background:\s*([^;]+);/.exec(markRule)?.[1]
  const markFgExpr = /color:\s*([^;]+);/.exec(markRule)?.[1]
  const activeBgExpr = /background:\s*([^;]+);/.exec(activeRule)?.[1]
  const activeFgExpr = /color:\s*([^;]+);/.exec(activeRule)?.[1]
  expect([markBgExpr, markFgExpr, activeBgExpr, activeFgExpr].every(Boolean)).toBe(true)

  const markFg = resolveColor(theme, markFgExpr!)
  const markOnCanvas = resolveColor(theme, markBgExpr!, canvas)
  const markOnUser = resolveColor(theme, markBgExpr!, userSurface)
  const activeBg = resolveColor(theme, activeBgExpr!, canvas)
  const activeFg = resolveColor(theme, activeFgExpr!)

  const pairs = {
    'diff-added on diff-added-background': ratio(diffAdded, diffAddedBg),
    'diff-added on card': ratio(diffAdded, card),
    'diff-removed on diff-removed-background': ratio(diffRemoved, diffRemovedBg),
    'diff-removed on card': ratio(diffRemoved, card),
    'git-decoration-modified on selected dirty badge': ratio(gitModified, selectedDirtyBadge),
    'git-decoration-modified on sidebar': ratio(gitModified, sidebar),
    'status-warning-text on selected dirty badge': ratio(warningText, selectedDirtyBadge),
    'status-warning-text on sidebar': ratio(warningText, sidebar),
    'status-warning-text on background': ratio(warningText, bg),
    'placeholder muted-foreground on background': ratio(color('muted-foreground'), bg),
    'placeholder muted-foreground on card': ratio(color('muted-foreground'), card),
    'find mark inactive on canvas': ratio(markFg, markOnCanvas),
    'find mark inactive on user surface': ratio(markFg, markOnUser),
    'find mark active': ratio(activeFg, activeBg)
  }

  expect(Object.entries(pairs).filter(([, found]) => !(found >= 4.5))).toEqual([])
  if (theme === '.dark') {
    expect(pairs['diff-removed on diff-removed-background']).toBeGreaterThanOrEqual(5.5)
    expect(pairs['diff-removed on card']).toBeGreaterThanOrEqual(5.5)
  }
  expect(pairs['find mark inactive on canvas']).toBeGreaterThanOrEqual(6.0)
  expect(pairs['find mark inactive on user surface']).toBeGreaterThanOrEqual(6.0)
  expect(pairs['find mark active']).toBeGreaterThanOrEqual(6.0)
  expect(css).toMatch(/input::placeholder,\s*textarea::placeholder \{\s*color: var\(--muted-foreground\);/)
  expect(askBar).toContain('placeholder:text-muted-foreground')
})
