import { useRef, useState } from 'react'
import { Paperclip, X } from 'lucide-react'
import { errorText, log, type SidecarContextPreview } from '@/lib/ipc'
import { local } from '@/lib/local'
import type { View } from '@/lib/sidecar'
import { SidecarIconButton } from './SidecarIconButton'

/** Says what goes out with a question, shows exactly that text, and leaves it out. Plain elements: the small window has no room for more.
 * Its `key` has to be the label: a preview that stays until effects ran would be of the view before. */
export function ContextChip({ view, included, toggle, disabled }: { view: View; included: boolean; toggle: () => void; disabled?: boolean }) {
  const [shown, setShown] = useState<{ preview?: SidecarContextPreview; error?: string } | null>(null)
  const run = useRef(0)
  const { label } = view
  const open = async (): Promise<void> => {
    const id = ++run.current
    if (shown) return setShown(null)
    setShown({})
    try {
      const preview = await local.previewContext(await view.read())
      if (id === run.current) setShown({ preview })
    } catch (error) {
      log('warn', 'sidecar_context_preview_failed', { label, reason: errorText(error) })
      if (id === run.current) setShown({ error: errorText(error) })
    }
  }
  const { preview, error } = shown ?? {}
  return (
    <div className="grid min-w-0 gap-1">
      {shown && (
        <section aria-label="첨부 컨텍스트 미리보기" className="grid gap-1 rounded-md border border-border bg-muted p-2 text-2xs">
          <div className="flex items-center gap-1 text-muted-foreground">
            <span role="status" className="min-w-0 flex-1 tabular-nums">
              {error ? '첨부할 수 없음' : !preview ? '읽는 중…' :
                [`${preview.chars.toLocaleString()}자`, preview.truncated && '일부만 첨부', preview.redacted && '비밀값 가림', !included && '이번 질문에서 제외됨'].filter(Boolean).join(' · ')}
            </span>
            <SidecarIconButton label="미리보기 닫기" onClick={() => void open()}><X /></SidecarIconButton>
          </div>
          {error ? <p role="alert" className="break-words text-destructive">{error}</p>
            : preview && <pre className="scrollbar-sleek max-h-40 overflow-auto font-mono break-all whitespace-pre-wrap select-text">{preview.text}</pre>}
        </section>
      )}
      <div className="flex min-w-0 items-center gap-1 text-2xs">
        <button type="button" aria-expanded={!!shown} title="전달될 내용 보기" onClick={() => void open()}
          className={'inline-flex min-w-0 items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 outline-none hover:bg-accent focus-visible:ring-1 focus-visible:ring-ring '
            + (included ? 'text-foreground' : 'text-muted-foreground line-through')}>
          <Paperclip className="size-3 shrink-0" aria-hidden="true" />
          <span className="truncate">첨부 컨텍스트: {label}</span>
        </button>
        <button type="button" aria-pressed={included} aria-label="컨텍스트 첨부" disabled={disabled} onClick={toggle}
          className="shrink-0 rounded-md px-1 py-0.5 text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring">
          {included ? '해제' : '다시 첨부'}
        </button>
      </div>
    </div>
  )
}
