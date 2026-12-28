import { lazy, Suspense } from 'react'

const Markdown = lazy(() => import('./Markdown').then(({ Markdown }) => ({ default: Markdown })))

export function DeferredMarkdown({ text }: { text: string }) {
  return <Suspense fallback={<p className="whitespace-pre-wrap text-sm select-text">{text}</p>}>
    <Markdown text={text} />
  </Suspense>
}
