import { Pencil, Star } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { browser, type Bookmark } from '@/lib/browser'
import { errorText, log } from '@/lib/ipc'
import { useLoad } from '@/lib/use-load'
import { t } from '@/lib/i18n'
import { Field, FormDialog, IconButton } from '../shell/common'

function validate(url: string) {
  if (!/^https?:\/\//i.test(url)) throw Error(t('Only HTTP and HTTPS bookmarks are allowed.'))
  const parsed = new URL(url)
  if (parsed.username || parsed.password) throw Error(t('Remove credentials from the bookmark URL.'))
}

export function useBookmarks(url: string, title: string, fail: (error: unknown) => void) {
  const { data, reload, error } = useLoad('browser-bookmarks', () => browser.bookmarks())
  const [busy, setBusy] = useState(false)
  const current = data?.find(item => item.url === url)
  const toggle = async () => {
    setBusy(true)
    try {
      if (current) await browser.removeBookmark(current.id)
      else {
        validate(url)
        await browser.saveBookmark({ title: title || url, url })
      }
      await reload()
    } catch (error) {
      fail(error)
    } finally {
      setBusy(false)
    }
  }
  return {
    reload,
    star: <IconButton label={current ? t('Remove bookmark') : t('Bookmark page')} aria-pressed={!!current}
      disabled={busy || !url || url === 'about:blank'} onClick={() => void toggle()}>
      <Star fill={current ? 'currentColor' : 'none'} />
    </IconButton>,
    bar: <BookmarkBar items={data ?? []} reload={reload} fail={fail} />,
    error
  }
}

function BookmarkBar({ items, reload, fail }: {
  items: Bookmark[]
  reload: () => Promise<void>
  fail: (error: unknown) => void
}) {
  const [folder, setFolder] = useState('')
  const [draft, setDraft] = useState<Bookmark>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const folders = [...new Set(items.map(item => item.folder).filter(Boolean))]
  const filter = folders.includes(folder) ? folder : ''
  const open = async (item: Bookmark) => {
    validate(item.url)
    await browser.openBookmark(item.id)
  }
  const save = async (remove: boolean) => {
    if (!draft) return
    setBusy(true)
    try {
      if (remove) await browser.removeBookmark(draft.id)
      else {
        const { id, title, url, folder, position } = draft
        validate(url)
        await browser.saveBookmark({ id, title, url, folder, position })
      }
      await reload()
      setDraft(undefined)
    } catch (error) {
      log('warn', 'bookmark_change_failed', { remove })
      setError(errorText(error))
    } finally {
      setBusy(false)
    }
  }
  return <div aria-label={t('Bookmarks')} className="flex min-w-0 items-center gap-1 overflow-x-auto border-b border-border px-2 py-1 text-xs">
    {folders.length > 0 && <select aria-label={t('Bookmark folder')} className="max-w-32 shrink-0 rounded-sm bg-background outline-none focus-visible:ring-2 focus-visible:ring-ring" value={filter}
      onChange={e => setFolder(e.target.value)}>
      <option value="">{t('All folders')}</option>
      {folders.map(f => <option key={f} value={f!}>{f}</option>)}
    </select>}
    {!items.length && <span className="text-muted-foreground">{t('Use the star to save a page.')}</span>}
    {items.filter(item => !filter || item.folder === filter).map(item =>
      <div key={item.id} className="flex shrink-0 items-center">
        <Button variant="ghost" size="xs" title={item.url} onClick={() => void open(item).catch(fail)}>
          <span className="max-w-32 truncate">{item.title}</span>
        </Button>
        <IconButton label={t('Edit ') + item.title} onClick={() => { setDraft(item); setError('') }}><Pencil /></IconButton>
      </div>)}
    {draft && <FormDialog title={t('Edit bookmark')} submit={t('Save bookmark')} busy={busy} error={error}
      extra={<Button variant="ghost" type="button" disabled={busy} onClick={() => void save(true)}>{t('Delete bookmark')}</Button>}
      onSubmit={() => void save(false)} onClose={() => setDraft(undefined)}>
      <Field label={t('Bookmark title')}><Input required value={draft.title} onChange={e => setDraft({ ...draft, title: e.target.value })} /></Field>
      <Field label={t('Bookmark URL')}><Input required value={draft.url} onChange={e => setDraft({ ...draft, url: e.target.value })} /></Field>
      <Field label={t('Folder')}><Input value={draft.folder ?? ''} onChange={e => setDraft({ ...draft, folder: e.target.value || null })} /></Field>
      <Field label={t('Position')}><Input type="number" min="1" required value={draft.position + 1}
        onChange={e => setDraft({ ...draft, position: Number(e.target.value) - 1 })} /></Field>
    </FormDialog>}
  </div>
}
