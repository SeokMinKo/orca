import '@/assets/markdown-preview.css'
import '@/assets/chat-find.css'
import { memo, useLayoutEffect, useMemo, useRef } from 'react'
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
  const rootRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    const boxes = (): HTMLElement[] => [
      ...root.querySelectorAll<HTMLElement>('pre'),
      ...[...root.children].filter((el): el is HTMLElement => el.tagName === 'DIV')
    ]
    if (boxes().length === 0) return
    let alive = true
    const sync = (): void => {
      if (!alive || !root.isConnected) return
      let changed = false
      let overhangs = false
      const targets = boxes()
      for (const box of targets) {
        const next = box.scrollWidth > box.clientWidth + 1 ? '1' : null
        if (box.getAttribute('data-hscroll') !== next) {
          if (next) box.setAttribute('data-hscroll', next)
          else box.removeAttribute('data-hscroll')
          changed = true
        }
      }
      const rootBottom = root.getBoundingClientRect().bottom
      if (rootBottom > 0) {
        for (const box of targets) {
          if (box.getBoundingClientRect().bottom > rootBottom + 0.5) {
            overhangs = true
            break
          }
        }
      }
      // WebKit attaches overflow-x: auto horizontal scrollbars after Pass 1 without re-measuring .markdown-body.
      // Switching data-hscroll -> overflow-x: scroll and forcing a synchronous flow-root reflow before paint eliminates any overhang.
      if (changed || overhangs) {
        root.style.display = 'block'
        void root.offsetHeight
        root.style.display = ''
        void root.offsetHeight
      }
    }
    sync()
    let timer = 0
    const schedule = (): void => {
      window.clearTimeout(timer)
      timer = window.setTimeout(sync, 0)
    }
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null
    observer?.observe(root)
    void document.fonts?.ready.then(sync)
    return () => {
      alive = false
      window.clearTimeout(timer)
      observer?.disconnect()
    }
  }, [shown])
  return <div ref={rootRef} className="markdown-body min-w-0 text-sm select-text">{shown}</div>
})
