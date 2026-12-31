import { lazy, Suspense, useEffect, useState } from 'react'
import { Monitor, Moon, Plus, RefreshCw, Sun, Trash2 } from 'lucide-react'
import mark from '@/assets/app-icons/orca-blue-preview.webp'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { joinArgs, megabytes, splitArgs } from '@/lib/format'
import { call, errorText, report, type Diagnostics, type Theme } from '@/lib/ipc'
import { formatShortcut, isMac, shortcutOf } from '@/lib/keyboard/shortcut-platform'
import { changeWindow, useSidecarWindow } from '@/lib/sidecar'
import { local } from '@/lib/local'
import { useLoad } from '@/lib/use-load'
import { preferredAgent, refreshAgents, updateSettings, useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { AgentPicker, ModePicker } from '../chat/AgentPicker'
import { ModelEffort, saveAgentDefaults, useAgentSettings } from '../chat/ModelEffort'
import { ContentHeader, ErrorNote, Field, FormDialog, IconButton, SideHeading, SideRow } from '../shell/common'
import { Frame } from '../shell/Frame'
import { Group, Row } from './rows'
import { SETTINGS_SECTIONS } from './sections'
import { StatusLineSettings } from './StatusLineSettings'
import { SidecarPluginSettings } from './SidecarPluginSettings'

const BrowserSettings = lazy(() => import('./BrowserSettings'))
const AccountSettings = lazy(() => import('./AccountSettings').then(({ AccountSettings }) => ({ default: AccountSettings })))
const EventSettings = lazy(() => import('./EventSettings').then(({ EventSettings }) => ({ default: EventSettings })))


function ComputerSettings() {
  const enabled = useLoad('computer-enabled', () => call<boolean>('computer_preferences'))
  const permissions = useLoad('computer-access', () =>
    call<{ accessibility: string; screenshots: string; sessionLocked: boolean }>('computer_permissions'))
  return <>
    <Group title={t('Computer Use')} hint={t('A local helper runs only for the requested command. Turning this off blocks control commands and leaves permission checks available.')}>
      <Row label={t('Allow Computer Use')} hint={t`This does not change ${isMac() ? 'macOS' : 'system'} permissions.`}>
        <Switch aria-label={t('Allow Computer Use')} checked={enabled.data === true} disabled={enabled.data == null}
          onCheckedChange={(value) => call('computer_preferences', { enabled: value }).then(enabled.reload)
            .catch((e) => report(t('Could not change Computer Use'), e))} />
      </Row>
      {enabled.error && <ErrorNote retry={enabled.reload}>{enabled.error}</ErrorNote>}
    </Group>
    <Group title={isMac() ? t('macOS permissions') : t('System permissions')} hint={t('Check access for this app in Privacy & Security.')}
      action={<Button size="sm" variant="outline" onClick={() => void permissions.reload()}><RefreshCw /> {t('Refresh')}</Button>}>
      {permissions.error && <ErrorNote retry={permissions.reload}>{permissions.error}</ErrorNote>}
      {(['accessibility', 'screenshots'] as const).map((section) => (
        <Row key={section} label={section === 'accessibility' ? t('Accessibility') : t('Screen Recording')}>
          <Badge variant="compactMuted">{permissions.error ? t('Unknown') : !permissions.data ? t('Checking…') :
            permissions.data[section] === 'granted' ? t('Granted') : t('Not granted')}</Badge>
          <Button size="sm" variant="ghost" onClick={() => call('open_privacy_settings', { section })
            .catch((e) => report(t('Could not open System Settings'), e))}>{t('Open System Settings')}</Button>
        </Row>
      ))}
    </Group>
  </>
}

const DEFAULT_SHORTCUT = 'CmdOrCtrl+Shift+Space'

function SidecarSettings() {
  const state = useSidecarWindow()
  const [recording, setRecording] = useState(false)
  const current = state?.shortcut ? formatShortcut(state.shortcut) : t('Off')
  const save = (shortcut: string): void => {
    setRecording(false)
    call('sidecar_shortcut_set', { shortcut }).catch((e) => report(t('Could not change the shortcut'), e))
  }
  return (
    <Group title={t('Sidecar window')} hint={t('A narrow window at the edge of the screen, for your sidecars.')}>
      <Row label={t('Window')}>
        <Button size="sm" variant="outline" onClick={() => void changeWindow({ visible: !state?.visible })}>
          {state?.visible ? t('Close') : t('Open')}
        </Button>
      </Row>
      <Row label={t('Shortcut in any app')} hint={state?.shortcutError ? t`Not active: ${state.shortcutError}` : t('Shows and hides the window')}>
        <Button
          size="sm"
          variant="outline"
          aria-label={t`Change shortcut (${current})`}
          aria-pressed={recording}
          onClick={() => setRecording(!recording)}
          onBlur={() => setRecording(false)}
          onKeyDown={(event) => {
            if (!recording || event.key === 'Tab') {
              return
            }
            event.preventDefault()
            const shortcut = shortcutOf(event)
            if (shortcut) {
              save(shortcut)
            } else if (event.key === 'Escape') {
              setRecording(false)
            }
          }}
        >
          {recording ? t('Press the new keys') : current}
        </Button>
        <Button size="sm" variant="ghost" disabled={!state || state.shortcut === DEFAULT_SHORTCUT} onClick={() => save(DEFAULT_SHORTCUT)}>
          {t('Use default')}
        </Button>
        <Button size="sm" variant="ghost" disabled={!state?.shortcut} onClick={() => save('')}>
          {t('Turn off')}
        </Button>
      </Row>
    </Group>
  )
}

type Release = {
  currentVersion: string
  latestVersion: string
  updateAvailable: boolean
  signing: { status: string }
  downloadUrl?: string
  releaseUrl?: string
}

function StartupSettings() {
  const login = useLoad('autostart', () => call<{ enabled: boolean; state?: 'none' | 'current' | 'moved'; program?: string | null }>('daemon_autostart_status'))
  const [saving, setSaving] = useState(false)
  const [checking, setChecking] = useState(false)
  const [release, setRelease] = useState<Release>()
  const url = release?.downloadUrl ?? release?.releaseUrl
  const label = 'OS 로그인 시 경량 데몬 상주'
  const moved = login.data?.state === 'moved'
  const setLogin = async (enabled: boolean): Promise<void> => {
    setSaving(true)
    try {
      await call('daemon_autostart_set', { enabled })
      await login.reload()
    } catch (error) { report(t('Could not change login settings'), error) } finally { setSaving(false) }
  }
  return <Group title={t('Startup and updates')}>
    <Row label={label} hint={login.error ?? (moved
      ? <span role="status" className="text-status-warning-text">이전 위치 · {login.data?.program} {t('starts after signing in, not the daemon of this app. Replace the entry, or turn it off.')}</span>
      : t('Keep the local daemon available after signing in.'))}>
      {moved ? <Button size="sm" variant="outline" disabled={saving} onClick={() => void setLogin(true)}>{t('Use this app')}</Button> : null}
      <Switch aria-label={label} disabled={saving || !login.data} checked={login.data?.enabled ?? false}
        onCheckedChange={(enabled) => void setLogin(enabled)} />
    </Row>
    <Row label="OrcaLite" hint={release ? <>
      {t`Current ${release.currentVersion} · Latest ${release.latestVersion} · ${release.updateAvailable ? t('Update available') : t('Up to date')}`}
      <br />{t`Build · ${release.signing.status}`}
    </> : t('Checks GitHub Releases only when you request it.')}>
      {url?.startsWith('https://github.com/') && <Button size="sm" variant="outline"
        onClick={() => call('open_external', { url }).catch((e) => report(t('Could not open release'), e))}>
        {release?.downloadUrl ? t('Download') : t('Release notes')}
      </Button>}
      <Button size="sm" disabled={checking} onClick={async () => {
        setChecking(true)
        setRelease(undefined)
        try {
          setRelease(await call<Release>('update_check'))
        } catch (error) { report(t('Update check failed'), error) } finally { setChecking(false) }
      }}>{checking ? t('Checking…') : '업데이트 확인'}</Button>
    </Row>
  </Group>
}

function Appearance() {
  const { theme, terminalFontSize } = useApp((state) => state.settings)
  return (
    <>
      <Group title={t('Theme')}>
        <Row label={t('Colors')}>
          <Tabs value={theme} onValueChange={(next) => updateSettings({ theme: next as Theme })}>
            <TabsList size="sm" aria-label={t('Theme')}>
              <TabsTrigger value="light">
                <Sun className="size-3.5" />
                {t('Light')}
              </TabsTrigger>
              <TabsTrigger value="dark">
                <Moon className="size-3.5" />
                {t('Dark')}
              </TabsTrigger>
              <TabsTrigger value="system">
                <Monitor className="size-3.5" />
                {t('System')}
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </Row>
      </Group>
      <Group title={t('Terminal')}>
        <Row label={t('Font size')} hint={t('9 to 24 points')}>
          <Input
            type="number"
            min={9}
            max={24}
            aria-label={t('Terminal font size')}
            defaultValue={terminalFontSize}
            className="h-7 w-20"
            onChange={(event) => {
              const size = event.target.valueAsNumber
              if (size >= 9 && size <= 24) {
                updateSettings({ terminalFontSize: size })
              }
            }}
          />
        </Row>
      </Group>
      <SidecarSettings />
      <SidecarPluginSettings />
    </>
  )
}

function NewAgent({ onClose, onSaved }: { onClose: () => void; onSaved: () => Promise<void> }) {
  const [name, setName] = useState('')
  const [command, setCommand] = useState('')
  const [args, setArgs] = useState('')
  const [error, setError] = useState<string | null>(null)
  const plain = { spellCheck: false, autoCapitalize: 'off', autoCorrect: 'off' } as const
  const save = async (): Promise<void> => {
    try {
      await call('custom_agent_add', { name, command, args: splitArgs(args) })
      await refreshAgents()
      await onSaved()
      onClose()
    } catch (e) {
      setError(errorText(e))
    }
  }
  return (
    <FormDialog
      title={t('Add your own agent')}
      description={t('Any command that reads a prompt and prints an answer.')}
      submit={t('Add')}
      disabled={!name.trim() || !command.trim()}
      error={error}
      onClose={onClose}
      onSubmit={() => void save()}
    >
      <Field label={t('Name')}>
        <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label={t('Command')}>
        <Input value={command} onChange={(e) => setCommand(e.target.value)} className="font-mono text-xs" {...plain} />
      </Field>
      <Field label={t('Arguments')} hint={t('{prompt} is replaced by the message. Without it, the message goes to standard input.')}>
        <Input value={args} onChange={(e) => setArgs(e.target.value)} placeholder="--print {prompt}" className="font-mono text-xs" {...plain} />
      </Field>
    </FormDialog>
  )
}

function ExtraCommands({ disabled }: { disabled: boolean }) {
  const saved = useLoad('workspace-extra-bash', () => local.workspaceExtraBash())
  const [draft, setDraft] = useState<string>()
  const [error, setError] = useState('')
  const text = draft ?? saved.data?.join('\n') ?? ''
  const save = () => {
    const commands = [...new Set(text.split('\n').map((line) => line.trim()).filter(Boolean))]
    void local.workspaceExtraBash(commands).then(async () => {
      setError('')
      await saved.reload()
      setDraft(undefined)
    }).catch((reason) => setError(errorText(reason)))
  }
  return (
    <div className="grid gap-1.5 px-3 py-2">
      <Field label={t('More commands to allow')} hint={t('One per line, such as “dotnet format”. Each may also run with arguments.')}>
        <Textarea rows={3} className="font-mono text-xs" spellCheck={false} disabled={disabled || !saved.data} value={text}
          onChange={(event) => setDraft(event.target.value)} />
      </Field>
      {(error || saved.error) && <ErrorNote>{error || saved.error}</ErrorNote>}
      {draft !== undefined && <Button size="sm" className="justify-self-end" onClick={save}>{t('Save commands')}</Button>}
    </div>
  )
}

function Agents() {
  const agents = useApp((state) => state.agents)
  const { agentId, mode } = useApp((state) => state.settings)
  const [adding, setAdding] = useState(false)
  const defaults = useAgentSettings()
  const verify = useLoad('workspace-verify-bash', () => local.workspaceVerifyBash())
  const [savingVerify, setSavingVerify] = useState(false)
  return (
    <>
      <Group title={t('New chats')}>
        <Row label={t('Agent')}>
          <AgentPicker value={preferredAgent(agents, agentId)?.id ?? ''} onChange={(id) => updateSettings({ agentId: id })} />
        </Row>
        <Row label={t('Access')} hint={t('Each chat can change this. Full access is chosen in the chat itself.')}>
          <ModePicker offerFull={false} value={mode} onChange={(next) => updateSettings({ mode: next })} />
        </Row>
      </Group>
      <Group title={t('Model and effort')} hint={t('What each agent starts with. A bot or a chat can choose something else.')}>
        {defaults.all.map((agent) => (
          <Row key={agent.agentId} label={agent.name}>
            <ModelEffort name={agent.name} agentId={agent.agentId} bot={null} settings={agent} value={agent}
              save={(next) => saveAgentDefaults(agent.agentId, next)} />
          </Row>
        ))}
        {defaults.error && <ErrorNote retry={defaults.reload}>{defaults.error}</ErrorNote>}
      </Group>
      <Group title={t('Workspace Edit permissions')}>
        <Row label={t('Allow workspace verification commands in Workspace Edit')}
          hint={t('Claude and OpenCode can run common tests, builds, lint checks, and read-only Git commands without another prompt.')}>
          <Switch aria-label={t('Allow workspace verification commands in Workspace Edit')}
            checked={verify.data ?? true} disabled={verify.data == null || savingVerify}
            onCheckedChange={(enabled) => {
              setSavingVerify(true)
              void local.workspaceVerifyBash(enabled)
                .catch((error) => report(t('Could not change verification permissions'), error))
                .finally(async () => { await verify.reload(); setSavingVerify(false) })
            }} />
        </Row>
        {verify.error && <ErrorNote retry={verify.reload}>{verify.error}</ErrorNote>}
        <ExtraCommands disabled={verify.data === false} />
      </Group>
      <Group
        title={t('Agent CLIs')}
        hint={t('OrcaLite starts these with your own login and never reads their credentials.')}
        action={
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" onClick={() => void refreshAgents()}>
              <RefreshCw />
              {t('Look again')}
            </Button>
            <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
              <Plus />
              {t('Add your own')}
            </Button>
          </div>
        }
      >
        {agents?.map((agent) => (
          <Row key={agent.id} label={agent.name} hint={agent.error
            ? <>{agent.path}<span role="alert" className="block text-status-warning-text">{t`Cannot start: ${agent.error}`}</span></>
            : agent.path ?? t`${agent.command} was not found on your PATH`}>
            {agent.custom ? (
              <span className="max-w-48 truncate font-mono text-xs text-muted-foreground">{joinArgs(agent.args)}</span>
            ) : null}
            <Badge variant="compactMuted" className="tabular-nums">{agent.path ? (agent.version ?? t('Installed')) : t('Not installed')}</Badge>
            {agent.custom ? (
              <IconButton
                label={t`Remove ${agent.name}`}
                onClick={() =>
                  call('custom_agent_delete', { id: agent.id })
                    .catch((e) => report(t('Could not remove the agent'), e))
                    .finally(() => {
                      void refreshAgents()
                      void defaults.reload()
                    })
                }
              >
                <Trash2 />
              </IconButton>
            ) : null}
          </Row>
        ))}
      </Group>
      {adding ? <NewAgent onClose={() => setAdding(false)} onSaved={defaults.reload} /> : null}
    </>
  )
}

function DiagnosticsSection() {
  const { dataDir, version } = useApp()
  const report = useLoad('diagnostics', () => call<Diagnostics>('diagnostics_read'))
  const { reload } = report
  useEffect(() => {
    const timer = setInterval(() => void reload(), 5000)
    return () => clearInterval(timer)
  }, [reload])
  const processes = report.data?.processes ?? []
  const total = (key: 'rssBytes' | 'footprintBytes'): string =>
    megabytes(processes.reduce((sum, process) => sum + process[key], 0))
  return (
    <>
      {report.error ? <ErrorNote retry={reload}>{report.error}</ErrorNote> : null}
      <Group title={t('This app')}>
        <Row label={`OrcaLite ${version}`} hint={dataDir}>
          <img src={mark} alt="" className="size-8 rounded-lg" />
        </Row>
        <Row label={t('Cold start')}>
          <span className="text-sm tabular-nums">
            {report.data && report.data.coldStartMs >= 0 ? `${report.data.coldStartMs} ms` : t('Not measured')}
          </span>
        </Row>
      </Group>
      <Group title={t('Memory')} hint={t`OrcaLite and the web view processes ${isMac() ? 'macOS' : t('the system')} runs for it`}>
        <table className="w-full text-sm">
          <thead className="text-xs text-muted-foreground">
            <tr>
              <th className="py-2 text-left font-medium">{t('Process')}</th>
              <th className="text-right font-medium">PID</th>
              <th className="text-right font-medium">{t('Resident')}</th>
              <th className="text-right font-medium">{t('Footprint')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border tabular-nums">
            {processes.map((process) => (
              <tr key={process.pid}>
                <td className="py-2">{process.name}</td>
                <td className="text-right text-muted-foreground">{process.pid}</td>
                <td className="text-right">{megabytes(process.rssBytes)}</td>
                <td className="text-right">{megabytes(process.footprintBytes)}</td>
              </tr>
            ))}
            <tr className="font-medium">
              <td className="py-2">{t('Total')}</td>
              <td />
              <td className="text-right">{total('rssBytes')}</td>
              <td className="text-right">{total('footprintBytes')}</td>
            </tr>
          </tbody>
        </table>
      </Group>
      <Group title={t('Runtime log')} hint={report.data?.logPath}>
        <ol className="scrollbar-sleek max-h-80 overflow-y-auto py-2 font-mono text-2xs leading-relaxed select-text">
          {report.data?.log.toReversed().map((line, index) => (
            <li key={index} className="flex gap-2">
              <span className="shrink-0 text-muted-foreground tabular-nums">{new Date(line.ts).toLocaleTimeString('en-GB')}</span>
              <span className={line.level === 'error' ? 'text-destructive' : line.level === 'warn' ? 'text-status-warning-text' : ''}>
                {line.event}
              </span>
              <span className="min-w-0 break-all text-muted-foreground">{JSON.stringify(line.data)}</span>
            </li>
          ))}
        </ol>
      </Group>
    </>
  )
}

export function SettingsPage() {
  const section = useApp((state) => state.settingsSection)
  return (
    <Frame
      sidebar={
        <>
          <SideHeading>{t('Settings')}</SideHeading>
          {SETTINGS_SECTIONS.map(({ section: id, label, icon: Icon }) => (
            <SideRow
              key={id}
              active={section === id}
              icon={<Icon className="size-3.5 text-muted-foreground" />}
              onClick={() => useApp.setState({ settingsSection: id })}
            >
              {label}
            </SideRow>
          ))}
        </>
      }
    >
      <ContentHeader className="px-3">
        <span className="flex-1 text-xs font-medium" data-tauri-drag-region>
          {SETTINGS_SECTIONS.find((s) => s.section === section)?.label}
        </span>
      </ContentHeader>
      <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto grid max-w-[720px] gap-8 px-8 py-8">
          {section === 'appearance' ? <><Appearance /><StartupSettings /></> : null}
          {section === 'status' ? <StatusLineSettings /> : null}
          {section === 'agents' ? <Agents /> : null}
          <Suspense fallback={<p role="status" className="text-sm text-muted-foreground">{t('Loading settings…')}</p>}>
            {section === 'browser' ? <BrowserSettings /> : null}
            {section === 'accounts' ? <AccountSettings /> : null}
            {section === 'events' ? <EventSettings /> : null}
          </Suspense>
          {section === 'computer' && <ComputerSettings />}
          {section === 'diagnostics' ? <DiagnosticsSection /> : null}
        </div>
      </div>
    </Frame>
  )
}
