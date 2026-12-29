import { KeyRound, X } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { browser, type VaultEntryMeta, type VaultInput } from '@/lib/browser'
import { log } from '@/lib/ipc'
import { useLoad } from '@/lib/use-load'
import { Field, FormDialog, IconButton } from '../shell/common'

export function siteOrigin(url: string) {
  if (!url) return ''
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    log('warn', 'vault_invalid_site')
    return ''
  }
  if (parsed.username || parsed.password) return ''
  return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname))
    ? parsed.origin : ''
}

export function CredentialDialog({ initial, origin, remove, close, refresh }: {
  initial?: VaultEntryMeta
  origin?: string
  remove?: boolean
  close: () => void
  refresh: () => Promise<void>
}) {
  const [entry, setEntry] = useState<VaultInput>({
    name: initial?.name ?? '', origin: initial?.origin ?? origin ?? '', username: initial?.username ?? '',
    username_selector: initial?.username_selector, password_selector: initial?.password_selector, submit_selector: initial?.submit_selector
  })
  const input = useRef<HTMLInputElement | null>(null)
  const attach = useCallback((node: HTMLInputElement | null) => {
    if (input.current) input.current.value = ''
    input.current = node
  }, [])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = async () => {
    setBusy(true)
    try {
      if (remove && initial) await browser.vaultRemove(initial.id)
      else {
        const field = input.current!
        const password = field.value
        field.value = ''
        if (!siteOrigin(entry.origin) || !/^https?:\/\/[^/?#@*\\\s]+\/?$/i.test(entry.origin) ||
            (/^http:/i.test(entry.origin) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/i.test(entry.origin))) {
          setError('Enter an HTTPS origin without a path. HTTP is limited to localhost or 127.0.0.1.')
          return
        }
        if (initial) await browser.vaultUpdate(initial.id, entry, password || undefined)
        else await browser.vaultAdd(entry, password)
      }
      await refresh()
      close()
    } catch {
      log('warn', 'vault_change_failed', { remove: !!remove, edit: !!initial })
      setError('Vault change failed. Check the origin, form hints and system credential store.')
    } finally {
      setBusy(false)
    }
  }
  const text = (key: keyof VaultInput, label: string, optional = false) =>
    <Field label={label}><Input aria-label={label} value={entry[key] ?? ''} required={!optional}
      readOnly={key === 'origin' && !!origin} autoComplete="off" spellCheck={false}
      onChange={e => setEntry({ ...entry, [key]: e.target.value || (optional ? null : '') })} /></Field>
  return <FormDialog title={remove ? 'Delete ' + initial?.name + '?' : initial ? 'Edit credential' : 'Add credential'}
    description={remove ? 'This also removes the password from the system credential store.' :
      'Use HTTPS. HTTP is allowed only on localhost and 127.0.0.1. Include the port if needed.'}
    submit={remove ? 'Delete credential' : 'Save credential'} destructive={remove} busy={busy} error={error}
    onSubmit={() => void submit()} onClose={close}>
    {!remove && <>
      {text('name', 'Name')}
      {text('origin', 'Origin')}
      {text('username', 'Username')}
      <Field label="Password"><Input type="password" aria-label="Password" ref={attach} autoComplete="new-password"
        required={!initial} placeholder={initial ? '•••••••• (leave blank to keep)' : ''} /></Field>
      <details><summary className="cursor-pointer text-sm">Optional form selectors</summary>
        <div className="grid gap-2 pt-2">
          {text('username_selector', 'Username selector', true)}
          {text('password_selector', 'Password selector', true)}
          {text('submit_selector', 'Submit selector', true)}
        </div>
      </details>
    </>}
  </FormDialog>
}

const reasons: Record<string, string> = {
  two_factor_detected: 'Two-factor authentication required.',
  captcha_detected: 'Complete the CAPTCHA.',
  login_form_ambiguous_or_missing: 'No unique login form found.',
  origin_mismatch: 'The page origin changed.'
}

export function VaultMenu({ origin }: { origin: string }) {
  const matches = useLoad('browser-matches', () => origin ? browser.vaultMatch(origin) : Promise.resolve([]))
  const [open, setOpen] = useState(false)
  const [adding, setAdding] = useState(false)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const login = async (id: string) => {
    if (busy) return
    setBusy(true)
    setNotice('')
    setOpen(false)
    try {
      const result = await browser.fillLogin(id, origin)
      if (result.status !== 'submitted') setNotice(reasons[result.reason] ?? 'Automatic login blocked.')
    } catch {
      log('warn', 'vault_login_failed')
      setNotice('Automatic login failed.')
    } finally {
      setBusy(false)
    }
  }
  return <>
    <Button size="xs" variant="ghost" aria-label="Vault" aria-expanded={open} disabled={busy}
      onClick={() => { if (!open) void matches.reload(); setOpen(!open) }}>
      <KeyRound />Vault <span className="rounded-md bg-muted px-1 tabular-nums">{matches.data?.length ?? 0}</span>
    </Button>
    {open && <div className="order-last grid max-h-40 w-full gap-1 overflow-auto border-t border-border pt-1 text-xs">
      {matches.error && <p role="alert">Could not load credentials for this origin.</p>}
      {matches.data?.map(item => <Button key={item.id} size="xs" variant="outline" aria-label={'Sign in with ' + item.name}
        onClick={() => void login(item.id)}><span className="truncate">Sign in with {item.name} · {item.username}</span></Button>)}
      {origin ? <Button size="xs" variant="outline" onClick={() => setAdding(true)}>Save credentials for this site</Button>
        : <p>Vault requires HTTPS or local development on localhost or 127.0.0.1.</p>}
    </div>}
    {adding && <CredentialDialog origin={origin} close={() => setAdding(false)} refresh={matches.reload} />}
    {notice && <div role="alert" className="order-last flex w-full items-center justify-between text-xs text-status-warning-text">
      <span>{notice} Sign in manually.</span><IconButton label="Dismiss login notice" onClick={() => setNotice('')}><X /></IconButton>
    </div>}
  </>
}
