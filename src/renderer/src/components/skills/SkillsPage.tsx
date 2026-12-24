import { useState } from 'react'
import { BookOpen, Plug, Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { joinArgs, splitArgs } from '@/lib/format'
import { call, errorText, report, type McpServer, type McpStatus, type Skill } from '@/lib/ipc'
import { useLoad } from '@/lib/use-load'
import { findWorktree, useApp } from '@/store/app-store'
import { ContentHeader, Empty, ErrorNote, Field, FormDialog, IconButton, SideHeading, SideRow } from '../shell/common'
import { Frame } from '../shell/Frame'

type Section = 'skills' | 'mcp'
let lastSection: Section = 'skills'

function NewSkill({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [error, setError] = useState<string | null>(null)
  return (
    <FormDialog
      title="New skill"
      description="Instructions an agent can read when a task matches."
      submit="Create"
      disabled={!name.trim() || !description.trim()}
      error={error}
      onClose={onClose}
      onSubmit={() => {
        call('skill_create', { name, description }).then(
          () => {
            onSaved()
            onClose()
          },
          (e) => setError(errorText(e))
        )
      }}
    >
      <Field label="Name" hint="Lowercase letters, digits and dashes">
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
      <Field label="When to use it">
        <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Use when writing release notes" />
      </Field>
    </FormDialog>
  )
}

function SkillEditor({ skill, onClose, onSaved }: { skill: Skill; onClose: () => void; onSaved: () => void }) {
  const [content, setContent] = useState(skill.content)
  const [error, setError] = useState<string | null>(null)
  const readOnly = skill.source === 'project'
  return (
    <FormDialog
      wide
      title={skill.name}
      description={<span className="font-mono text-xs break-all">{skill.path}</span>}
      submit={readOnly ? 'Close' : 'Save'}
      disabled={!readOnly && content === skill.content}
      error={error}
      onClose={onClose}
      onSubmit={() => {
        if (readOnly) {
          onClose()
          return
        }
        call('skill_save', { name: skill.name, content }).then(
          () => {
            onSaved()
            onClose()
            toast.success('Saved')
          },
          (e) => setError(errorText(e))
        )
      }}
    >
      <Textarea
        aria-label="Skill text"
        rows={18}
        readOnly={readOnly}
        value={content}
        spellCheck={false}
        onChange={(e) => setContent(e.target.value)}
        className="scrollbar-sleek max-h-[55vh] font-mono text-xs leading-relaxed"
      />
    </FormDialog>
  )
}

function Skills() {
  const workspace = useApp((state) => findWorktree(state.repos, state.settings.workspace)?.tree.path ?? null)
  const skills = useLoad(`skills:${workspace}`, () => call<Skill[]>('skills_list', { workspace }))
  const [creating, setCreating] = useState(false)
  const [open, setOpen] = useState<Skill | null>(null)
  const [deleting, setDeleting] = useState<Skill | null>(null)
  const { reload } = skills
  const groups = [
    { title: 'On this Mac', hint: 'Offered to agents in every chat while switched on.', list: skills.data?.filter((s) => s.source === 'local') },
    { title: 'In this worktree', hint: 'Found in .agents/skills. The agent CLI reads these on its own.', list: skills.data?.filter((s) => s.source === 'project') }
  ]
  return (
    <>
      <ContentHeader className="px-3">
        <span className="flex-1 text-xs font-medium" data-tauri-drag-region>
          Skills
        </span>
        <Button size="xs" onClick={() => setCreating(true)}>
          <Plus />
          New skill
        </Button>
      </ContentHeader>
      {skills.error ? <ErrorNote retry={reload}>{skills.error}</ErrorNote> : null}
      {skills.data?.length === 0 ? (
        <Empty icon={<BookOpen />} title="No skills">
          A skill is a SKILL.md file with instructions for one kind of task.
        </Empty>
      ) : (
        <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto grid max-w-3xl gap-8 p-6">
            {groups.map(({ title, hint, list }) =>
              list && list.length > 0 ? (
                <section key={title} aria-label={title}>
                  <h2 className="text-settings-heading font-semibold">{title}</h2>
                  <p className="mb-3 text-settings-detail text-muted-foreground">{hint}</p>
                  <ul className="divide-y divide-border rounded-xl border border-border bg-card">
                    {list.map((skill) => (
                      <li key={skill.path} className="flex items-center gap-3 px-4 py-2.5">
                        <button
                          type="button"
                          onClick={() => setOpen(skill)}
                          className="min-w-0 flex-1 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <span className="block truncate text-sm font-medium">{skill.name}</span>
                          <span className="block truncate text-xs text-muted-foreground">{skill.description || 'No description'}</span>
                        </button>
                        {skill.source === 'local' ? (
                          <>
                            <IconButton label={`Delete ${skill.name}`} onClick={() => setDeleting(skill)}>
                              <Trash2 />
                            </IconButton>
                            <Switch
                              aria-label={`Use ${skill.name}`}
                              checked={skill.enabled}
                              onCheckedChange={(enabled) => {
                                call('skill_toggle', { name: skill.name, enabled })
                                  .catch((e) => report('Could not change the skill', e))
                                  .finally(() => void reload())
                              }}
                            />
                          </>
                        ) : (
                          <Badge variant="compactMuted">Read only</Badge>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null
            )}
          </div>
        </div>
      )}
      {creating ? <NewSkill onClose={() => setCreating(false)} onSaved={() => void reload()} /> : null}
      {open ? <SkillEditor skill={open} onClose={() => setOpen(null)} onSaved={() => void reload()} /> : null}
      {deleting ? (
        <FormDialog
          title={`Delete ${deleting.name}?`}
          description="Its folder is deleted from this Mac."
          submit="Delete"
          destructive
          onClose={() => setDeleting(null)}
          onSubmit={() => {
            setDeleting(null)
            call('skill_delete', { name: deleting.name })
              .catch((e) => report('Could not delete the skill', e))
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
      throw new Error(`Write one NAME=value per line: ${line.trim().split('=')[0]}`)
    }
    env[name] = line.slice(at + 1)
  }
  return env
}

function McpForm({ server, onClose, onSaved }: { server: McpServer | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(server?.name ?? '')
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
        server: { name: name.trim(), command: command.trim(), args: splitArgs(args), env: parseEnv(env), enabled: server?.enabled ?? true }
      })
      onSaved()
      onClose()
    } catch (e) {
      setError(errorText(e))
    }
  }
  return (
    <FormDialog
      title={server ? server.name : 'Add MCP server'}
      description="A local program that gives agents extra tools over stdio."
      submit={server ? 'Save' : 'Add'}
      disabled={!name.trim() || !command.trim()}
      error={error}
      onClose={onClose}
      onSubmit={() => void save()}
    >
      <Field label="Name">
        <Input autoFocus={!server} disabled={!!server} value={name} onChange={(e) => setName(e.target.value)} {...plain} />
      </Field>
      <Field label="Command">
        <Input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" className="font-mono text-xs" {...plain} />
      </Field>
      <Field label="Arguments">
        <Input value={args} onChange={(e) => setArgs(e.target.value)} className="font-mono text-xs" {...plain} />
      </Field>
      <Field label="Environment" hint="One NAME=value per line. Stored in a file only you can read.">
        <Textarea rows={3} value={env} onChange={(e) => setEnv(e.target.value)} className="font-mono text-xs" {...plain} />
      </Field>
    </FormDialog>
  )
}

function McpServers() {
  const servers = useLoad('mcp', () => call<McpStatus[]>('mcp_list'))
  const [editing, setEditing] = useState<McpServer | 'new' | null>(null)
  const { reload } = servers
  const change = (what: string, work: Promise<unknown>): void => {
    work.catch((e) => report(what, e)).finally(() => void reload())
  }
  return (
    <>
      <ContentHeader className="px-3">
        <span className="flex-1 text-xs font-medium" data-tauri-drag-region>
          MCP servers
        </span>
        <Button size="xs" onClick={() => setEditing('new')}>
          <Plus />
          Add server
        </Button>
      </ContentHeader>
      {servers.error ? <ErrorNote retry={reload}>{servers.error}</ErrorNote> : null}
      {servers.data?.length === 0 ? (
        <Empty icon={<Plug />} title="No MCP servers">
          Servers you add run on this Mac and are passed to Claude Code and Codex chats.
        </Empty>
      ) : (
        <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto">
          <ul className="mx-auto my-6 max-w-3xl divide-y divide-border rounded-xl border border-border bg-card">
            {servers.data?.map(({ path, ...server }) => (
              <li key={server.name} className="flex items-center gap-3 px-4 py-2.5">
                <button
                  type="button"
                  onClick={() => setEditing(server)}
                  className="min-w-0 flex-1 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="flex items-center gap-2 text-sm font-medium">
                    {server.name}
                    {path ? null : <Badge variant="compactMuted">Command not found</Badge>}
                  </span>
                  <span className="block truncate font-mono text-xs text-muted-foreground">
                    {server.command} {joinArgs(server.args)}
                  </span>
                </button>
                <IconButton
                  label={`Remove ${server.name}`}
                  onClick={() => change('Could not remove the server', call('mcp_delete', { name: server.name }))}
                >
                  <Trash2 />
                </IconButton>
                <Switch
                  aria-label={`Use ${server.name}`}
                  checked={server.enabled}
                  onCheckedChange={(enabled) =>
                    change('Could not change the server', call('mcp_put', { server: { ...server, enabled } }))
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
  const [section, setSection] = useState(lastSection)
  lastSection = section
  return (
    <Frame
      sidebar={
        <>
          <SideHeading>For your agents</SideHeading>
          <SideRow active={section === 'skills'} icon={<BookOpen className="size-3.5 text-muted-foreground" />} onClick={() => setSection('skills')}>
            Skills
          </SideRow>
          <SideRow active={section === 'mcp'} icon={<Plug className="size-3.5 text-muted-foreground" />} onClick={() => setSection('mcp')}>
            MCP servers
          </SideRow>
        </>
      }
    >
      {section === 'skills' ? <Skills /> : <McpServers />}
    </Frame>
  )
}
