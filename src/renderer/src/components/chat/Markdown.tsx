import '@/assets/markdown-preview.css'
import { memo } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { call, report } from '@/lib/ipc'

const isWebLink = (url: string | undefined): url is string => /^https?:\/\//i.test(url ?? '')

/** Raw HTML stays text, links open in the user's browser, and images are never fetched. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown-body text-sm select-text">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) =>
            isWebLink(href) ? (
              <a
                href={href}
                title={href}
                onClick={(event) => {
                  event.preventDefault()
                  call('open_external', { url: href }).catch((e) => report('Could not open the link', e))
                }}
              >
                {children}
              </a>
            ) : (
              <span className="font-medium">{children}</span>
            ),
          img: ({ alt }) => <span className="text-muted-foreground">[image: {alt || 'no description'}]</span>
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
})
