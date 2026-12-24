import { expect, it } from 'vitest'
import { button, mount, press, workspace } from '@/test-fixture'
import { SkillsPage } from './SkillsPage'

it('opts in to MCP tools per server and preserves the global grant on edit', async () => {
  const server = { name: 'local-catalog', command: 'echo', args: [], env: {}, enabled: true, path: '/bin/echo', allowTools: false }
  const calls: [string, unknown][] = []
  await mount(<SkillsPage />, (command, args) => {
    calls.push([command, args])
    if (command === 'mcp_list') return [server]
    if (command === 'mcp_put') server.allowTools = (args as { server: typeof server }).server.allowTools
    if (command === 'project_mcp') return { sha256: 'hash', names: ['repo-catalog'], trusted: true, allowed: [] }
    if (command === 'skill_catalog') return [{ name: 'example', description: 'Long skill summary', path: '/x', source: 'project', enabled: true }]
  })
  expect(document.querySelector('section[aria-label=Project]')?.classList.contains('min-w-0')).toBe(true)
  await press('MCP servers')
  const global = 'Allow tool calls for local-catalog'
  expect(button(global).getAttribute('aria-checked')).toBe('false')
  await press(global)
  expect(button(global).getAttribute('aria-checked')).toBe('true')
  await press('Allow tool calls for repo-catalog')
  expect(calls).toContainEqual(['mcp_project_allow', { workspace, name: 'repo-catalog', allow: true }])
  expect(button('Test / Inspect Tools').className).toContain('w-auto')
  await press('Edit local-catalog')
  await press('Save')
  expect(calls.filter(([method]) => method === 'mcp_put').at(-1)?.[1]).toMatchObject({ server: { allowTools: true } })
})
