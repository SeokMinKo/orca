import { useEffect, useState, type ReactNode } from 'react'
import { Activity, Bot, Monitor, Moon, Palette, Plus, RefreshCw, Sun, Trash2 } from 'lucide-react'
import mark from '@/assets/app-icons/orca-blue-preview.webp'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { joinArgs, megabytes, splitArgs } from '@/lib/format'
import { call, errorText, report, type Diagnostics, type Theme } from '@/lib/ipc'
import { formatShortcut, isMac, shortcutOf } from '@/lib/keyboard/shortcut-platform'
import { changeWindow, useSidecarWindow } from '@/lib/sidecar'
import { local } from '@/lib/local'
import { useLoad } from '@/lib/use-load'
import { preferredAgent, refreshAgents, updateSettings, useApp } from '@/store/app-store'
import { AgentPicker, ModePicker } from '../chat/AgentPicker'
import { ContentHeader, ErrorNote, Field, FormDialog, IconButton, SideHeading, SideRow } from '../shell/common'
import { Frame } from '../shell/Frame'

type Section = 'appearance' | 'agents' | 'computer' | 'diagnostics'
const SECTIONS: { section: Section; label: string; icon: typeof Bot }[] = [
  { section: 'appearance', label: 'Appearance', icon: Palette },
  { section: 'agents', label: 'Agents', icon: Bot },
  { section: 'computer', label: 'Computer Use', icon: Monitor },
  { section: 'diagnostics', label: 'Diagnostics', icon: Activity }
]
let lastSection: Section = 'appearance'

function Group({ title, hint, action, children }: { title: string; hint?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <div className="mb-3 flex items-end gap-3">
        <div className="flex-1">
          <h2 className="text-settings-heading font-semibold">{title}</h2>
          {hint ? <p className="text-settings-detail text-muted-foreground">{hint}</p> : null}
        </div>
        {action}
      </div>
      <div className="divide-y divide-border rounded-xl border border-border bg-card px-5">{children}</div>
    </section>
  )
}

function Row({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex min-h-11 items-center gap-4 py-2">
      <div className="min-w-0 flex-1">
        <div className="text-sm">{label}</div>
        {hint ? <div className="text-settings-detail break-all text-muted-foreground select-text">{hint}</div> : null}
      </div>
      {children}
    </div>
  )
}

function ComputerSettings() {
  const enabled = useLoad('computer-enabled', () => call<boolean>('computer_preferences'))
  const permissions = useLoad('computer-access', () =>
    call<{ accessibility: string; screenshots: string; sessionLocked: boolean }>('computer_permissions'))
  return <>
    <Group title="Computer Use" hint="A local helper runs only for the requested command. Turning this off blocks control commands and leaves permission checks available.">
      <Row label="Allow Computer Use" hint={`This does not change ${isMac() ? 'macOS' : 'system'} permissions.`}>
        <Switch aria-label="Allow Computer Use" checked={enabled.data === true} disabled={enabled.data == null}
          onCheckedChange={(value) => call('computer_preferences', { enabled: value }).then(enabled.reload)
            .catch((e) => report('Could not change Computer Use', e))} />
      </Row>
      {enabled.error && <ErrorNote retry={enabled.reload}>{enabled.error}</ErrorNote>}
    </Group>
    <Group title={isMac() ? 'macOS permissions' : 'System permissions'} hint="Check access for this app in Privacy & Security."
      action={<Button size="sm" variant="outline" onClick={() => void permissions.reload()}><RefreshCw /> Refresh</Button>}>
      {permissions.error && <ErrorNote retry={permissions.reload}>{permissions.error}</ErrorNote>}
      {(['accessibility', 'screenshots'] as const).map((section) => (
        <Row key={section} label={section === 'accessibility' ? 'Accessibility' : 'Screen Recording'}>
          <Badge variant="compactMuted">{permissions.error ? 'Unknown' : !permissions.data ? 'Checking…' :
            permissions.data[section] === 'granted' ? 'Granted' : 'Not granted'}</Badge>
          <Button size="sm" variant="ghost" onClick={() => call('open_privacy_settings', { section })
            .catch((e) => report('Could not open System Settings', e))}>Open System Settings</Button>
        </Row>
      ))}
    </Group>
  </>
}

const DEFAULT_SHORTCUT = 'CmdOrCtrl+Shift+Space'

function SidecarSettings() {
  const state = useSidecarWindow()
  const [recording, setRecording] = useState(false)
  const current = state?.shortcut ? formatShortcut(state.shortcut) : 'Off'
  const save = (shortcut: string): void => {
    setRecording(false)
    call('sidecar_shortcut_set', { shortcut }).catch((e) => report('Could not change the shortcut', e))
  }
  return (
    <Group title="Sidecar window" hint="A narrow window at the edge of the screen, for your sidecars.">
      <Row label="Window">
        <Button size="sm" variant="outline" onClick={() => void changeWindow({ visible: !state?.visible })}>
          {state?.visible ? 'Close' : 'Open'}
        </Button>
      </Row>
      <Row label="Shortcut in any app" hint={state?.shortcutError ? `Not active: ${state.shortcutError}` : 'Shows and hides the window'}>
        <Button
          size="sm"
          variant="outline"
          aria-label={`Change shortcut (${current})`}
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
          {recording ? 'Press the new keys' : current}
        </Button>
        <Button size="sm" variant="ghost" disabled={!state || state.shortcut === DEFAULT_SHORTCUT} onClick={() => save(DEFAULT_SHORTCUT)}>
          Use default
        </Button>
        <Button size="sm" variant="ghost" disabled={!state?.shortcut} onClick={() => save('')}>
          Turn off
        </Button>
      </Row>
    </Group>
  )
}

function Appearance() {
  const { theme, terminalFontSize } = useApp((state) => state.settings)
  return (
    <>
      <Group title="Theme">
        <Row label="Colors">
          <Tabs value={theme} onValueChange={(next) => updateSettings({ theme: next as Theme })}>
            <TabsList size="sm" aria-label="Theme">
              <TabsTrigger value="light">
                <Sun className="size-3.5" />
                Light
              </TabsTrigger>
              <TabsTrigger value="dark">
                <Moon className="size-3.5" />
                Dark
              </TabsTrigger>
              <TabsTrigger value="system">
                <Monitor className="size-3.5" />
                System
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </Row>
      </Group>
      <Group title="Terminal">
        <Row label="Font size" hint="9 to 24 points">
          <Input
            type="number"
            min={9}
            max={24}
            aria-label="Terminal font size"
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
    </>
  )
}

function NewAgent({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState('')
  const [command, setCommand] = useState('')
  const [args, setArgs] = useState('')
  const [error, setError] = useState<string | null>(null)
  const plain = { spellCheck: false, autoCapitalize: 'off', autoCorrect: 'off' } as const
  const save = async (): Promise<void> => {
    try {
      await call('custom_agent_add', { name, command, args: splitArgs(args) })
      await refreshAgents()
      onClose()
    } catch (e) {
      setError(errorText(e))
    }
  }
  return (
    <FormDialog
      title="Add your own agent"
      description="Any command that reads a prompt and prints an answer."
      submit="Add"
      disabled={!name.trim() || !command.trim()}
      error={error}
      onClose={onClose}
      onSubmit={() => void save()}
    >
      <Field label="Name">
        <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Command">
        <Input value={command} onChange={(e) => setCommand(e.target.value)} className="font-mono text-xs" {...plain} />
      </Field>
      <Field label="Arguments" hint="{prompt} is replaced by the message. Without it, the message goes to standard input.">
        <Input value={args} onChange={(e) => setArgs(e.target.value)} placeholder="--print {prompt}" className="font-mono text-xs" {...plain} />
      </Field>
    </FormDialog>
  )
}

function Agents() {
  const agents = useApp((state) => state.agents)
  const { agentId, mode } = useApp((state) => state.settings)
  const [adding, setAdding] = useState(false)
  const verify = useLoad('workspace-verify-bash', () => local.workspaceVerifyBash())
  const [savingVerify, setSavingVerify] = useState(false)
  return (
    <>
      <Group title="New chats">
        <Row label="Agent">
          <AgentPicker value={preferredAgent(agents, agentId)?.id ?? ''} onChange={(id) => updateSettings({ agentId: id })} />
        </Row>
        <Row label="Access" hint="Each chat can change this">
          <ModePicker value={mode} onChange={(next) => updateSettings({ mode: next })} />
        </Row>
      </Group>
      <Group title="Workspace Edit permissions">
        <Row label="Allow workspace verification commands in Workspace Edit"
          hint="Claude can run common tests, builds, lint checks, and read-only Git commands without another prompt.">
          <Switch aria-label="Allow workspace verification commands in Workspace Edit"
            checked={verify.data ?? true} disabled={verify.data == null || savingVerify}
            onCheckedChange={(enabled) => {
              setSavingVerify(true)
              void local.workspaceVerifyBash(enabled)
                .catch((error) => report('Could not change verification permissions', error))
                .finally(async () => { await verify.reload(); setSavingVerify(false) })
            }} />
        </Row>
        {verify.error && <ErrorNote retry={verify.reload}>{verify.error}</ErrorNote>}
      </Group>
      <Group
        title="Agent CLIs"
        hint="OrcaLite starts these with your own login and never reads their credentials."
        action={
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" onClick={() => void refreshAgents()}>
              <RefreshCw />
              Look again
            </Button>
            <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
              <Plus />
              Add your own
            </Button>
          </div>
        }
      >
        {agents?.map((agent) => (
          <Row key={agent.id} label={agent.name} hint={agent.path ?? `${agent.command} was not found on your PATH`}>
            {agent.custom ? (
              <span className="max-w-48 truncate font-mono text-xs text-muted-foreground">{joinArgs(agent.args)}</span>
            ) : null}
            <Badge variant="compactMuted">{agent.path ? (agent.version ?? 'Installed') : 'Not installed'}</Badge>
            {agent.custom ? (
              <IconButton
                label={`Remove ${agent.name}`}
                onClick={() =>
                  call('custom_agent_delete', { id: agent.id })
                    .catch((e) => report('Could not remove the agent', e))
                    .finally(() => void refreshAgents())
                }
              >
                <Trash2 />
              </IconButton>
            ) : null}
          </Row>
        ))}
      </Group>
      {adding ? <NewAgent onClose={() => setAdding(false)} /> : null}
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
      <Group title="This app">
        <Row label={`OrcaLite ${version}`} hint={dataDir}>
          <img src={mark} alt="" className="size-8 rounded-lg" />
        </Row>
        <Row label="Cold start">
          <span className="text-sm tabular-nums">
            {report.data && report.data.coldStartMs >= 0 ? `${report.data.coldStartMs} ms` : 'Not measured'}
          </span>
        </Row>
      </Group>
      <Group title="Memory" hint={`OrcaLite and the web view processes ${isMac() ? 'macOS' : 'the system'} runs for it`}>
        <table className="w-full text-sm">
          <thead className="text-xs text-muted-foreground">
            <tr>
              <th className="py-2 text-left font-medium">Process</th>
              <th className="text-right font-medium">PID</th>
              <th className="text-right font-medium">Resident</th>
              <th className="text-right font-medium">Footprint</th>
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
              <td className="py-2">Total</td>
              <td />
              <td className="text-right">{total('rssBytes')}</td>
              <td className="text-right">{total('footprintBytes')}</td>
            </tr>
          </tbody>
        </table>
      </Group>
      <Group title="Runtime log" hint={report.data?.logPath}>
        <ol className="scrollbar-sleek max-h-80 overflow-y-auto py-2 font-mono text-2xs leading-relaxed select-text">
          {report.data?.log.toReversed().map((line, index) => (
            <li key={index} className="flex gap-2">
              <span className="shrink-0 text-muted-foreground">{new Date(line.ts).toLocaleTimeString('en-GB')}</span>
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
  const [section, setSection] = useState(lastSection)
  lastSection = section
  return (
    <Frame
      sidebar={
        <>
          <SideHeading>Settings</SideHeading>
          {SECTIONS.map(({ section: id, label, icon: Icon }) => (
            <SideRow
              key={id}
              active={section === id}
              icon={<Icon className="size-3.5 text-muted-foreground" />}
              onClick={() => setSection(id)}
            >
              {label}
            </SideRow>
          ))}
        </>
      }
    >
      <ContentHeader className="px-3">
        <span className="flex-1 text-xs font-medium" data-tauri-drag-region>
          {SECTIONS.find((s) => s.section === section)?.label}
        </span>
      </ContentHeader>
      <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto grid max-w-[720px] gap-8 px-8 py-8">
          {section === 'appearance' ? <Appearance /> : null}
          {section === 'agents' ? <Agents /> : null}
          {section === 'computer' && <ComputerSettings />}
          {section === 'diagnostics' ? <DiagnosticsSection /> : null}
        </div>
      </div>
    </Frame>
  )
}
