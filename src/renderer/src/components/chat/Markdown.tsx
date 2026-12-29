import '@/assets/markdown-preview.css'
import '@/assets/chat-find.css'
import { memo, useMemo } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { call, report } from '@/lib/ipc'
import { highlight, type Highlight } from '@/lib/textHighlight'

const isWebLink = (url: string | undefined): url is string => /^https?:\/\//i.test(url ?? '')

/** Called and not mounted, so a search marks the finished tree and nothing is parsed again. */
const parse = (text: string) => ReactMarkdown({
  remarkPlugins: [remarkGfm],
  components: {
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
    img: ({ alt }) => <span className="text-muted-foreground">[image: {alt || 'no description'}]</span>,
    // A wide table scrolls in a box of its own.
    table: ({ children }) => <div className="max-w-full overflow-x-auto"><table>{children}</table></div>
  },
  children: text
})

/** Raw HTML stays text, links open in the user's browser, and images are never fetched. */
export const Markdown = memo(function Markdown({ text, find }: { text: string; find?: Highlight }) {
  const tree = useMemo(() => parse(text), [text])
  const shown = useMemo(() => highlight(tree, find), [tree, find])
  return <div className="markdown-body min-w-0 text-sm select-text">{shown}</div>
})
