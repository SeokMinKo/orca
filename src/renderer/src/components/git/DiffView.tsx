import { memo, useState } from 'react'
import { ChevronDown, ChevronRight, SquareArrowOutUpRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/class-names'
import type { DiffFile, DiffLine } from '@/lib/diff'
import { openInEditor } from '@/store/app-store'
import { IconButton } from '../shell/common'

const MAX_LINES = 1500

const ROW: Record<DiffLine['kind'], string> = {
  context: '',
  added: 'bg-(--diff-added-background)',
  removed: 'bg-(--diff-removed-background)',
  note: 'text-muted-foreground italic'
}
const MARK: Record<DiffLine['kind'], string> = { context: ' ', added: '+', removed: '-', note: '' }

function Lines({ file }: { file: DiffFile }) {
  const [all, setAll] = useState(false)
  const total = file.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0)
  let left = all ? Infinity : MAX_LINES
  return (
    <>
      <div className="scrollbar-sleek overflow-x-auto select-text">
        <table className="min-w-full border-collapse font-mono text-xs leading-5">
          {file.hunks.map((hunk, index) => {
            const lines = hunk.lines.slice(0, Math.max(0, left))
            left -= lines.length
            return lines.length === 0 ? null : (
              <tbody key={index}>
                <tr className="bg-muted/60 text-2xs text-muted-foreground">
                  <td colSpan={2} className="select-none" />
                  <td className="px-2 whitespace-pre">{hunk.header}</td>
                </tr>
                {lines.map((line, row) => (
                  <tr key={row} data-diff={line.kind} className={ROW[line.kind]}>
                    {[line.oldLine, line.newLine].map((number, side) => (
                      <td key={side} className="w-10 min-w-10 px-2 text-right text-2xs text-muted-foreground/70 tabular-nums select-none">
                        {number}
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
                ))}
              </tbody>
            )
          })}
        </table>
      </div>
      {!all && total > MAX_LINES ? (
        <Button size="xs" variant="ghost" className="m-2" onClick={() => setAll(true)}>
          Show {total - MAX_LINES} more lines
        </Button>
      ) : null}
    </>
  )
}

const NOTES: Record<DiffFile['change'], string> = {
  modified: 'Only file permissions changed',
  added: 'New empty file',
  deleted: 'Empty file deleted',
  renamed: 'Renamed without other changes'
}

export const DiffFileView = memo(function DiffFileView({ file }: { file: DiffFile }) {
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
          <IconButton label="Open file" onClick={() => openInEditor(file.path)}>
            <SquareArrowOutUpRight />
          </IconButton>
        )}
      </header>
      {open ? (
        file.hunks.length > 0 ? (
          <Lines file={file} />
        ) : (
          <p className="p-3 text-xs text-muted-foreground">{file.binary ? 'Binary file' : NOTES[file.change]}</p>
        )
      ) : null}
    </section>
  )
})
