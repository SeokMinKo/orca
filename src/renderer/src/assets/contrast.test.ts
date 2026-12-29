import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const css = readFileSync('src/renderer/src/assets/main.css', 'utf8')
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

it.each([':root', '.dark'] as const)('keeps text at 4.5:1 and focus rings at 3:1 in %s', (theme) => {
  const color = (name: string): Color => hex(value(theme, name))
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
