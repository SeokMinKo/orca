import { emit } from '@tauri-apps/api/event'
import { act } from 'react'
import { expect, it } from 'vitest'
import { fill, mount, press, workspace } from '@/test-fixture'
import { shows } from '@/test-setup'
import { useApp } from '@/store/app-store'
import { SkillsPage } from './SkillsPage'

const own = { name: 'own', description: 'd', path: 'C:\\data\\bots\\rev\\skills\\folder\\SKILL.md', content: 'old', source: 'bot', enabled: true, assets: [] }
const project = { name: 'ship', description: 'd', path: '/w/bot/skills/ship/SKILL.md', content: '', source: 'project', enabled: true, assets: [] }

it('reads, edits and switches the skills of a bot in its own workspace, not in the open worktree', async () => {
  const calls: [string, Record<string, unknown>][] = []
  await mount(<SkillsPage />, (command, args) => {
    calls.push([command, args as Record<string, unknown>])
    if (command === 'skill_catalog') return (args as { bot?: string }).bot ? [own, project] : []
    if (command === 'bots_list') return [{ slug: 'rev', name: 'Reviewer', workspace: '/w/bot' }]
    if (command === 'shared_skills_enabled') return true
  })
  const of = (command: string) => calls.filter(([name]) => name === command).map(([, args]) => args)
  expect(of('skill_catalog')).toEqual([{ workspace }])
  calls.length = 0
  await fill('Apply skill changes to', 'bot:rev')
  expect(of('skill_catalog')).toEqual([{ bot: 'rev' }])
  expect(document.querySelector('section[aria-label=Project] p')!.textContent).toBe('/w/bot')
  expect(document.body.textContent).not.toContain(workspace)
  await act(async () => document.querySelector<HTMLElement>('[role=switch][aria-label="Use ship"]')!.click())
  expect(of('skill_set_enabled')).toEqual([{ bot: 'rev', path: project.path, enabled: false }])
  await act(async () => [...document.querySelectorAll<HTMLElement>('section[aria-label=Bot] button')][0].click())
  await fill('Skill text', 'new')
  await press('Save')
  await press('New skill')
  await fill('Name', 'triage')
  await fill('When to use it', 'x')
  await press('Create')
  await press('Delete own')
  await press('Delete')
  expect(of('bot_skill')).toEqual([
    { cmd: 'save', input: { bot: 'rev', name: 'folder', text: 'new' } },
    { cmd: 'create', input: { bot: 'rev', name: 'triage', description: 'x' } },
    { cmd: 'delete', input: { bot: 'rev', name: 'folder' } }
  ])
  expect(calls.some(([name]) => /^skill_(create|save|delete)$/.test(name)), 'an app skill was touched').toBe(false)
})

it('names every agent that follows the tool permissions of a server', async () => {
  await mount(<SkillsPage />, (command) => (command === 'mcp_list' ? [] : undefined))
  await act(async () => useApp.setState({ skillsSection: 'mcp' }))
  expect(document.body.textContent).toMatch(/without a prompt in Claude, Codex or OpenCode Workspace Edit\. Tool access is off by default/)
})

it('lists, renames and deletes what was recorded in the browser', async () => {
  const skill = (id: string, readonly: boolean) => ({ id, name: 'login', displayName: '로그인', description: 'Signs in', source: 'browser_action', readonly, enabled: true })
  const calls: [string, unknown][] = []
  await mount(<SkillsPage />, (command, args) => {
    calls.push([command, args])
    if (command === 'skill_catalog') return []
    if (command === 'skill_registry_list') return [skill('user:1', false), { ...skill('md:1', true), displayName: 'A file' }]
  })
  const group = document.querySelector<HTMLElement>('section[aria-label=Browser]')!
  expect(group.querySelectorAll('li')).toHaveLength(1)
  await press('Rename 로그인')
  await fill('Skill title', '사내 로그인')
  await press('Rename')
  await press('Delete 로그인')
  await press('Delete')
  expect(calls.filter(([name]) => name.startsWith('user_skill_'))).toEqual([
    ['user_skill_rename', { id: 'user:1', displayName: '사내 로그인', name: 'login' }], ['user_skill_delete', { id: 'user:1' }]
  ])
})

it('reloads browser action skills immediately when browser:actions-changed fires', async () => {
  let recorded = [
    { id: 'ba-1', name: 'old-flow', displayName: '이전 플로우', description: 'Old', source: 'browser_action', readonly: false, enabled: true }
  ]
  await mount(<SkillsPage />, (command) => {
    if (command === 'skill_catalog') return []
    if (command === 'skill_registry_list') return recorded
  })
  await shows('이전 플로우')
  recorded = [
    { id: 'ba-1', name: 'new-flow', displayName: '변경된 플로우', description: 'New', source: 'browser_action', readonly: false, enabled: true }
  ]
  await act(async () => emit('browser:actions-changed', { actionId: 'act-1' }))
  await shows('변경된 플로우')
  expect(document.querySelector('section[aria-label=Browser]')?.textContent).toContain('@new-flow')
})
