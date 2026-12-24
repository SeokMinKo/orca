type Translate = (key: string, fallback: string, values?: Record<string, string>) => string

const translate: Translate = (_key, fallback, values) =>
  fallback.replace(/\{\{(\w+)\}\}/g, (token, name: string) => values?.[name] ?? token)

/** The kept primitives ask for copy by key; this app ships English only, so the fallback is the copy. */
export function useTranslate(): Translate {
  return translate
}
