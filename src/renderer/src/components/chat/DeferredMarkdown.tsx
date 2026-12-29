import { lazy, Suspense } from 'react'
import type { Highlight } from '@/lib/textHighlight'

const Markdown = lazy(() => import('./Markdown').then(({ Markdown }) => ({ default: Markdown })))

export function DeferredMarkdown({ text, find }: { text: string; find?: Highlight }) {
  return <Suspense fallback={<p className="whitespace-pre-wrap text-sm select-text">{text}</p>}>
    <Markdown text={text} find={find} />
  </Suspense>
}
