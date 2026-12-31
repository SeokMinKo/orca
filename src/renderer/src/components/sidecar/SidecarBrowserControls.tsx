import { ChevronDown, ChevronUp, KeyRound, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { browser, type BrowserFindResult, type BrowserLoadError, type BrowserShortcutAction, type DownloadFinishedEvent, type LoginOffer, type PendingDialog, type PendingDownload } from '@/lib/browser'
import { megabytes } from '@/lib/format'
import { errorText, log } from '@/lib/ipc'
import { isPrimaryMod, isShortcutKey } from '@/lib/keyboard/shortcut-platform'
import { IconButton } from '../shell/IconButton'

const KEYS = [['l', 'focus_address'], ['r', 'reload'], ['[', 'back'], [']', 'forward'], ['f', 'find']] as const

/** The same keys the native page reports; zoom has its own listener. */
export function shortcutAction(event: KeyboardEvent): BrowserShortcutAction | undefined {
  if (!isPrimaryMod(event) || event.altKey || event.isComposing) return undefined
  if (event.shiftKey) return isShortcutKey(event, 'm') ? 'toggle_maximize' : undefined
  return KEYS.find(([key]) => isShortcutKey(event, key))?.[1]
}

/** A question only its buttons or Esc answer. The native page hides under any alertdialog. */
function Ask({ title, description, accept, cancel, destructive, children, onAnswer }: {
  title: string
  description?: ReactNode
  accept: string
  /** Without one, Esc accepts. */
  cancel?: string
  destructive?: boolean
  children?: ReactNode
  onAnswer: (accepted: boolean) => void
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && onAnswer(!cancel)}>
      <DialogContent role="alertdialog" scrollable showCloseButton={false} className="sm:max-w-md" onInteractOutside={(event) => event.preventDefault()}>
        <form className="grid min-w-0 gap-4" onSubmit={(event: FormEvent) => { event.preventDefault(); onAnswer(true) }}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription className={description ? 'break-words' : 'sr-only'}>{description ?? title}</DialogDescription>
          </DialogHeader>
          {children}
          <DialogFooter>
            {cancel && <Button type="button" variant="outline" autoFocus={destructive} onClick={() => onAnswer(false)}>{cancel}</Button>}
            <Button type="submit" variant={destructive ? 'destructive' : 'default'} autoFocus={!destructive}>{accept}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export const CloseConfirm = ({ onAnswer }: { onAnswer: (close: boolean) => void }) => (
  <Ask title="브라우저를 닫을까요?" description="진행 중인 녹화나 액션 재생이 중단되고, 저장하지 않은 스텝은 사라집니다. 다른 탭으로 옮기기만 하면 계속 진행됩니다."
    accept="중단하고 닫기" cancel="계속 사용" destructive onAnswer={onAnswer} />
)

export function PageDialog({ dialog, onAnswer }: { dialog: PendingDialog; onAnswer: (accepted: boolean, text?: string) => void }) {
  const [text, setText] = useState(dialog.defaultText ?? '')
  const prompt = dialog.kind === 'prompt'
  return (
    <Ask title="페이지의 메시지" description={`${dialog.origin} 에서 보냈습니다.`} accept="확인" cancel={dialog.kind === 'alert' ? undefined : '취소'}
      onAnswer={(accepted) => onAnswer(accepted, prompt && accepted ? text : undefined)}>
      <p className="scrollbar-sleek max-h-60 overflow-y-auto text-sm break-words whitespace-pre-wrap select-text">{dialog.message}</p>
      {prompt && <Input aria-label="응답 입력" autoFocus autoComplete="off" value={text} onChange={(event) => setText(event.target.value)} />}
    </Ask>
  )
}

export const DownloadDialog = ({ download, onAnswer }: { download: PendingDownload; onAnswer: (allow: boolean) => void }) => (
  <Ask title="이 파일을 저장할까요?" description={`${download.origin} 에서 받는 파일을 다운로드 폴더에 저장합니다.`} accept="저장" cancel="취소" onAnswer={onAnswer}>
    <p className="text-sm break-words">
      <strong>{download.filename}</strong>{' '}
      <span className="text-muted-foreground tabular-nums">{download.totalBytes === null ? '크기 알 수 없음' : megabytes(download.totalBytes)}</span>
    </p>
  </Ask>
)

/** Null for a download the user cancelled. */
export function downloadText({ filename, status, path, error }: DownloadFinishedEvent): string | null {
  if (status === 'cancelled') return null
  if (status === 'completed') return `${filename} 저장됨${path ? ` · ${path}` : ''}`
  return `${filename} ${status === 'blocked' ? '다운로드가 차단되었습니다' : '다운로드에 실패했습니다'}${error ? ` · ${error}` : ''}`
}

export function Notice({ close, onClose, calm, children }: { close: string; onClose: () => void; calm?: boolean; children: ReactNode }) {
  return (
    <div role={calm ? 'status' : 'alert'}
      className={`flex shrink-0 items-center gap-1 border-b border-border bg-muted/30 px-2 py-1 text-xs ${calm ? 'text-foreground' : 'text-status-warning-text'}`}>
      <p className="min-w-0 flex-1 break-words">{children}</p>
      <IconButton label={close} side="bottom" onClick={onClose}><X /></IconButton>
    </div>
  )
}

export function LoginOfferBar({ offer, onAnswer }: {
  offer: LoginOffer
  onAnswer: (choice: 'save' | 'later' | 'never', username?: string) => Promise<void>
}) {
  const [username, setUsername] = useState(offer.username)
  const [busy, setBusy] = useState(false)
  const answer = (choice: 'save' | 'later' | 'never') => {
    setBusy(true)
    void onAnswer(choice, username.trim()).finally(() => setBusy(false))
  }
  return (
    <form role="alert" aria-label="Vault 저장 제안" className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-muted/30 px-2 py-1.5 text-xs"
      onSubmit={(event) => { event.preventDefault(); answer('save') }}>
      <KeyRound className="size-3.5 shrink-0" />
      <p className="min-w-40 flex-1 break-words">
        {offer.update ? '바뀐 비밀번호를 Vault에 업데이트하시겠습니까?' : '이 로그인을 Vault에 저장하시겠습니까?'}{' '}
        <span className="text-muted-foreground">{new URL(offer.origin).host}{offer.username && ` · ${offer.username}`}</span>
      </p>
      {!offer.username && <Input density="compact" className="w-40" aria-label="저장할 아이디" placeholder="아이디" autoComplete="off" spellCheck={false}
        value={username} onChange={(event) => setUsername(event.target.value)} />}
      <Button size="xs" type="submit" disabled={busy || !username.trim()}>{offer.update ? '업데이트' : '저장'}</Button>
      <Button size="xs" type="button" variant="outline" disabled={busy} onClick={() => answer('later')}>나중에</Button>
      {!offer.update && <Button size="xs" type="button" variant="ghost" disabled={busy} onClick={() => answer('never')}>이 사이트는 저장 안 함</Button>}
    </form>
  )
}

export function LoadError({ error, retry }: { error: BrowserLoadError; retry: () => void }) {
  // The address may hold a secret, so only the kind of failure is logged.
  useEffect(() => log('warn', 'browser_load_failed', { code: error.code, domain: error.domain }), [error.code, error.domain])
  return (
    <div role="alert" className="absolute inset-0 grid place-content-center justify-items-center gap-2 overflow-auto bg-background p-4 text-center text-sm">
      <strong>페이지를 열지 못했습니다</strong>
      <p className="max-w-md break-words text-muted-foreground">{error.message}</p>
      <p className="max-w-md font-mono text-xs break-all text-muted-foreground select-text">{error.url}</p>
      <Button size="sm" onClick={retry}>다시 시도</Button>
    </div>
  )
}

const FIND_DELAY_MS = 120
/** The page marks no more than this. */
const MAX_FOUND = 500

export function PageFind({ round, loading, onClose, fail }: {
  /** Grows when the find key is pressed again, which selects what was typed. */
  round: number
  loading: boolean
  onClose: () => void
  fail: (error: unknown) => void
}) {
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<BrowserFindResult | null>(null)
  const field = useRef<HTMLInputElement>(null)
  /** What the page has marked. Asking for it again goes on to the next match. */
  const marked = useRef('')
  const run = useRef(0)
  const search = useCallback((text: string, direction: 'next' | 'prev' = 'next') => {
    const id = ++run.current
    marked.current = text
    browser.find(text, direction, !text).then((result) => {
      if (id === run.current) setFound(text ? result : null)
    }).catch((error) => {
      if (id !== run.current) return
      marked.current = ''
      fail(error)
    })
  }, [fail])
  useEffect(() => { field.current?.focus(); field.current?.select() }, [round])
  useEffect(() => {
    if (loading) {
      // The marks went with the page they were in.
      run.current++
      marked.current = ''
      setFound(null)
      return
    }
    const timer = window.setTimeout(() => { if (query !== marked.current) search(query) }, FIND_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [query, loading, search])
  useEffect(() => () => {
    run.current++
    if (marked.current) browser.find('', 'next', true).catch((error) => log('warn', 'browser_find_clear_failed', { reason: errorText(error) }))
  }, [])
  const go = (direction: 'next' | 'prev') => {
    if (query && !loading) search(query, query === marked.current ? direction : 'next')
  }
  return (
    <div role="search" aria-label="페이지 내 찾기" className="flex min-w-0 shrink-0 items-center gap-1 border-b border-border bg-background px-2 py-1 text-xs"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }}>
      <Input ref={field} density="compact" autoFocus aria-label="페이지에서 찾기" placeholder="페이지에서 찾기" value={query} spellCheck={false}
        autoComplete="off" autoCapitalize="off" autoCorrect="off" className="min-w-0 flex-1" onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
          event.preventDefault()
          go(event.shiftKey ? 'prev' : 'next')
        }} />
      <span role="status" aria-label="찾은 결과" className="min-w-12 shrink-0 text-center text-muted-foreground tabular-nums">
        {found?.current ?? 0} / {found?.total ?? 0}{(found?.total ?? 0) >= MAX_FOUND ? '+' : ''}
      </span>
      <IconButton label="이전 찾기 결과" side="bottom" disabled={!found?.total} onClick={() => go('prev')}><ChevronUp /></IconButton>
      <IconButton label="다음 찾기 결과" side="bottom" disabled={!found?.total} onClick={() => go('next')}><ChevronDown /></IconButton>
      <IconButton label="찾기 닫기" side="bottom" onClick={onClose}><X /></IconButton>
    </div>
  )
}
