import { useEffect, useRef, type RefObject } from 'react'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { css } from '@codemirror/lang-css'
import { html } from '@codemirror/lang-html'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { markdown } from '@codemirror/lang-markdown'
import { python } from '@codemirror/lang-python'
import { rust } from '@codemirror/lang-rust'
import {
  bracketMatching,
  HighlightStyle,
  indentOnInput,
  syntaxHighlighting,
  type LanguageSupport
} from '@codemirror/language'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState, type Extension } from '@codemirror/state'
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers
} from '@codemirror/view'
import { tags as t } from '@lezer/highlight'
import { useIsDark } from '@/lib/theme'

const LANGUAGES: Record<string, () => LanguageSupport> = {
  ts: () => javascript({ typescript: true }),
  tsx: () => javascript({ typescript: true, jsx: true }),
  js: () => javascript({ jsx: true }),
  json,
  css,
  html,
  md: () => markdown(),
  py: python,
  rs: rust
}
const ALIASES: Record<string, string> = {
  mts: 'ts', cts: 'ts', jsx: 'js', mjs: 'js', cjs: 'js', scss: 'css', htm: 'html', svg: 'html',
  xml: 'html', markdown: 'md', mdx: 'md', jsonc: 'json', webmanifest: 'json', pyi: 'py'
}

function languageFor(path: string): Extension {
  const extension = path.split('.').pop()?.toLowerCase() ?? ''
  return LANGUAGES[ALIASES[extension] ?? extension]?.() ?? []
}

const colors = (dark: boolean): Extension =>
  syntaxHighlighting(
    HighlightStyle.define([
      { tag: [t.keyword, t.modifier, t.operatorKeyword], color: dark ? '#c586c0' : '#af00db' },
      { tag: [t.string, t.special(t.string), t.regexp], color: dark ? '#ce9178' : '#a31515' },
      { tag: [t.comment, t.meta], color: dark ? '#6a9955' : '#008000' },
      { tag: [t.number, t.bool, t.atom, t.null], color: dark ? '#b5cea8' : '#098658' },
      { tag: [t.function(t.variableName), t.function(t.propertyName)], color: dark ? '#dcdcaa' : '#795e26' },
      { tag: [t.typeName, t.className, t.namespace], color: dark ? '#4ec9b0' : '#267f99' },
      { tag: [t.propertyName, t.attributeName], color: dark ? '#9cdcfe' : '#0451a5' },
      { tag: [t.tagName], color: dark ? '#569cd6' : '#800000' },
      { tag: [t.heading, t.strong], fontWeight: '600' },
      { tag: t.emphasis, fontStyle: 'italic' },
      { tag: [t.link, t.url], textDecoration: 'underline' }
    ])
  )

const layout = EditorView.theme({
  '&': { height: '100%', fontSize: '12.5px', backgroundColor: 'var(--editor-surface)', color: 'var(--foreground)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.6' },
  '.cm-gutters': { backgroundColor: 'var(--editor-surface)', color: 'var(--muted-foreground)', border: 'none' },
  '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'color-mix(in srgb, var(--foreground) 5%, transparent)' },
  '.cm-cursor': { borderLeftColor: 'var(--foreground)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': {
    backgroundColor: 'color-mix(in srgb, var(--callout-note, #3b82f6) 30%, transparent)'
  },
  '.cm-panels': { backgroundColor: 'var(--card)', color: 'var(--foreground)' },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--border)' },
  '.cm-textfield': { backgroundColor: 'var(--background)', border: '1px solid var(--input)' },
  '.cm-button': { backgroundImage: 'none', backgroundColor: 'var(--secondary)', border: '1px solid var(--border)' },
  '.cm-searchMatch': { backgroundColor: 'color-mix(in srgb, var(--markdown-search-match) 40%, transparent)' }
})

/** What the user looks at: the selected lines, else the file, from the first line on screen when it is long. */
export type Look = { text: string; startLine?: number; endLine?: number; truncated?: boolean }
const LONG = 12_000

function lookAt(view: EditorView): Look {
  const { doc, selection: { main } } = view.state
  const lines = (from: number, to: number, truncated?: boolean): Look => {
    const [first, last] = [doc.lineAt(from), doc.lineAt(to)]
    return { text: doc.sliceString(first.from, last.to), startLine: first.number, endLine: last.number, truncated }
  }
  if (!main.empty) return lines(main.from, main.to)
  if (doc.length <= LONG) return { text: doc.toString() }
  const top = view.lineBlockAtHeight(view.scrollDOM.scrollTop).from
  return lines(top, Math.min(top + LONG, doc.length), true)
}

/** Remount with a new `key` to open another file; `text` is only read then. */
export default function CodeEditor({
  path,
  text,
  line,
  column,
  jump,
  onChange,
  onSave,
  look
}: {
  path: string
  text: string
  line?: number
  /** Counted from 1 in UTF-16 units, as CodeMirror does. */
  column?: number
  /** Changes with each request, so asking for the same line again goes there again. */
  jump?: number
  onChange: (text: string) => void
  onSave: () => void
  look?: RefObject<(() => Look) | null>
}) {
  const host = useRef<HTMLDivElement>(null)
  const editor = useRef<EditorView | null>(null)
  const palette = useRef(new Compartment())
  const dark = useIsDark()
  const handlers = useRef({ onChange, onSave })
  handlers.current = { onChange, onSave }

  useEffect(() => {
    const view = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: text,
        extensions: [
          lineNumbers(),
          highlightActiveLine(),
          highlightActiveLineGutter(),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          highlightSelectionMatches(),
          search({ top: true }),
          EditorState.allowMultipleSelections.of(true),
          // Keep the file's own line ending instead of turning every CRLF into LF.
          EditorState.lineSeparator.of(text.includes('\r\n') ? '\r\n' : '\n'),
          keymap.of([
            { key: 'Mod-s', preventDefault: true, run: () => (handlers.current.onSave(), true) },
            indentWithTab,
            ...defaultKeymap,
            ...historyKeymap,
            ...searchKeymap
          ]),
          EditorView.contentAttributes.of({ 'aria-label': `Editor for ${path}` }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              handlers.current.onChange(update.state.sliceDoc())
            }
          }),
          languageFor(path),
          layout,
          palette.current.of([])
        ]
      })
    })
    editor.current = view
    if (look) look.current = () => lookAt(view)
    return () => {
      if (look) look.current = null
      view.destroy()
      editor.current = null
    }
    // `text` seeds the document; later edits live in the editor.
  }, [path])

  useEffect(() => {
    editor.current?.dispatch({
      effects: palette.current.reconfigure([EditorView.darkTheme.of(dark), colors(dark)])
    })
  }, [dark])

  useEffect(() => {
    const view = editor.current
    if (view && line) {
      const target = view.state.doc.line(Math.min(line, view.state.doc.lines))
      const anchor = Math.min(target.from + (column ?? 1) - 1, target.to)
      view.dispatch({
        selection: { anchor },
        effects: EditorView.scrollIntoView(anchor, { y: 'center' })
      })
      view.focus()
    }
  }, [line, column, jump])

  return <div ref={host} className="h-full min-h-0 overflow-hidden" />
}
