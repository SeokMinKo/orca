import { act } from 'react'
import { expect, it } from 'vitest'
import type { Agent, Bot, BotMcp, BotSkills } from '@/lib/ipc'
import { mcpGaps } from '@/lib/mcp-support'
import { useApp } from '@/store/app-store'
import { button, fill, mount, press } from '@/test-fixture'
import { BotsPage } from './BotsPage'
import { BotTools } from './BotTools'

const none = { stdio: false, http: false, sse: false, allowTools: false }
const agent = (id: string, name: string, mcp: Agent['mcp']): Agent => ({ id, name, command: id, args: [], path: '/bin/' + id, version: '1', custom: false, mcp })
const agents = [
  agent('claude', 'Claude Code', { stdio: true, http: true, sse: true, allowTools: true }),
  agent('codex', 'Codex', { ...none, stdio: true, http: true, allowTools: true }),
  agent('gemini', 'Gemini', none)
]
const bot: Bot = {
  slug: 'rev', name: 'Reviewer', description: '', agentId: 'claude', mode: 'read', soul: '', memory: '',
  fallbackModels: [{ agentId: 'codex' }, { agentId: 'gemini' }]
}
const skills: BotSkills = {
  bot: 'rev', policy: { mode: 'allowlist', allow: ['lint'], overrides: { '/bots/rev/skills/own/SKILL.md': false } }, skills: [
    { name: 'lint', description: 'Lint', source: 'local', path: '/skills/lint/SKILL.md', enabled: true },
    { name: 'docs', description: 'Docs', source: 'builtin', path: 'builtin:docs', enabled: false },
    { name: 'renamed', description: 'Own', source: 'bot', path: '/bots/rev/skills/own/SKILL.md', enabled: false }
  ]
}
const server = { appEnabled: true, enabled: true, allowTools: false, rule: null }
const mcp: BotMcp = {
  bot: 'rev', agentId: 'claude', policy: { inherit: true, servers: { gone: { enabled: true } } }, missing: ['gone'],
  servers: [{ ...server, name: 'files', transport: 'stdio', allowTools: true }, { ...server, name: 'news', transport: 'sse' }, { ...server, name: 'idle', transport: 'sse', enabled: false }]
}

type Call = [string, Record<string, unknown>]
async function open(node = <BotTools bot={bot} />): Promise<Call[]> {
  const calls: Call[] = []
  await mount(node, (command, args) => {
    calls.push([command, args as Record<string, unknown>])
    if (command === 'bots_list') return [bot]
    if (command === 'bot_skill') return (args as { cmd: string }).cmd === 'show' ? { ...skills.skills[2], content: 'old text', assets: [] } : skills
    if (command === 'bot_mcp') return mcp
    if (command === 'skill_catalog') return skills.skills.slice(0, 2)
    if (command === 'mcp_list') return [
      { name: 'files', command: 'npx', args: [], env: { API_TOKEN: 'hidden-value' }, enabled: true, path: '/bin/npx' },
      { name: 'news', type: 'sse', url: 'http://localhost/news', command: '', args: [], env: {}, enabled: true, path: null }
    ]
    if (command === 'capabilities_show') return { limits: (args as { agent: string }).agent !== 'codex' ? [] : [
      { code: 'tools_disabled', agentId: 'codex', server: 'files', transport: 'stdio', message: 'codex: files is off, because a chat turn cannot ask. Use Workspace Edit.' },
      { code: 'transport_unsupported', agentId: 'codex', server: 'news', transport: 'sse', message: 'codex: no' }
    ] }
    if (command === 'bot_create') return { ...bot, slug: 'new' }
  })
  await act(async () => useApp.setState({ agents }))
  return calls
}
const sent = (calls: Call[], command: string) => calls.filter(([name, args]) => name === command && args.cmd !== 'list').map(([, args]) => args)
const region = (label: string) => document.querySelector(`section[aria-label="${label}"]`)!
const toggle = (label: string) => act(async () => document.querySelector<HTMLElement>(`[role=switch][aria-label="${label}"]`)!.click())

it('changes the skill policy of one bot', async () => {
  const calls = await open()
  expect(document.querySelector<HTMLSelectElement>('[aria-label="Rule for renamed"]')!.value).toBe('off')
  await toggle('Allow docs')
  await toggle('Allow lint')
  await fill('Rule for docs', 'on')
  await fill('Rule for renamed', 'inherit')
  await fill('Skill policy', 'inherit')
  expect(sent(calls, 'bot_skill')).toEqual([
    { cmd: 'policy', input: { bot: 'rev', allow: ['lint', 'builtin:docs'] } },
    { cmd: 'policy', input: { bot: 'rev', allow: [] } },
    { cmd: 'set', input: { bot: 'rev', name: 'builtin:docs', state: 'on' } },
    { cmd: 'set', input: { bot: 'rev', name: '/bots/rev/skills/own/SKILL.md', state: 'inherit' } },
    { cmd: 'policy', input: { bot: 'rev', mode: 'inherit' } }
  ])
})

it('creates, edits and deletes a skill only this bot has, by its folder', async () => {
  const calls = await open()
  await press('New skill for this bot')
  await fill('Name', 'triage')
  await fill('When to use it', 'Use for triage')
  await press('Create')
  await press('Edit renamed')
  await fill('Skill text', 'new text')
  await press('Save')
  await press('Delete renamed')
  await press('Delete')
  expect(sent(calls, 'bot_skill').filter(({ cmd }) => cmd !== 'show')).toEqual([
    { cmd: 'create', input: { bot: 'rev', name: 'triage', description: 'Use for triage' } },
    { cmd: 'save', input: { bot: 'rev', name: 'own', text: 'new text' } },
    { cmd: 'delete', input: { bot: 'rev', name: 'own' } }
  ])
  expect(calls.some(([name]) => /^skill_(create|save|delete)$/.test(name)), 'an app skill was touched').toBe(false)
})

it('names MCP servers and has no place for a secret', async () => {
  const calls = await open()
  await toggle('Use the servers of the app')
  await fill('Rule for news', 'off')
  await fill('Tool calls of files', 'off')
  await press('Forget gone')
  expect(sent(calls, 'bot_mcp')).toEqual([
    { cmd: 'policy', input: { bot: 'rev', mode: 'select' } },
    { cmd: 'set', input: { bot: 'rev', name: 'news', state: 'off' } },
    { cmd: 'set', input: { bot: 'rev', name: 'files', 'allow-tools': 'off' } },
    { cmd: 'set', input: { bot: 'rev', name: 'gone', state: 'inherit', 'allow-tools': 'inherit' } }
  ])
  expect(region('MCP servers').querySelectorAll('input, textarea')).toHaveLength(0)
  expect(calls.some(([name]) => name === 'mcp_put')).toBe(false)
})

it('shows what each agent of the chain takes, and what a fallback would lose', async () => {
  await open()
  const support = region('Agent support')
  expect([...support.querySelectorAll('ul')[0].children].map((row) => row.textContent)).toEqual([
    'Claude CodestdiohttpsseallowTools', 'CodexstdiohttpallowTools', 'Geminitakes no MCP servers from OrcaLite'
  ])
  expect([...support.querySelectorAll('[role=status] li')].map((row) => row.textContent)).toEqual([
    'Codex cannot use news (sse).',
    'Gemini cannot use files (stdio).', 'Gemini cannot use news (sse).'
  ])
})

it('says before a chat which servers are off in it and how to get them back', async () => {
  const calls = await open()
  const limits = [...document.querySelectorAll('[aria-label="Limits in chats of this bot"] li')].map((row) => row.textContent)
  expect(limits).toEqual(['Codex: files is off, because a chat turn cannot ask. Use Workspace Edit.'])
  expect(sent(calls, 'capabilities_show')).toEqual(['claude', 'codex', 'gemini'].map((agent) => ({ agent, bot: 'rev' })))
})

it('gives a new bot its rules, by the name of a server and never its secrets', async () => {
  const calls = await open(<BotsPage />)
  await press('New bot')
  await fill('Name', 'Helper')
  await fill('Skill policy', 'allowlist')
  await toggle('Allow lint')
  await fill('MCP policy', 'select')
  await toggle('Use files')
  await toggle('Use news')
  await toggle('Use news')
  await press('Create')
  const { meta } = sent(calls, 'bot_create')[0] as { meta: object }
  expect(meta).toMatchObject({
    name: 'Helper', skills: { mode: 'allowlist', allow: ['/skills/lint/SKILL.md'] }, mcp: { inherit: false, servers: { files: { enabled: true } } }
  })
  expect(JSON.stringify(meta)).not.toMatch(/hidden-value|token|env|headers|npx/i)
  expect(Object.keys((meta as { mcp: { servers: object } }).mcp.servers)).toEqual(['files'])
})

it('leaves the rules of a bot alone when its details are saved', async () => {
  const calls = await open(<BotsPage />)
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role=tab]')].find((tab) => tab.textContent === 'Details')!.click())
  await fill('What it does', 'Reviews')
  await press('Save')
  const { meta } = sent(calls, 'bot_update')[0] as { meta: object }
  expect(Object.keys(meta)).not.toContain('skills')
  expect(Object.keys(meta)).not.toContain('mcp')
  expect(button('Delete bot')).toBeTruthy()
})

it('knows each transport apart', () => {
  const servers = ['stdio', 'http', 'sse', 'ws'].map((transport) => ({ name: transport, transport, allowTools: false }))
  const lost = (support: Partial<Agent['mcp']>) => mcpGaps(servers, ['x'], [agent('x', 'X', { ...none, ...support })])
  expect(lost({ stdio: true, sse: true })).toEqual(['X cannot use http (http).', 'X cannot use ws (ws).'])
  expect(lost({ http: true })).toEqual(['X cannot use stdio (stdio).', 'X cannot use sse (sse).', 'X cannot use ws (ws).'])
})
