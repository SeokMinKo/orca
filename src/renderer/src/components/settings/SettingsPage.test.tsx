import { act } from 'react'
import { expect, it } from 'vitest'
import type { Agent, AgentSettings } from '@/lib/ipc'
import { useApp } from '@/store/app-store'
import { fill, mount, press } from '@/test-fixture'
import { shows } from '@/test-setup'
import { SettingsPage } from './SettingsPage'

it('names every agent that may run the verification commands', async () => {
  await mount(<SettingsPage />, (command) => (command === 'workspace_verify_bash' ? true : undefined))
  await act(async () => useApp.setState({ settingsSection: 'agents' }))
  expect(document.body.textContent).toContain('Claude and OpenCode can run common tests')
})

it('reloads agent defaults immediately after adding or removing a custom agent', async () => {
  let agents: Agent[] = [
    { id: 'claude', name: 'Claude Code', command: 'claude', args: [], path: '/bin/claude', version: '1', custom: false, mcp: { stdio: true, http: true, sse: true, allowTools: true } }
  ]
  let defaults: AgentSettings[] = [
    { agentId: 'claude', name: 'Claude Code', custom: false, supportsEffort: true, supportedEfforts: [{ value: 'high', description: 'high' }], modelArgument: '--model', effortArgument: '--effort', model: null, effort: null }
  ]
  let settingsLoads = 0

  await mount(<SettingsPage />, (command, raw) => {
    const args = raw as Record<string, unknown>
    if (command === 'workspace_verify_bash') return true
    if (command === 'agents_list') return agents
    if (command === 'agent_settings_list') {
      settingsLoads += 1
      return defaults
    }
    if (command === 'models_list') return { models: [], warnings: [] }
    if (command === 'custom_agent_add') {
      agents = [...agents, { id: 'custom-echo', name: args.name as string, command: args.command as string, args: [], path: '/bin/cat', version: null, custom: true, mcp: { stdio: false, http: false, sse: false, allowTools: false } }]
      defaults = [...defaults, { agentId: 'custom-echo', name: args.name as string, custom: true, supportsEffort: false, supportedEfforts: [], modelArgument: '--model', effortArgument: null, model: null, effort: null }]
      return 'custom-echo'
    }
    if (command === 'custom_agent_delete') {
      agents = agents.filter((a) => a.id !== args.id)
      defaults = defaults.filter((d) => d.agentId !== args.id)
      return
    }
  })

  await act(async () => useApp.setState({ settingsSection: 'agents' }))
  await shows('Model and effort')
  const beforeAdd = settingsLoads

  await press('Add your own')
  await fill('Name', 'Echo CLI')
  await fill('Command', '/bin/cat')
  await press('Add')
  expect(settingsLoads).toBeGreaterThan(beforeAdd)
  await shows('Echo CLI')

  const beforeDelete = settingsLoads
  await press('Remove Echo CLI')
  expect(settingsLoads).toBeGreaterThan(beforeDelete)
})
