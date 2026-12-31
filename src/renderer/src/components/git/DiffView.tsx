import { linesOf, type useReview } from './Review'
import { Fragment, memo, useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, SquareArrowOutUpRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/class-names'
import type { DiffFile, DiffLine } from '@/lib/diff'
import { openInEditor } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { IconButton } from '../shell/common'

const MAX_LINES = 1500

const ROW: Record<DiffLine['kind'], string> = {
  context: '',
  added: 'bg-(--diff-added-background)',
  removed: 'bg-(--diff-removed-background)',
  note: 'text-muted-foreground italic'
}
const MARK: Record<DiffLine['kind'], string> = { context: ' ', added: '+', removed: '-', note: '' }

type Props = { file: DiffFile; review: ReturnType<typeof useReview> }

function Lines({ file, review }: Props) {
  const [all, setAll] = useState(false)
  // Lines being marked with the mouse, or with Shift from the last number clicked.
  const [marked, setMarked] = useState<{ hunk: number; side: 0 | 1; from: number; to: number } | null>(null)
  const last = useRef<{ hunk: number; side: 0 | 1; row: number } | null>(null)
  const finish = useRef<() => void>(() => undefined)
  finish.current = () => {
    if (!marked) return
    setMarked(null)
    last.current = { hunk: marked.hunk, side: marked.side, row: marked.from }
    const [from, to] = [Math.min(marked.from, marked.to), Math.max(marked.from, marked.to)]
    const has = (line: DiffLine): boolean => (marked.side ? line.newLine : line.oldLine) !== null
    review.range(file.path, marked.side ? 'new' : 'old', file.hunks[marked.hunk].lines.slice(from, to + 1).filter(has))
  }
  const marking = marked !== null
  useEffect(() => {
    if (!marking) return
    const end = (): void => finish.current()
    window.addEventListener('mouseup', end)
    return () => window.removeEventListener('mouseup', end)
  }, [marking])
  const isMarked = (hunk: number, row: number): boolean =>
    marked?.hunk === hunk && row >= Math.min(marked.from, marked.to) && row <= Math.max(marked.from, marked.to)
  const total = file.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0)
  let left = all ? Infinity : MAX_LINES
  return (
    <>
      <div className="scrollbar-sleek overflow-x-auto select-text">
        <table className="min-w-full border-collapse font-mono text-xs leading-5 tabular-nums">
          {file.hunks.map((hunk, index) => {
            const lines = hunk.lines.slice(0, Math.max(0, left))
            left -= lines.length
            return lines.length === 0 ? null : (
              <tbody key={index}>
                <tr className="bg-muted/60 text-2xs text-muted-foreground">
                  <td colSpan={2} className="select-none" />
                  <td className="px-2 whitespace-pre">
                    <button className="hover:underline" onClick={() => review.at(file.path, lines[0], hunk.header)}>{hunk.header}</button>
                  </td>
                </tr>
                {lines.map((line, row) => (
                  <Fragment key={row}>
                  <tr data-diff={line.kind} className={cn(ROW[line.kind], isMarked(index, row) && 'bg-accent')}
                    onMouseEnter={() => { if (marked?.hunk === index) setMarked({ ...marked, to: row }) }}
                    onClick={() => { if (!window.getSelection()?.toString()) review.at(file.path, line) }}>
                    {[line.oldLine, line.newLine].map((number, side) => (
                      <td key={side} className="w-10 min-w-10 px-2 text-right text-2xs text-muted-foreground tabular-nums select-none">
                        {number && <button aria-label={t('Comment on ') + (side ? 'new' : 'old') + t(' line ') + number}
                          title={t('Drag over several numbers to comment on all of them')}
                          className="w-full hover:text-foreground hover:underline"
                          onMouseDown={(e) => {
                            if (e.button !== 0) return
                            e.preventDefault()
                            const anchor = last.current
                            const from = e.shiftKey && anchor?.hunk === index && anchor.side === side ? anchor.row : row
                            setMarked({ hunk: index, side: side as 0 | 1, from, to: row })
                          }}
                          onClick={(e) => { e.stopPropagation(); if (e.detail === 0) review.at(file.path, side ? line : { ...line, newLine: null }) }}>
                          {number}
                        </button>}
                      </td>
                    ))}
                    <td className="px-2 whitespace-pre">
                      <span
                        className={cn(
                          'mr-2 inline-block w-2 select-none',
                          line.kind === 'added' && 'text-(--diff-added)',
                          line.kind === 'removed' && 'text-(--diff-removed)'
                        )}
                      >
                        {MARK[line.kind]}
                      </span>
                      {line.text}
                    </td>
                  </tr>
                  {review.notes.filter((note) => note.path === file.path &&
                    (note.line_end ?? note.line_start) === (note.side === 'old' ? line.oldLine : line.newLine)).map((note) => (
                    <tr key={note.id}><td colSpan={3} className="bg-card p-2 font-sans text-xs">
                      <button className="w-full rounded-md border px-3 py-2 text-left hover:bg-muted" onClick={() => review.change(note)}>
                        <strong>{note.status}</strong> · {note.line_end && note.line_end !== note.line_start ? `${linesOf(note)} · ` : ''}{note.body}
                      </button>
                    </td></tr>
                  ))}
                  </Fragment>
                ))}
              </tbody>
            )
          })}
        </table>
      </div>
      {!all && total > MAX_LINES ? (
        <Button size="xs" variant="ghost" className="m-2" onClick={() => setAll(true)}>
          {t`Show ${total - MAX_LINES} more lines`}
        </Button>
      ) : null}
    </>
  )
}

const NOTES: Record<DiffFile['change'], string> = {
  modified: t('Only file permissions changed'),
  added: t('New empty file'),
  deleted: t('Empty file deleted'),
  renamed: t('Renamed without other changes')
}

export const DiffFileView = memo(function DiffFileView({ file, review }: Props) {
  const [open, setOpen] = useState(true)
  return (
    <section
      aria-label={file.path}
      className="overflow-hidden rounded-md border border-border bg-editor-surface [contain-intrinsic-size:auto_300px] [content-visibility:auto]"
    >
      <header className="flex h-8 items-center gap-2 bg-card px-2 text-xs">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded text-left outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          {open ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
          <span className="truncate font-mono" title={file.path}>
            {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
          </span>
        </button>
        <span className="shrink-0 text-(--diff-added) tabular-nums">+{file.added}</span>
        <span className="shrink-0 text-(--diff-removed) tabular-nums">−{file.removed}</span>
        {file.change === 'deleted' ? null : (
          <IconButton label={t('Open file')} onClick={() => openInEditor(file.path)}>
            <SquareArrowOutUpRight />
          </IconButton>
        )}
      </header>
      {open ? (
        file.hunks.length > 0 ? (
          <Lines file={file} review={review} />
        ) : (
          <p className="p-3 text-xs text-muted-foreground">{file.binary ? t('Binary file') : NOTES[file.change]}</p>
        )
      ) : null}
    </section>
  )
})
