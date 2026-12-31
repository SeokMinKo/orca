import { useEffect, useState } from 'react'
import { BookOpen, Pencil, Plug, Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { browser } from '@/lib/browser'
import { thisComputer } from '@/lib/keyboard/shortcut-platform'
import { joinArgs, splitArgs } from '@/lib/format'
import { call, errorText, report, type Bot, type McpServer, type McpStatus, type Skill, type UnifiedSkill } from '@/lib/ipc'
import { local, skillContext, type Context } from '@/lib/local'
import { useLoad } from '@/lib/use-load'
import { findWorktree, useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { RenameSkill } from '../chat/SkillPicker'
import { ContentHeader, Empty, ErrorNote, Field, FormDialog, IconButton, SideHeading, SideRow } from '../shell/common'
import { Frame } from '../shell/Frame'

/** Its folder names a skill; the name in its text can differ. */
const folderOf = (skill: Pick<Skill, 'path'>): string => skill.path.split(/[\\/]/).at(-2) ?? ''

export const deleteSkill = (skill: Pick<Skill, 'path'>, bot?: string): Promise<unknown> =>
  bot ? local.botSkill('delete', bot, { name: folderOf(skill) }) : call('skill_delete', { name: folderOf(skill) })

/** With `bot`, a skill only that bot has. */
export function NewSkill({ bot, onClose, onSaved }: { bot?: string; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [error, setError] = useState<string | null>(null)
  return (
    <FormDialog
      title={t('New skill')}
      description={bot ? t('Instructions only this bot can read when a task matches.') : t('Instructions an agent can read when a task matches.')}
      submit={t('Create')}
      disabled={!name.trim() || !description.trim()}
      error={error}
      onClose={onClose}
      onSubmit={() => {
        const created: Promise<unknown> = bot ? local.botSkill('create', bot, { name: name.trim(), description }) : call('skill_create', { name, description })
        created.then(
          () => {
            onSaved()
            onClose()
          },
          (e) => setError(errorText(e))
        )
      }}
    >
      <Field label={t('Name')} hint={t('Lowercase letters, digits and dashes')}>
        <Input
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="release-notes"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
        />
      </Field>
      <Field label={t('When to use it')}>
        <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder={t('Use when writing release notes')} />
      </Field>
    </FormDialog>
  )
}

export function SkillEditor({ skill, context, onClose, onSaved }: { skill: Skill; context: Context; onClose: () => void; onSaved: () => void }) {
  const [content, setContent] = useState(skill.content)
  const [error, setError] = useState<string | null>(null)
  const [asset, setAsset] = useState('')
  const preview = useLoad('asset:' + skill.path + asset, () =>
    asset ? local.asset(context, skill.path, asset) : Promise.resolve(''))
  const readOnly = !(skill.source === 'local' || (skill.source === 'bot' && context.bot)) || !!asset
  return (
    <FormDialog
      wide
      title={skill.name}
      description={<span className="font-mono text-xs break-all">{skill.path}</span>}
      submit={asset ? t('Back to skill') : readOnly ? t('Close') : t('Save')}
      disabled={!readOnly && content === skill.content}
      error={error}
      onClose={onClose}
      onSubmit={() => {
        if (asset) return setAsset('')
        if (readOnly) {
          onClose()
          return
        }
        const saved: Promise<unknown> = skill.source === 'bot' && context.bot
          ? local.botSkill('save', context.bot, { name: folderOf(skill), text: content })
          : call('skill_save', { name: folderOf(skill), content })
        saved.then(
          () => {
            onSaved()
            onClose()
            toast.success(t('Saved'))
          },
          (e) => setError(errorText(e))
        )
      }}
    >
      {!!skill.assets?.length && <select aria-label={t('Skill file')} value={asset} onChange={(e) => setAsset(e.target.value)}
        className="max-w-full rounded-md border bg-background p-2 font-mono text-xs">
        <option value="">SKILL.md</option>
        {skill.assets.map((name) => <option key={name}>{name}</option>)}
      </select>}
      {preview.error && <ErrorNote>{preview.error}</ErrorNote>}
      <Textarea
        aria-label={t('Skill text')}
        rows={18}
        readOnly={readOnly}
        value={asset ? preview.data ?? '' : content}
        spellCheck={false}
        onChange={(e) => setContent(e.target.value)}
        className="scrollbar-sleek max-h-[55vh] font-mono text-xs leading-relaxed"
      />
    </FormDialog>
  )
}

/** Skills recorded in the browser. They have no file, so nothing here opens one. */
function Recorded({ list, reload }: { list: UnifiedSkill[]; reload: () => Promise<void> }) {
  const [renaming, setRenaming] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<UnifiedSkill | null>(null)
  return (
    <section className="min-w-0" aria-label={t('Browser')}>
      <h2 className="text-settings-heading font-semibold">{t('Browser')}</h2>
      <p className="mb-3 text-settings-detail text-muted-foreground">{t('Recorded in the browser. Type @ in a chat to use one.')}</p>
      <ul className="divide-y divide-border rounded-xl border border-border bg-card">
        {list.map((skill) => (
          <li key={skill.id} className="px-4 py-2.5 text-xs">
            {renaming === skill.id
              ? <RenameSkill skill={skill} onClose={() => setRenaming(null)} onSaved={() => { setRenaming(null); void reload() }} />
              : <div className="flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{skill.displayName}</span>
                  <span className="line-clamp-2 break-words text-muted-foreground">@{skill.name}{skill.description && ` · ${skill.description}`}</span>
                </div>
                <Badge variant="compactMuted">{t('Browser')}</Badge>
                <IconButton label={t('Rename ') + skill.displayName} onClick={() => setRenaming(skill.id)}><Pencil /></IconButton>
                <IconButton label={t('Delete ') + skill.displayName} onClick={() => setDeleting(skill)}><Trash2 /></IconButton>
              </div>}
          </li>
        ))}
      </ul>
      {deleting ? (
        <FormDialog title={t`Delete ${deleting.displayName}?`} description={t('Chats that name it no longer find it.')} submit={t('Delete')} destructive
          onClose={() => setDeleting(null)}
          onSubmit={() => {
            setDeleting(null)
            local.userSkill.remove(deleting.id).catch((e) => report(t('Could not delete the skill'), e)).finally(() => void reload())
          }} />
      ) : null}
    </section>
  )
}

function Skills() {
  const workspace = useApp((state) => findWorktree(state.repos, state.settings.workspace)?.tree.path ?? null)
  const [scope, setScope] = useState(workspace ? 'project' : 'global')
  const bots = useLoad('skill-bots', () => call<Bot[]>('bots_list'))
  const shared = useLoad('shared-enabled', () => call<boolean>('shared_skills_enabled'))
  const bot = bots.data?.find((b) => scope === 'bot:' + b.slug)
  const context: Context = scope.startsWith('bot:') ? skillContext('bot', scope.slice(4))
    : scope !== 'global' && workspace ? skillContext('worktree', workspace) : {}
  const skills = useLoad('catalog:' + JSON.stringify(context), () => local.skills(context))
  const picked = useLoad('recorded:' + JSON.stringify(context), () => local.pickSkills(context))
  useEffect(() => browser.onActionsChanged(() => { void picked.reload() }), [picked.reload])
  const recorded = picked.data?.filter((skill) => !skill.readonly) ?? []
  const [creating, setCreating] = useState(false)
  const [open, setOpen] = useState<Skill | null>(null)
  const [deleting, setDeleting] = useState<Skill | null>(null)
  const { reload } = skills
  const groups = [
    { title: t('App local'), hint: t`Built-in guides and skills saved on ${thisComputer()}.`, list: skills.data?.filter((s) => ['local', 'builtin'].includes(s.source)) },
    { title: t('User shared'), hint: t('Read-only references from your shared skills directory.'), list: skills.data?.filter((s) => s.source === 'shared') },
    { title: t('Project'), hint: context.bot ? bot?.workspace ?? t('The folder of this bot') : workspace, list: skills.data?.filter((s) => s.source === 'project') },
    { title: t('Bot'), hint: context.bot && t`Only ${bot?.name ?? context.bot} has these.`, list: skills.data?.filter((s) => s.source === 'bot') }
  ]
  return (
    <>
      <ContentHeader className="px-3">
        <span className="flex-1 text-xs font-medium" data-tauri-drag-region>
          {t('Skills')}
        </span>
        <label className="flex items-center gap-2 text-xs">{t('User shared')}
          <Switch aria-label={t('Include user shared skills')} checked={shared.data === true} disabled={shared.data == null}
            onCheckedChange={(enabled) => local.shared(enabled).then(async () => {
              await shared.reload()
              await reload()
            }).catch((e) => report(t('Cannot change shared skills'), e))} />
        </label>
        <select aria-label={t('Apply skill changes to')} value={scope} onChange={(e) => setScope(e.target.value)}
          className="max-w-48 rounded-md border bg-background px-2 py-1 text-xs">
          <option value="global">{t('Global defaults')}</option>
          {workspace && <option value="project">{t('This project')}</option>}
          {bots.data?.map((b) => <option key={b.slug} value={'bot:' + b.slug}>{t`Bot · ${b.name}`}</option>)}
        </select>
        <Button size="xs" onClick={() => setCreating(true)}>
          <Plus />
          {t('New skill')}
        </Button>
      </ContentHeader>
      {skills.error ? <ErrorNote retry={reload}>{skills.error}</ErrorNote> : null}
      {picked.error ? <ErrorNote retry={picked.reload}>{picked.error}</ErrorNote> : null}
      {skills.data?.length === 0 && recorded.length === 0 ? (
        <Empty icon={<BookOpen />} title={t('No skills')}>
          {t('A skill is a SKILL.md file with instructions for one kind of task.')}
        </Empty>
      ) : (
        <div className="scrollbar-sleek min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
          <div className="mx-auto grid min-w-0 max-w-3xl gap-8 p-6">
            {groups.map(({ title, hint, list }) =>
              list && list.length > 0 ? (
                <section key={title} className="min-w-0" aria-label={title}>
                  <h2 className="text-settings-heading font-semibold">{title}</h2>
                  <p className="mb-3 line-clamp-2 text-settings-detail break-words whitespace-normal text-muted-foreground">{hint}</p>
                  <ul className="divide-y divide-border rounded-xl border border-border bg-card">
                    {list.map((skill) => (
                      <li key={skill.path} className="flex items-center gap-3 px-4 py-2.5">
                        <button
                          type="button"
                          onClick={() => setOpen(skill)}
                          className="min-w-0 flex-1 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <span className="block truncate text-sm font-medium">{skill.name}</span>
                          <span className="line-clamp-2 text-xs break-words whitespace-normal text-muted-foreground">{skill.description || t('No description')}</span>
                        </button>
                        <Badge variant="compactMuted">{skill.source}</Badge>
                        {(skill.source === 'local' || skill.source === 'bot') && <IconButton label={t('Delete ') + skill.name} onClick={() => setDeleting(skill)}>
                          <Trash2 />
                        </IconButton>}
                        <Switch aria-label={t('Use ') + skill.name} checked={skill.enabled}
                          onCheckedChange={(enabled) => local.toggle(context, skill.path, enabled)
                            .catch((e) => report(t('Could not change the skill'), e)).finally(() => void reload())} />
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null
            )}
            {recorded.length > 0 && <Recorded list={recorded} reload={picked.reload} />}
          </div>
        </div>
      )}
      {creating ? <NewSkill bot={context.bot} onClose={() => setCreating(false)} onSaved={() => void reload()} /> : null}
      {open ? <SkillEditor context={context} skill={open} onClose={() => setOpen(null)} onSaved={() => void reload()} /> : null}
      {deleting ? (
        <FormDialog
          title={t`Delete ${deleting.name}?`}
          description={t`Its folder is deleted from ${thisComputer()}.`}
          submit={t('Delete')}
          destructive
          onClose={() => setDeleting(null)}
          onSubmit={() => {
            setDeleting(null)
            deleteSkill(deleting, deleting.source === 'bot' ? context.bot : undefined)
              .catch((e) => report(t('Could not delete the skill'), e))
              .finally(() => void reload())
          }}
        />
      ) : null}
    </>
  )
}

export function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const line of text.split('\n').filter((l) => l.trim())) {
    const at = line.indexOf('=')
    const name = line.slice(0, at).trim()
    if (at < 1 || !/^[A-Za-z_]\w*$/.test(name)) {
      throw new Error(t`Write one NAME=value per line: ${line.trim().split('=')[0]}`)
    }
    env[name] = line.slice(at + 1)
  }
  return env
}

function McpForm({ server, onClose, onSaved }: { server: McpServer | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(server?.name ?? '')
  const [type, setType] = useState(server?.type ?? 'stdio')
  const [url, setUrl] = useState(server?.url ?? '')
  const [clear, setClear] = useState(false)
  const [headers, setHeaders] = useState([{ name: 'Authorization', value: '' }])
  const [command, setCommand] = useState(server?.command ?? '')
  const [args, setArgs] = useState(joinArgs(server?.args ?? []))
  const [env, setEnv] = useState(
    Object.entries(server?.env ?? {})
      .map(([key, value]) => `${key}=${value}`)
      .join('\n')
  )
  const [error, setError] = useState<string | null>(null)
  const plain = { spellCheck: false, autoCapitalize: 'off', autoCorrect: 'off' } as const
  const save = async (): Promise<void> => {
    try {
      await call('mcp_put', {
        server: {
          name: name.trim(), type, enabled: server?.enabled ?? true, allowTools: server?.allowTools ?? false,
          ...(type === 'stdio' ? { command: command.trim(), args: splitArgs(args), env: parseEnv(env) } : {
            url: url.trim(),
            headers: clear ? {} : headers.some((h) => h.value)
              ? Object.fromEntries(headers.filter((h) => h.value).map((h) => [h.name.trim(), h.value])) : undefined
          })
        }
      })
      onSaved()
      onClose()
    } catch (e) {
      setError(errorText(e))
    }
  }
  return (
    <FormDialog
      title={server ? server.name : t('Add MCP server')}
      description={t('Enabled servers are passed to compatible agents. Only add servers you trust.')}
      submit={server ? t('Save') : t('Add')}
      disabled={!name.trim() || !(type === "stdio" ? command : url).trim()}
      error={error}
      onClose={onClose}
      onSubmit={() => void save()}
    >
      <Field label={t('Name')}>
        <Input autoFocus={!server} disabled={!!server} value={name} onChange={(e) => setName(e.target.value)} {...plain} />
      </Field>
      <Field label={t('Transport')}>
        <select value={type} onChange={(e) => setType(e.target.value as typeof type)} className="rounded-md border bg-background p-2">
          <option value="stdio">{t('Standard I/O')}</option><option value="http">Streamable HTTP</option><option value="sse">SSE</option>
        </select>
      </Field>
      {type !== 'stdio' ? <>
        <Field label={t('Server URL')}><Input value={url} onChange={(e) => setUrl(e.target.value)} {...plain} /></Field>
        <div className="grid gap-2 text-xs">
          <p className="text-muted-foreground">{t('Headers are stored in a private file (0600). Leave values empty to retain them for the same URL. New values replace all headers.')}</p>
          {headers.map((h, i) => <div key={i} className="flex gap-2">
            <Input aria-label={t('Header name')} value={h.name} disabled={clear} {...plain}
              onChange={(e) => setHeaders(headers.map((v, n) => i === n ? { ...v, name: e.target.value } : v))} />
            <Input type="password" autoComplete="off" aria-label={t('Header value')} placeholder={t('Hidden')} value={h.value} disabled={clear}
              onChange={(e) => setHeaders(headers.map((v, n) => i === n ? { ...v, value: e.target.value } : v))} />
          </div>)}
          <div className="flex items-center gap-2">
            <Button type="button" size="xs" variant="outline" disabled={clear}
              onClick={() => setHeaders([...headers, { name: '', value: '' }])}>{t('Add header')}</Button>
            {server && <label className="flex gap-2"><Switch aria-label={t('Clear saved headers')} checked={clear} onCheckedChange={setClear} /> {t('Clear saved headers')}</label>}
          </div>
        </div>
      </> : <>
      <Field label={t('Command')}>
        <Input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" className="font-mono text-xs" {...plain} />
      </Field>
      <Field label={t('Arguments')}>
        <Input value={args} onChange={(e) => setArgs(e.target.value)} className="font-mono text-xs" {...plain} />
      </Field>
      <Field label={t('Environment')} hint={t('One NAME=value per line. Stored in a file only you can read.')}>
        <Textarea rows={3} value={env} onChange={(e) => setEnv(e.target.value)} className="font-mono text-xs" {...plain} />
      </Field>
      </>}
    </FormDialog>
  )
}

function Inspect({ name, workspace }: { name: string; workspace?: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<{ status: string; tools: { name: string; description?: string }[] }>()
  const inspect = async () => {
    setBusy(true)
    setError('')
    setResult(undefined)
    try {
      setResult(await local.inspect(name, workspace))
    } catch (e) { setError(errorText(e)) } finally { setBusy(false) }
  }
  return <div className="grid gap-1 text-xs">
    <Button size="xs" variant="outline" className="w-auto shrink-0 justify-self-start" disabled={busy} onClick={() => void inspect()}>
      {busy ? t('Connecting…') : t('Test / Inspect Tools')}
    </Button>
    {error && <ErrorNote>{error}</ErrorNote>}
    {result && <div className="scrollbar-sleek mt-1 max-h-44 max-w-sm overflow-auto rounded-md bg-muted p-2 break-words select-text" role="status">
      <strong>{t`${result.status} · ${result.tools.length} tools`}</strong>
      {result.tools.map((tool) => <p key={tool.name}><code>{tool.name}</code> {tool.description}</p>)}
    </div>}
  </div>
}

function ToolCallPermission({ name, allowed, disabled, change }: {
  name: string; allowed: boolean; disabled?: boolean; change: (allow: boolean) => void
}) {
  return (
    <label className="flex shrink-0 items-center gap-2 text-xs">
      {t('Allow tool calls')}
      <Switch aria-label={t('Allow tool calls for ') + name} checked={allowed} disabled={disabled} onCheckedChange={change} />
    </label>
  )
}

function McpServers() {
  const workspace = useApp((s) => findWorktree(s.repos, s.settings.workspace)?.tree.path)
  const project = useLoad('project-mcp:' + workspace, () => workspace ? local.projectMcp(workspace) : Promise.resolve(null))
  const spec = project.data
  const servers = useLoad('mcp', () => call<McpStatus[]>('mcp_list'))
  const [editing, setEditing] = useState<McpServer | 'new' | null>(null)
  const { reload } = servers
  const [changingPermission, setChangingPermission] = useState(false)
  const change = (what: string, work: Promise<unknown>): void => {
    work.catch((e) => report(what, e)).finally(() => void reload())
  }
  return (
    <>
      <ContentHeader className="px-3">
        <span className="flex-1 text-xs font-medium" data-tauri-drag-region>
          {t('MCP servers')}
        </span>
        <Button size="xs" onClick={() => setEditing('new')}>
          <Plus />
          {t('Add server')}
        </Button>
      </ContentHeader>
      {servers.error ? <ErrorNote retry={reload}>{servers.error}</ErrorNote> : null}
      <div className="scrollbar-sleek max-h-[45%] overflow-auto border-b p-4">
        <div className="mx-auto grid max-w-3xl gap-2 text-xs text-muted-foreground">
          <p>{t('Allow tool calls only for servers you trust to run without a prompt in Claude, Codex or OpenCode Workspace Edit. Tool access is off by default: chats then go without the tools, and Claude and Codex ask for each one in a terminal.')}</p>
          {project.error && <ErrorNote retry={project.reload}>{project.error}</ErrorNote>}
          {workspace && spec && <section className="grid gap-2 rounded-lg border bg-card p-3">
            <strong className="text-foreground">.mcp.json · {spec.trusted ? t('Trusted') : t('Blocked until approved')}</strong>
            <code className="break-all select-text">{workspace} · SHA-256 {spec.sha256}</code>
            {spec.names.map((name) => <div className="flex flex-wrap items-start justify-between gap-2" key={name}>
              <span className="min-w-0 flex-1 break-words">{name}</span>
              {spec.trusted && <>
                <Inspect name={name} workspace={workspace} />
                <ToolCallPermission name={name} allowed={spec.allowed?.includes(name) ?? false} disabled={changingPermission}
                  change={(allow) => {
                    setChangingPermission(true)
                    void local.mcpProjectAllow(workspace, name, allow)
                      .catch((error) => report(t('Could not change project tool access'), error))
                      .finally(async () => { await project.reload(); setChangingPermission(false) })
                  }} />
              </>}
            </div>)}
            {!spec.trusted && <Button size="sm" className="justify-self-start" onClick={() =>
              local.projectMcp(workspace, spec.sha256).then(project.reload)
                .catch((e) => { report(t('Project approval failed'), e); void project.reload() })}>{t('Trust Project MCP')}</Button>}
          </section>}
        </div>
      </div>
      {servers.data?.length === 0 ? (
        <Empty icon={<Plug />} title={t('No MCP servers')}>
          {t('Add a local command or an HTTP or SSE endpoint.')}
        </Empty>
      ) : (
        <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto">
          <ul className="mx-auto my-6 max-w-3xl divide-y divide-border rounded-xl border border-border bg-card">
            {servers.data?.map(({ path, ...server }) => (
              <li key={server.name} className="flex flex-wrap items-start gap-3 px-4 py-2.5">
                <button
                  type="button"
                  aria-label={t('Edit ') + server.name}
                  onClick={() => setEditing(server)}
                  className="min-w-0 flex-1 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="flex items-center gap-2 text-sm font-medium">
                    {server.name}
                    {path || server.url ? null : <Badge variant="compactMuted">{t('Command not found')}</Badge>}
                  </span>
                  <span className="block truncate font-mono text-xs text-muted-foreground">
                    {server.type} · {server.url || server.command} {joinArgs(server.args)}
                  </span>
                </button>
                {server.enabled && <Inspect key={JSON.stringify([server.type, server.command, server.url])} name={server.name} />}
                <ToolCallPermission name={server.name} allowed={server.allowTools ?? false} disabled={!server.enabled || changingPermission}
                  change={(allowTools) => {
                    setChangingPermission(true)
                    void call('mcp_put', { server: { ...server, allowTools } })
                      .catch((error) => report(t('Could not change tool access'), error))
                      .finally(async () => { await reload(); setChangingPermission(false) })
                  }} />
                <IconButton
                  label={t`Remove ${server.name}`}
                  onClick={() => change(t('Could not remove the server'), call('mcp_delete', { name: server.name }))}
                >
                  <Trash2 />
                </IconButton>
                <Switch
                  aria-label={t`Use ${server.name}`}
                  checked={server.enabled}
                  onCheckedChange={(enabled) =>
                    change(t('Could not change the server'), call('mcp_put', { server: { ...server, enabled } }))
                  }
                />
              </li>
            ))}
          </ul>
        </div>
      )}
      {editing ? (
        <McpForm server={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={() => void reload()} />
      ) : null}
    </>
  )
}

export function SkillsPage() {
  const section = useApp((state) => state.skillsSection)
  return (
    <Frame
      sidebar={
        <>
          <SideHeading>{t('For your agents')}</SideHeading>
          <SideRow active={section === 'skills'} icon={<BookOpen className="size-3.5 text-muted-foreground" />} onClick={() => useApp.setState({ skillsSection: 'skills' })}>
            {t('Skills')}
          </SideRow>
          <SideRow active={section === 'mcp'} icon={<Plug className="size-3.5 text-muted-foreground" />} onClick={() => useApp.setState({ skillsSection: 'mcp' })}>
            {t('MCP servers')}
          </SideRow>
        </>
      }
    >
      {section === 'skills' ? <Skills /> : <McpServers />}
    </Frame>
  )
}
