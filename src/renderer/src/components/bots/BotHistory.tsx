import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { call, report } from '@/lib/ipc'
import { useLoad } from '@/lib/use-load'
import { t } from '@/lib/i18n'
import { ErrorNote } from '../shell/common'

type Chat = { id: number; title: string; closed: number }
type Ask = { id: number; question: string; status: string; title: string }

export function BotHistory({ bot, open, onChanged }: { bot: string; open: (id: number) => void; onChanged?: () => Promise<void> }) {
  const [status, setStatus] = useState('pending')
  const [busy, setBusy] = useState(false)
  const active = useRef(false)
  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  const chats = useLoad('chats:' + bot, () => call<Chat[]>('bot_chats_list', { bot }))
  const asks = useLoad('asks:' + bot + status, () => call<Ask[]>('bot_asks_list', { bot, status }))
  async function change(chat?: number, close = false) {
    setBusy(true)
    try {
      if (close) await call('bot_chats_close', { bot, chat })
      else {
        const opened = await call<Chat>('bot_chats_open', { bot, chat })
        if (active.current) open(opened.id)
      }
      await Promise.all([chats.reload(), onChanged?.()])
    } catch (e) { report(t('Could not change chat'), e) } finally { setBusy(false) }
  }
  return <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto">
    <div className="mx-auto grid max-w-3xl gap-4 p-6 text-sm">
      <div className="flex items-center justify-between"><strong>{t('Chats')}</strong>
        <Button size="sm" disabled={busy} onClick={() => void change()}>{t('New chat')}</Button>
      </div>
      {chats.error && <ErrorNote retry={chats.reload}>{chats.error}</ErrorNote>}
      {chats.data?.map((chat) => <div key={chat.id} className="flex items-center gap-2 border-b pb-2">
        <span className="min-w-0 flex-1 truncate">#{chat.id} · {chat.title || t('Untitled')} {chat.closed ? t('· Closed') : ''}</span>
        <Button size="xs" variant="outline" disabled={busy} onClick={() => void change(chat.id)}>{t('Open')}</Button>
        {!chat.closed && <Button size="xs" variant="ghost" disabled={busy} onClick={() => void change(chat.id, true)}>{t('Close')}</Button>}
      </div>)}
      <div className="flex items-center justify-between"><strong>{t('Asks')}</strong>
        <select className="rounded-md border bg-background p-2" aria-label={t('Ask status')} value={status} onChange={(e) => setStatus(e.target.value)}>
          {['pending', 'answered', 'cancelled'].map((state) => <option key={state}>{state}</option>)}
        </select>
      </div>
      {asks.error && <ErrorNote retry={asks.reload}>{asks.error}</ErrorNote>}
      {asks.data?.length === 0 && <p className="text-muted-foreground">{t`No ${status} questions.`}</p>}
      {asks.data?.map((ask) => <article key={ask.id} className="grid gap-1 break-words rounded-lg border p-3">
        <span className="text-xs text-muted-foreground">{ask.title}</span>{ask.question} · {ask.status}
      </article>)}
    </div>
  </div>
}
