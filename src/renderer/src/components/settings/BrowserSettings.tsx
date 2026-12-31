import { useState } from 'react'
import { Pencil, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { browser, type VaultEntryMeta } from '@/lib/browser'
import { report } from '@/lib/ipc'
import { useLoad } from '@/lib/use-load'
import { t } from '@/lib/i18n'
import { IconButton } from '../shell/IconButton'
import { agentKey, PageAgentSelect, usePageAgents, usePreferences } from '../sidecar/SidecarBrowserAgents'
import { CredentialDialog } from '../sidecar/SidecarBrowserVault'
import { BrowserActionSettings } from './BrowserActionSettings'
import { Group, Row } from './rows'

export default function BrowserSettings() {
  const prefs = usePreferences()
  const agents = usePageAgents()
  const vault = useLoad('browser-vault', () => browser.vaultList())
  const [dialog, setDialog] = useState<{ initial?: VaultEntryMeta; remove?: boolean }>()
  return <>
    <Group title={t('Page chat')}>
      <Row label={t('Default agent')} hint={prefs.error || agents.error || t('Used for new browser chats.')}>
        <PageAgentSelect agents={agents} value={agentKey(prefs.data?.default_chat_agent)}
          select={agent => void prefs.save({ default_chat_agent: agent }).catch(e => report(t('Save default agent'), e))} />
      </Row>
    </Group>
    <Group title="Vault" hint={t('Passwords stay in the system credential store. Sign-in requires an exact origin match.')}
      action={<Button size="sm" onClick={() => setDialog({})}>{t('Add credential')}</Button>}>
      {vault.error && <Row label={t('Could not load the vault.')} />}
      {vault.data?.length === 0 && <Row label={t('No saved credentials')} />}
      {vault.data?.map(initial => <Row key={initial.id} label={initial.name} hint={initial.username + ' · ' + initial.origin}>
        <IconButton label={t('Edit ') + initial.name} onClick={() => setDialog({ initial })}><Pencil /></IconButton>
        <IconButton label={t('Remove ') + initial.name} onClick={() => setDialog({ initial, remove: true })}><Trash2 /></IconButton>
      </Row>)}
    </Group>
    <BrowserActionSettings vaultEntries={Array.isArray(vault.data) ? vault.data : []} />
    {dialog && <CredentialDialog {...dialog} close={() => setDialog(undefined)} refresh={vault.reload} />}
  </>
}
