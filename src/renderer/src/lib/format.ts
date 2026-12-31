import { t } from './i18n'

export const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path

export const dirName = (path: string): string => path.slice(0, Math.max(0, path.search(/[\\/][^\\/]*$/)))

export function timeAgo(ms: number, now = Date.now()): string {
  const minutes = Math.floor((now - ms) / 60_000)
  if (minutes < 1) {
    return t('now')
  }
  if (minutes < 60) {
    return t`${minutes}m`
  }
  if (minutes < 60 * 24) {
    return t`${Math.floor(minutes / 60)}h`
  }
  return minutes < 60 * 24 * 30
    ? t`${Math.floor(minutes / 1440)}d`
    : new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

export function duration(ms: number): string {
  if (ms < 1000) {
    return `${ms} ms`
  }
  const seconds = Math.round(ms / 1000)
  return ms < 59_950
    ? `${(ms / 1000).toFixed(1)}s`
    : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

export const megabytes = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`

/** 950, 12.3k, 1.2M. */
export function compact(n: number): string {
  const short = (value: number, unit: string): string => `${value.toFixed(1).replace(/\.0$/, '')}${unit}`
  return n < 1000 ? String(n) : n < 999_950 ? short(n / 1000, 'k') : short(n / 1_000_000, 'M')
}

export const dollars = (usd: number): string => (usd > 0 && usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`)

/** Splits a command line the way a shell would, without expanding anything. */
export function splitArgs(text: string): string[] {
  const args: string[] = []
  let current: string | null = null
  let quote = ''
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (quote ? char === quote : char === '"' || char === "'") {
      quote = quote ? '' : char
      current ??= ''
    } else if (char === '\\' && quote !== "'" && i + 1 < text.length) {
      current = (current ?? '') + text[++i]
    } else if (!quote && /\s/.test(char)) {
      if (current !== null) {
        args.push(current)
      }
      current = null
    } else {
      current = (current ?? '') + char
    }
  }
  if (quote) {
    throw new Error('A quote is not closed')
  }
  return current === null ? args : [...args, current]
}

export const joinArgs = (args: string[]): string =>
  args.map((arg) => (/^[\w@%+=:,./{}-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`)).join(' ')

/** The time of day, with the date in front unless it is today. */
export function shortTime(ms: number, now = Date.now()): string {
  const date = new Date(ms)
  const today = date.toDateString() === new Date(now).toDateString()
  return date.toLocaleString(undefined, { ...(!today && { month: 'numeric', day: 'numeric' }), hour: '2-digit', minute: '2-digit' })
}
