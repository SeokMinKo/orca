import '@/assets/markdown-preview.css'
import '@/assets/chat-find.css'
import { Children, isValidElement, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Check, Copy } from 'lucide-react'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Token } from '@/lib/code-language'
import { fileLink, splitFiles, type FileLink } from '@/lib/file-links'
import { call, report } from '@/lib/ipc'
import { openFileLink } from '@/lib/open-file-link'
import { highlight, type Highlight } from '@/lib/textHighlight'
import { t } from '@/lib/i18n'
import { ChatCodeBlock, ChatCodeSources } from './ChatCodeBlock'
import { collectCodeSources, type CodeSources } from './markdownCodeSource'

const isWebLink = (url: string | undefined): url is string => /^https?:\/\//i.test(url ?? '')

function FileButton({ link, children }: { link: FileLink; children: ReactNode }) {
  return (
    <button type="button" className="file-link" title={`${link.path}${link.line ? `:${link.line}` : ''}`} onClick={() => openFileLink(link)}>
      {children}
    </button>
  )
}

/** `code` of a block keeps its text for a search; colours come only while it is one plain text. */
function BlockCode({ language, children }: { language: string; children?: ReactNode }) {
  const text = typeof children === 'string' ? children : null
  const [colored, setColored] = useState<{ text: string; tokens: Token[] } | null>(null)
  useEffect(() => {
    if (text === null || !language) return
    let active = true
    void import('@/lib/code-language').then(({ colorCode }) => {
      const tokens = active ? colorCode(text, language) : null
      if (tokens) setColored({ text, tokens })
    })
    return () => { active = false }
  }, [text, language])
  return (
    <code>
      {colored && colored.text === text
        ? colored.tokens.map((token, index) => (token.className ? <span key={index} className={token.className}>{token.text}</span> : token.text))
        : children}
    </code>
  )
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const pre = useRef<HTMLPreElement>(null)
  const [copied, setCopied] = useState(false)
  const copy = (): void => {
    navigator.clipboard.writeText((pre.current?.textContent ?? '').replace(/\n$/, '')).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    }, (e) => report(t('Could not copy'), e))
  }
  return (
    <div className="code-block">
      <pre ref={pre}>{children}</pre>
      <button type="button" aria-label={t('Copy code')} title={t('Copy code')} onClick={copy}>{copied ? <Check /> : <Copy />}</button>
    </div>
  )
}

type Node = { type: string; value?: string; url?: string; children?: Node[] }
/** File names in the text become links of their own, but not inside links and code. */
const fileNames = () => (tree: Node): void => {
  const walk = (node: Node): void => {
    if (!node.children || node.type === 'link') return
    node.children = node.children.flatMap((child): Node[] => {
      if (child.type !== 'text' || !child.value) {
        walk(child)
        return [child]
      }
      const parts = splitFiles(child.value)
      return parts.length === 1 && typeof parts[0] === 'string' ? [child] : parts.map((part) => (typeof part === 'string'
        ? { type: 'text', value: part } : { type: 'link', url: part.text, children: [{ type: 'text', value: part.text }] }))
    })
  }
  walk(tree)
}

const linkedFile = (href: string | undefined): FileLink | null => {
  if (!href) return null
  try {
    return fileLink(decodeURI(href))
  } catch {
    return null
  }
}

/** Called and not mounted, so a search marks the finished tree and nothing is parsed again. */
const parse = (text: string, blocks: CodeSources, copyCodeBlocks: boolean) => ReactMarkdown({
  remarkPlugins: copyCodeBlocks
    ? [remarkGfm, () => (tree) => {
        // Micromark drops one leading BOM before assigning offsets.
        const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
        collectCodeSources(tree, source, blocks)
      }, fileNames]
    : [remarkGfm, fileNames],
  urlTransform: (url) => (linkedFile(url) ? url : defaultUrlTransform(url)),
  components: {
    a: ({ href, children }) =>
      isWebLink(href) ? (
        <a
          href={href}
          title={href}
          onClick={(event) => {
            event.preventDefault()
            call('open_external', { url: href }).catch((e) => report(t('Could not open the link'), e))
          }}
        >
          {children}
        </a>
      ) : linkedFile(href) ? (
        <FileButton link={linkedFile(href)!}>{children}</FileButton>
      ) : (
        <span className="font-medium">{children}</span>
      ),
    pre: ({ node, children, ...rest }) => {
      const code = Children.toArray(children)[0]
      const props = isValidElement<{ className?: string; children?: ReactNode }>(code) ? code.props : null
      const block = <BlockCode language={/language-(\S+)/.exec(props?.className ?? '')?.[1] ?? ''}>{props?.children}</BlockCode>
      return copyCodeBlocks
        ? <ChatCodeBlock node={node} {...rest}>{block}</ChatCodeBlock>
        : <CodeBlock>{block}</CodeBlock>
    },
    code: ({ children }) => {
      const link = typeof children === 'string' ? fileLink(children) : null
      return link ? <FileButton link={link}><code>{children}</code></FileButton> : <code>{children}</code>
    },
    img: ({ alt }) => <span className="text-muted-foreground">{t('[image:')} {alt || t('no description')}]</span>,
    // A wide table scrolls in a box of its own.
    table: ({ children }) => <div className="max-w-full overflow-x-auto"><table>{children}</table></div>
  },
  children: text
})

/** Raw HTML stays text, links open in the user's browser, and images are never fetched. */
export type MarkdownProps = { text: string; find?: Highlight; copyCodeBlocks?: boolean }

export const Markdown = memo(function Markdown({ text, find, copyCodeBlocks = false }: MarkdownProps) {
  const { tree, blocks } = useMemo(() => {
    const blocks: CodeSources = new Map()
    return { tree: parse(text, blocks, copyCodeBlocks), blocks }
  }, [text, copyCodeBlocks])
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
  return (
    <div ref={rootRef} className="markdown-body min-w-0 text-sm select-text">
      <ChatCodeSources.Provider value={blocks}>{shown}</ChatCodeSources.Provider>
    </div>
  )
})
