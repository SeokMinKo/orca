import { useState } from 'react'
import { Plug, Plus, Trash2, TriangleAlert } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { thisComputer } from '@/lib/keyboard/shortcut-platform'
import { call, report, type Bot, type BotMeta, type BotSkills, type McpStatus, type McpSupport, type Skill } from '@/lib/ipc'
import { local, skillContext } from '@/lib/local'
import { mcpGaps } from '@/lib/mcp-support'
import { limitText } from '@/lib/reasons'
import { useLoad } from '@/lib/use-load'
import { goTo, useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { ErrorNote, FormDialog, IconButton } from '../shell/common'
import { deleteSkill, NewSkill, SkillEditor } from '../skills/SkillsPage'

const select = 'h-7 min-w-0 max-w-full rounded-md border bg-background px-2 text-xs'
const card = 'divide-y divide-border rounded-xl border border-border bg-card'

const SUPPORT: [keyof McpSupport, string][] = [['stdio', 'stdio'], ['http', 'http'], ['sse', 'sse'], ['allowTools', 'allowTools']]

/** Which kinds of MCP servers the agents of a bot take, and what goes missing with the chosen ones. */
function Adapters({ agentIds, servers }: { agentIds: string[]; servers: Parameters<typeof mcpGaps>[0] }) {
  const agents = useApp((state) => state.agents)
  const gaps = mcpGaps(servers, agentIds, agents)
  return (
    <section aria-label={t('Agent support')} className="grid gap-2 text-xs">
      <ul className="grid gap-1.5">
        {[...new Set(agentIds)].map((id) => {
          const agent = agents?.find((a) => a.id === id)
          const known = agent ? SUPPORT.filter(([key]) => agent.mcp[key]) : []
          return (
            <li key={id} className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium">{agent?.name ?? id}</span>
              {known.map(([key, label]) => <Badge key={key} variant="compactMuted">{label}</Badge>)}
              {known.length === 0 ? <span className="text-muted-foreground">{agent ? t('takes no MCP servers from OrcaLite') : t('is not known here')}</span> : null}
            </li>
          )
        })}
      </ul>
      {gaps.length > 0 ? (
        <div role="status" className="flex gap-2 rounded-lg border bg-muted p-3 text-status-warning-text">
          <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
          <ul className="min-w-0 break-words">{gaps.map((gap) => <li key={gap}>{gap}</li>)}</ul>
        </div>
      ) : null}
    </section>
  )
}

const agentsOf = (bot: BotMeta): string[] => [bot.agentId, ...(bot.fallbackModels ?? []).map((target) => target.agentId)].filter(Boolean)

/** The rules a new bot starts with. Once it exists, `BotTools` changes them one by one. */
export function PolicyFields({ meta, set }: { meta: BotMeta; set: (patch: Partial<BotMeta>) => void }) {
  const skills = useLoad('new-bot-skills', () => local.skills({}))
  const servers = useLoad('new-bot-servers', () => call<McpStatus[]>('mcp_list'))
  const allow = meta.skills?.allow ?? []
  const own = meta.mcp?.servers ?? {}
  const chosen = meta.mcp?.inherit === false
  const used = (servers.data ?? []).filter((server) => (chosen ? own[server.name]?.enabled : server.enabled))
  return (
    <>
      <section aria-label={t('Skills')} className="grid gap-1.5 text-sm">
        <h3 className="font-medium">{t('Skills')}</h3>
        <select aria-label={t('Skill policy')} className={select} value={meta.skills?.mode ?? 'inherit'}
          onChange={(e) => set({ skills: e.target.value === 'allowlist' ? { mode: 'allowlist', allow: [] } : undefined })}>
          <option value="inherit">{t('The skills of the app')}</option>
          <option value="allowlist">{t('Only chosen skills')}</option>
        </select>
        {skills.error ? <ErrorNote retry={skills.reload}>{skills.error}</ErrorNote> : null}
        {meta.skills?.mode === 'allowlist' ? (
          <ul className="scrollbar-sleek grid max-h-36 gap-1 overflow-y-auto text-xs">
            {skills.data?.map((skill) => (
              <li key={skill.path}><label className="flex items-center gap-2">
                <Switch aria-label={t('Allow ') + skill.name} checked={allow.includes(skill.path)}
                  onCheckedChange={(on) => set({ skills: { mode: 'allowlist', allow: on ? [...allow, skill.path] : allow.filter((path) => path !== skill.path) } })} />
                {skill.name} · {skill.source}
              </label></li>
            ))}
          </ul>
        ) : null}
      </section>
      <section aria-label={t('MCP servers')} className="grid gap-1.5 text-sm">
        <h3 className="font-medium">{t('MCP servers')}</h3>
        <select aria-label={t('MCP policy')} className={select} value={chosen ? 'select' : 'inherit'}
          onChange={(e) => set({ mcp: e.target.value === 'select' ? { inherit: false, servers: {} } : undefined })}>
          <option value="inherit">{t('The servers of the app')}</option>
          <option value="select">{t('Only chosen servers')}</option>
        </select>
        {servers.error ? <ErrorNote retry={servers.reload}>{servers.error}</ErrorNote> : null}
        {chosen ? (
          <ul className="scrollbar-sleek grid max-h-36 gap-1 overflow-y-auto text-xs">
            {servers.data?.map(({ name, type }) => (
              <li key={name}><label className="flex items-center gap-2">
                <Switch aria-label={t('Use ') + name} checked={own[name]?.enabled === true}
                  onCheckedChange={(on) => {
                    const { [name]: _, ...rest } = own
                    set({ mcp: { inherit: false, servers: on ? { ...rest, [name]: { enabled: true } } : rest } })
                  }} />
                {name} · {type ?? 'stdio'}
              </label></li>
            ))}
          </ul>
        ) : null}
        <Adapters agentIds={agentsOf(meta)}
          servers={used.map(({ name, type, allowTools }) => ({ name, transport: type ?? 'stdio', allowTools: allowTools ?? false }))} />
      </section>
    </>
  )
}

/** Follow the policy, or on or off for this bot whatever the policy says. */
function Rule({ label, value, words, disabled, onChange }: {
  label: string
  value: boolean | undefined
  words: [follow: string, on: string, off: string]
  disabled: boolean
  onChange: (state: 'inherit' | 'on' | 'off') => void
}) {
  return (
    <select aria-label={label} className={select} disabled={disabled} value={value === undefined ? 'inherit' : value ? 'on' : 'off'}
      onChange={(e) => onChange(e.target.value as 'inherit' | 'on' | 'off')}>
      {(['inherit', 'on', 'off'] as const).map((state, i) => <option key={state} value={state}>{words[i]}</option>)}
    </select>
  )
}

/** What the core says each agent of the bot does without in its chats. Gaps by transport are named above it already. */
function ChatLimits({ bot, rules }: { bot: Bot; rules: unknown }) {
  const agents = useApp((state) => state.agents)
  const ids = [...new Set(agentsOf(bot))]
  const found = useLoad(`limits:${bot.slug}:${bot.mode}:${ids}:${JSON.stringify(rules)}`, async () =>
    (await Promise.all(ids.map((id) => local.capabilities(id, bot.slug)))).flatMap((one) => one?.limits ?? []))
  const limits = found.data?.filter(({ code }) => !['transport_unsupported', 'session_mcp_unsupported', 'server_missing'].includes(code)) ?? []
  if (found.error) {
    return <ErrorNote retry={found.reload}>{found.error}</ErrorNote>
  }
  return limits.length === 0 ? null : (
    <ul role="status" aria-label={t('Limits in chats of this bot')} className="grid gap-1 rounded-lg border bg-muted p-3 text-xs break-words text-status-warning-text">
      {[...new Set(limits.map((limit) => limitText(limit, agents?.find((a) => a.id === limit.agentId)?.name)))].map((text) => <li key={text}>{text}</li>)}
    </ul>
  )
}

/** The skills and MCP servers of one bot. Each change is saved at once. */
export function BotTools({ bot }: { bot: Bot }) {
  const skills = useLoad('bot-skills:' + bot.slug, () => local.botSkill('list', bot.slug))
  const mcp = useLoad('bot-mcp:' + bot.slug, () => local.botMcp('list', bot.slug))
  const [busy, setBusy] = useState(false)
  const [creating, setCreating] = useState(false)
  const [open, setOpen] = useState<Skill | null>(null)
  const [deleting, setDeleting] = useState<BotSkills['skills'][number] | null>(null)
  const change = async (what: string, work: Promise<unknown>): Promise<void> => {
    setBusy(true)
    await work.catch((e) => report(what, e))
    await Promise.all([skills.reload(), mcp.reload()])
    setBusy(false)
  }
  const setSkill = (cmd: 'set' | 'policy', input: Record<string, unknown>) =>
    void change(t('Could not change the skills'), local.botSkill(cmd, bot.slug, input))
  const setMcp = (cmd: 'set' | 'policy', input: Record<string, unknown>) =>
    void change(t('Could not change the MCP servers'), local.botMcp(cmd, bot.slug, input))
  const policy = skills.data?.policy
  const allow = policy?.allow ?? []
  const listed = policy?.mode === 'allowlist'
  return (
    <div className="mx-auto grid w-full max-w-3xl gap-8 p-6">
      <section aria-label={t('Skills')} className="grid min-w-0 gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="flex-1 text-settings-heading font-semibold">{t('Skills')}</h2>
          <select aria-label={t('Skill policy')} className={select} disabled={busy || !policy} value={policy?.mode ?? 'inherit'}
            onChange={(e) => setSkill('policy', { mode: e.target.value })}>
            <option value="inherit">{t('The skills of the app and workspace')}</option>
            <option value="allowlist">{t('Only allowed skills')}</option>
          </select>
          <Button size="xs" onClick={() => setCreating(true)}><Plus /> {t('New skill for this bot')}</Button>
        </div>
        <p className="text-settings-detail text-muted-foreground">
          {t`${listed ? 'Skills that are not allowed stay off. ' : ''}The skills of the bot itself are always on unless you turn one off.`}
        </p>
        {skills.error ? <ErrorNote retry={skills.reload}>{skills.error}</ErrorNote> : null}
        <ul className={card}>
          {skills.data?.skills.map((skill) => (
            <li key={skill.path} className="flex flex-wrap items-center gap-3 px-4 py-2.5">
              <button type="button" aria-label={(skill.source === 'bot' ? t('Edit ') : t('Read ')) + skill.name}
                className="min-w-40 flex-1 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => local.botSkill<Skill>('show', bot.slug, { name: skill.path }).then(setOpen, (e) => report(t('Could not open the skill'), e))}>
                <span className="block truncate text-sm font-medium">{skill.name}</span>
                <span className="line-clamp-2 text-xs break-words text-muted-foreground">{skill.description || t('No description')}</span>
              </button>
              <Badge variant="compactMuted">{skill.source}</Badge>
              <span className="w-6 text-xs text-muted-foreground">{skill.enabled ? t('On') : t('Off')}</span>
              {listed && skill.source !== 'bot' ? (
                <label className="flex items-center gap-2 text-xs">
                  {t('Allowed')}
                  <Switch aria-label={t('Allow ') + skill.name} disabled={busy} checked={allow.includes(skill.path) || allow.includes(skill.name)}
                    onCheckedChange={(on) => {
                      const others = allow.filter((key) => key !== skill.path && key !== skill.name)
                      setSkill('policy', { allow: on ? [...others, skill.path] : others })
                    }} />
                </label>
              ) : null}
              <Rule label={t('Rule for ') + skill.name} words={[t('By policy'), t('Always on'), t('Always off')]} disabled={busy}
                value={policy?.overrides?.[skill.path] ?? policy?.overrides?.[skill.name]}
                onChange={(state) => setSkill('set', { name: skill.path, state })} />
              {skill.source === 'bot' ? (
                <IconButton label={t('Delete ') + skill.name} onClick={() => setDeleting(skill)}><Trash2 /></IconButton>
              ) : null}
            </li>
          ))}
        </ul>
      </section>
      <section aria-label={t('MCP servers')} className="grid min-w-0 gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="flex-1 text-settings-heading font-semibold">{t('MCP servers')}</h2>
          <label className="flex items-center gap-2 text-xs">
            {t('Use the servers of the app')}
            <Switch aria-label={t('Use the servers of the app')} disabled={busy || !mcp.data} checked={mcp.data?.policy.inherit ?? true}
              onCheckedChange={(on) => setMcp('policy', { mode: on ? 'inherit' : 'select' })} />
          </label>
          <Button size="xs" variant="outline" onClick={() => {
            useApp.setState({ skillsSection: 'mcp' })
            goTo({ page: 'skills' })
          }}><Plug /> {t('MCP list')}</Button>
        </div>
        <p className="text-settings-detail text-muted-foreground">
          {t('A bot only names servers. Commands, addresses and secrets stay in the MCP list of the app or an approved .mcp.json.')}
        </p>
        {mcp.error ? <ErrorNote retry={mcp.reload}>{mcp.error}</ErrorNote> : null}
        <Adapters agentIds={agentsOf(bot)} servers={mcp.data?.servers.filter((server) => server.enabled) ?? []} />
        {mcp.data ? <ChatLimits bot={bot} rules={mcp.data.servers} /> : null}
        {mcp.data && mcp.data.servers.length + mcp.data.missing.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('No servers yet. Add one in the MCP list.')}</p>
        ) : (
          <ul className={card}>
            {mcp.data?.servers.map((server) => (
              <li key={server.name} className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-xs">
                <span className="min-w-32 flex-1 truncate text-sm font-medium">{server.name}</span>
                <Badge variant="compactMuted">{server.transport}</Badge>
                <span className="w-6 text-muted-foreground">{server.enabled ? t('On') : t('Off')}</span>
                <Rule label={t('Rule for ') + server.name} words={[t('By policy'), t('Always on'), t('Always off')]} value={server.rule?.enabled} disabled={busy}
                  onChange={(state) => setMcp('set', { name: server.name, state })} />
                <Rule label={t('Tool calls of ') + server.name} words={['Tools: as in the MCP list', 'Tools: allowed', 'Tools: ask']} value={server.rule?.allowTools}
                  disabled={busy} onChange={(state) => setMcp('set', { name: server.name, 'allow-tools': state })} />
              </li>
            ))}
            {mcp.data?.missing.map((name) => (
              <li key={name} className="flex items-center gap-3 px-4 py-2.5 text-xs">
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{name}</span>
                <span className="text-status-warning-text">{t('Not in the MCP list')}</span>
                <IconButton label={t('Forget ') + name} disabled={busy} onClick={() => setMcp('set', { name, state: 'inherit', 'allow-tools': 'inherit' })}>
                  <Trash2 />
                </IconButton>
              </li>
            ))}
          </ul>
        )}
      </section>
      {creating ? <NewSkill bot={bot.slug} onClose={() => setCreating(false)} onSaved={() => void skills.reload()} /> : null}
      {open ? <SkillEditor skill={open} context={skillContext('bot', bot.slug)} onClose={() => setOpen(null)} onSaved={() => void skills.reload()} /> : null}
      {deleting ? (
        <FormDialog title={t`Delete ${deleting.name}?`} description={t`Its folder is deleted from ${thisComputer()}.`} submit={t('Delete')} destructive
          onClose={() => setDeleting(null)}
          onSubmit={() => {
            setDeleting(null)
            void change(t('Could not delete the skill'), deleteSkill(deleting, bot.slug))
          }} />
      ) : null}
    </div>
  )
}
