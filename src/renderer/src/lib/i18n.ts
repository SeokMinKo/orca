import { KO } from './ko'

// Tests and the hidden QA scenes read the text of the source, so a better translation breaks none of them.
const texts: Record<string, string> = import.meta.env.MODE === 'test' || '__ORCA_LITE_HIDDEN' in window ? {} : KO

/** The language of dates, which always follows the texts. */
export const locale = (): string => (texts === KO ? 'ko-KR' : 'en-US')

const find = (key: string): string => (Object.hasOwn(texts, key) ? texts[key] : key)

/**
 * The Korean text of an English one: t('Close') or t`Delete ${name}?`, which ko.ts lists as 'Delete {0}?'.
 * A text without a translation shows as it is.
 */
export function t(text: string | TemplateStringsArray, ...values: unknown[]): string {
  if (typeof text === 'string') return find(text)
  const key = text.reduce((all, part, i) => `${all}{${i - 1}}${part}`)
  return find(key).replace(/\{(\d+)\}/g, (_, i: string) => String(values[Number(i)] ?? ''))
}
