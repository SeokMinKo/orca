import { lazy, Suspense } from 'react'
import type { MarkdownProps } from './Markdown'

const Markdown = lazy(() => import('./Markdown').then(({ Markdown }) => ({ default: Markdown })))

export function DeferredMarkdown(props: MarkdownProps) {
  return <Suspense fallback={<p className="whitespace-pre-wrap text-sm select-text">{props.text}</p>}>
    <Markdown {...props} />
  </Suspense>
}
