import type { UnifiedSkill } from './ipc'
import { t } from './i18n'

/** The `@word` the caret is in. Only one at the start of a line or after a space: `user@example.com` is an address. */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const found = /(?:^|\s)@([\p{L}\p{M}\p{N}_-]*)$/u.exec(text.slice(0, caret))
  return found && { start: caret - found[1].length - 1, query: found[1] }
}

/** Where `@name` stands as a word of its own, by the rules the core binds it with. */
function wordsOf(text: string, name: string): number[] {
  const word = '@' + name
  const found: number[] = []
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) {
    const rest = text.slice(at + word.length)
    if ((at === 0 || /\s/.test(text[at - 1])) && !/^(?:[A-Za-z0-9_@/\\-]|[.:][A-Za-z0-9])/.test(rest)) found.push(at)
  }
  return found
}

export const mentions = (text: string, name: string): boolean => wordsOf(text, name).length > 0

/** The skills a message picks. `chosen` settles which one is meant when two have the same name. */
export function skillsIn(text: string, all: UnifiedSkill[], chosen: Record<string, string> = {}): UnifiedSkill[] {
  // A web page that went along with the question picks nothing.
  const [own] = text.split('"untrusted_web_content"')
  const named = all.filter((skill) => skill.enabled && mentions(own, skill.name))
  return named.filter((skill, index) => {
    const same = named.filter(({ name }) => name === skill.name)
    return same.some(({ id }) => id === chosen[skill.name]) ? skill.id === chosen[skill.name] : named.indexOf(same[0]) === index
  })
}

/** Puts `@name ` over the text from `start` to `end`, and says where the caret goes. */
export function insertMention(text: string, name: string, start: number, end: number): { text: string; caret: number } {
  const before = text.slice(0, start)
  const after = text.slice(end)
  const word = (before && !/\s$/.test(before) ? ' @' : '@') + name + (/^\s/.test(after) ? '' : ' ')
  return { text: before + word + after, caret: before.length + word.length }
}

/** Without a new name the word goes away, with one it changes. */
export function replaceMention(text: string, name: string, next?: string): string {
  return wordsOf(text, name).reverse().reduce((left, at) => {
    const rest = left.slice(at + name.length + 1)
    return left.slice(0, at) + (next === undefined ? rest.replace(/^[ \t]/, '') : '@' + next + rest)
  }, text)
}

/** Names that begin with the words come first; the order of the list stays otherwise. */
export function filterSkills(all: UnifiedSkill[], query: string): UnifiedSkill[] {
  const wanted = query.trim().replace(/^@/, '').toLowerCase()
  const found = all.filter((s) => [s.name, s.displayName, s.description].some((text) => text.toLowerCase().includes(wanted)))
  const first = (s: UnifiedSkill): boolean => [s.name, s.displayName].some((text) => text.toLowerCase().startsWith(wanted))
  return [...found.filter(first), ...found.filter((s) => !first(s))]
}

export const SOURCES: Record<UnifiedSkill['source'], string> = {
  bot: t('Bot'), workspace: t('Workspace'), browser_action: t('Browser'), skill_md: 'SKILL.md', shared: 'SKILL.md · Shared', builtin: 'SKILL.md · Built-in'
}
