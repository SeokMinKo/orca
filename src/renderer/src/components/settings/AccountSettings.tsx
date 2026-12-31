import { useState } from 'react'
import { Plus, RefreshCw, Trash2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { thisComputer } from '@/lib/keyboard/shortcut-platform'
import { call, errorText, report, type Bot } from '@/lib/ipc'
import { local, type Account, type Cooldown } from '@/lib/local'
import { reasonText, waitText } from '@/lib/reasons'
import { useLoad } from '@/lib/use-load'
import { useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { ErrorNote, Field, FormDialog, IconButton } from '../shell/common'
import { Group, Row } from './rows'

const AGENTS = [['claude', 'Claude Code'], ['codex', 'Codex']] as const
const select = 'h-8 rounded-md border bg-background px-2 text-xs'

function AddAccount({ onClose, onAdded }: { onClose: () => void; onAdded: () => Promise<void> }) {
  const [agent, setAgent] = useState<string>('claude')
  const [name, setName] = useState('')
  const [home, setHome] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const add = async (): Promise<void> => {
    setBusy(true)
    try {
      await local.changeAccount('add', { agent, name: name.trim(), home: home.trim() })
      await onAdded()
      onClose()
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
    }
  }
  return (
    <FormDialog title={t('Add an account')} submit={t('Add')} busy={busy} disabled={!name.trim() || !home.trim()} error={error}
      description={t('An account is a settings folder of the CLI that you signed in to yourself. OrcaLite stores its path, never a login.')}
      onClose={onClose} onSubmit={() => void add()}>
      <Field label={t('Agent CLI')}>
        <select className={select} value={agent} onChange={(e) => setAgent(e.target.value)}>
          {AGENTS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </Field>
      <Field label={t('Name')} hint={t('Letters, digits, dots, - and _')}>
        <Input value={name} maxLength={64} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label={t('Folder')} hint={t('Its full path, for example the CLAUDE_CONFIG_DIR or CODEX_HOME you signed in with')}>
        <Input value={home} onChange={(e) => setHome(e.target.value)} className="font-mono text-xs" spellCheck={false} autoCapitalize="off" autoCorrect="off" />
      </Field>
    </FormDialog>
  )
}

function Accounts() {
  const [bot, setBot] = useState('')
  const [busy, setBusy] = useState(false)
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<Account | null>(null)
  const agents = useApp((state) => state.agents)
  const bots = useLoad('account-bots', () => call<Bot[]>('bots_list'))
  const list = useLoad(`accounts:${bot}`, () => local.accounts(bot || null))
  const change = async (what: string, work: () => Promise<unknown>): Promise<void> => {
    setBusy(true)
    try {
      await work()
    } catch (error) {
      report(what, error)
    } finally {
      await list.reload()
      setBusy(false)
    }
  }
  return (
    <Group title={t('Accounts')} hint={t('Which login Claude Code and Codex use. A choice for one bot goes before the one for all.')}
      action={<Button size="sm" variant="outline" onClick={() => setAdding(true)}><Plus /> {t('Add account')}</Button>}>
      <Row label={t('Choose for')}>
        <select aria-label={t('Choose for')} className={select} value={bot} onChange={(e) => setBot(e.target.value)}>
          <option value="">{t('All chats and bots')}</option>
          {bots.data?.map((b) => <option key={b.slug} value={b.slug}>{b.name}</option>)}
        </select>
      </Row>
      {bots.error ? <ErrorNote retry={bots.reload}>{bots.error}</ErrorNote> : null}
      {list.error ? <ErrorNote retry={list.reload}>{list.error}</ErrorNote> : null}
      {AGENTS.map(([id, label]) => {
        const accounts = list.data?.filter((account) => account.agentId === id) ?? []
        const problem = agents?.find((agent) => agent.id === id)?.error
        return (
          <Row key={id} label={label} hint={problem ? <span role="alert" className="text-status-warning-text">{t`Cannot start: ${problem}`}</span> : undefined}>
            <select aria-label={t`Account of ${label}`} className={select} disabled={busy || !list.data} value={accounts.find((a) => a.selected)?.name ?? ''}
              onChange={(e) => {
                const name = e.target.value
                void change(t('Could not change the account'), () => local.changeAccount(name ? 'select' : 'unselect', { agent: id, name, bot: bot || undefined }))
              }}>
              <option value="">{bot ? t('As for all') : t('The normal login of the CLI')}</option>
              {accounts.map(({ name }) => <option key={name} value={name}>{name}</option>)}
            </select>
          </Row>
        )
      })}
      {list.data?.map((account) => (
        <Row key={`${account.agentId}:${account.name}`} label={account.name} hint={account.home}>
          <Badge variant="compactMuted">{AGENTS.find(([id]) => id === account.agentId)?.[1] ?? account.agentId}</Badge>
          <IconButton label={t`Remove account ${account.name}`} disabled={busy} onClick={() => setRemoving(account)}><Trash2 /></IconButton>
        </Row>
      ))}
      {list.data?.length === 0 ? <Row label={<span className="text-muted-foreground">{t('No accounts. Both CLIs use their normal login.')}</span>} /> : null}
      {adding ? <AddAccount onClose={() => setAdding(false)} onAdded={list.reload} /> : null}
      {removing ? (
        <FormDialog title={t`Remove ${removing.name}?`} submit={t('Remove')} destructive onClose={() => setRemoving(null)}
          description={t`OrcaLite forgets the account, and whoever used it goes back to the choice for all or the normal login. Its folder ${removing.home} and the login in it stay on ${thisComputer()}.`}
          onSubmit={() => {
            const { agentId: agent, name } = removing
            setRemoving(null)
            void change(t('Could not remove the account'), () => local.changeAccount('remove', { agent, name }))
          }} />
      ) : null}
    </Group>
  )
}

function Cooldowns() {
  const [busy, setBusy] = useState(false)
  const list = useLoad('cooldowns', local.cooldowns)
  const reset = async (one?: Cooldown): Promise<void> => {
    setBusy(true)
    try {
      await local.resetCooldown(one)
    } catch (error) {
      report(t('Could not end the cooldown'), error)
    } finally {
      await list.reload()
      setBusy(false)
    }
  }
  return (
    <Group title={t('Cooldowns')} hint={t('Bots with fallback models pass these over until the wait is up. Ending one only lets it be tried again; the limit of the provider stays.')}
      action={<div className="flex gap-1">
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void list.reload()}><RefreshCw /> {t('Refresh')}</Button>
        <Button size="sm" variant="outline" disabled={busy || !list.data?.length} onClick={() => void reset()}>{t('End all')}</Button>
      </div>}>
      {list.error ? <ErrorNote retry={list.reload}>{list.error}</ErrorNote> : null}
      {list.data?.map((one) => {
        const name = [one.agentId, one.model || t('default model'), one.account].filter(Boolean).join(' · ')
        return (
          <Row key={name} label={name} hint={t`${reasonText(one.reason)}, ${waitText(one.remainingMs)} left`}>
            <Button size="sm" variant="ghost" aria-label={t`End the cooldown of ${name}`} disabled={busy} onClick={() => void reset(one)}>{t('End')}</Button>
          </Row>
        )
      })}
      {list.data?.length === 0 ? <Row label={<span className="text-muted-foreground">{t('Nothing is cooling down.')}</span>} /> : null}
    </Group>
  )
}

export function AccountSettings() {
  return <><Accounts /><Cooldowns /></>
}
