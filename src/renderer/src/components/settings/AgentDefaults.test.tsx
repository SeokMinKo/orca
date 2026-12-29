import { act } from 'react'
import { expect, it } from 'vitest'
import type { AgentSettings, BotMeta } from '@/lib/ipc'
import { useApp } from '@/store/app-store'
import { fill, mount, press } from '@/test-fixture'
import { until } from '@/test-setup'
import { useBotForm } from '../bots/BotForm'
import { SettingsPage } from './SettingsPage'

const agent = (agentId: string, name: string, efforts: string[]) => ({
  agentId, name, custom: false, supportsEffort: efforts.length > 0, supportedEfforts: efforts.map((value) => ({ value, description: '' })),
  modelArgument: '--model', effortArgument: efforts.length ? '--effort' : null, model: null, effort: null
}) as AgentSettings
const known = () => [
  agent('claude', 'Claude Code', ['low', 'medium', 'high', 'max']), agent('codex', 'Codex', ['none', 'low', 'high', 'xhigh']),
  agent('opencode', 'OpenCode', ['low', 'high']), agent('gemini', 'Gemini CLI', [])
]
const select = (label: string) => document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!
const offered = (label: string) => [...select(label).options].map((option) => option.textContent)

it('gives every agent its own models and efforts, saves them and shows what the core refuses', async () => {
  let saved = known()
  const answer = (command: string, raw: unknown): unknown => {
    const args = raw as { agent: string; model: string | null; effort: AgentSettings['effort'] }
    if (command === 'agent_settings_list') return saved
    if (command === 'models_list') return { models: [{ model: args.agent + '-one', source: 'builtin' }], warnings: [] }
    if (command === 'agent_defaults_set') {
      if (args.model?.startsWith('-')) throw new Error(`"${args.model}" is not a model name`)
      saved = saved.map((one) => (one.agentId === args.agent ? { ...one, model: args.model, effort: args.effort } : one))
      return args
    }
  }
  const show = async () => {
    await mount(<SettingsPage />, answer)
    await act(async () => useApp.setState({ settingsSection: 'agents' }))
    await until('agents', () => !!select('Codex effort'))
  }
  await show()
  expect(offered('Claude Code effort')).toEqual(['기본값', 'low', 'medium', 'high', 'max'])
  expect(offered('Codex effort')).toEqual(['기본값', 'none', 'low', 'high', 'xhigh'])
  expect(offered('OpenCode effort')).toEqual(['기본값', 'low', 'high'])
  expect([offered('Gemini CLI effort'), select('Gemini CLI effort').disabled]).toEqual([['미지원 (기본값)'], true])
  expect(offered('Codex model')).toEqual(['기본값 (프로바이더 기본)', 'codex-one', '직접 입력…'])
  await fill('Codex model', 'codex-one')
  await fill('Codex effort', 'xhigh')
  expect(saved.find(({ agentId }) => agentId === 'codex')).toMatchObject({ model: 'codex-one', effort: 'xhigh' })
  await fill('Gemini CLI model', ' custom')
  await fill('Gemini CLI custom model', '--evil')
  await press('Apply')
  expect(document.querySelector('[role=alert]')!.textContent).toBe('"--evil" is not a model name')
  await fill('Gemini CLI custom model', 'gemini-x')
  await press('Apply')
  expect([document.querySelector('[role=alert]'), select('Gemini CLI model').value]).toEqual([null, 'gemini-x'])
  // As after a restart: only what was saved is left.
  document.body.replaceChildren()
  await show()
  expect([select('Codex model').value, select('Codex effort').value, select('Gemini CLI model').value]).toEqual(['codex-one', 'xhigh', 'gemini-x'])
})

it('offers a bot only the efforts of its provider, also for its fallbacks', async () => {
  const bot: BotMeta = { name: 'Rev', description: '', agentId: 'claude', model: null, effort: 'max', mode: 'read',
    fallbackModels: [{ agentId: 'codex', model: null, effort: 'xhigh' }, { agentId: 'gemini', model: null, effort: null }] }
  let meta = bot
  function Form() {
    const form = useBotForm(bot)
    meta = form.meta
    return <form>{form.fields}</form>
  }
  await mount(<Form />, (command) => (command === 'agent_settings_list' ? known() : undefined))
  expect(select('Primary effort').value).toBe('max')
  expect(offered('Fallback 1 effort')).toEqual(['기본값', 'none', 'low', 'high', 'xhigh'])
  expect([offered('Fallback 2 effort'), select('Fallback 2 effort').disabled]).toEqual([['미지원 (기본값)'], true])
  await fill('Primary effort', '')
  await fill('Fallback 1 effort', 'low')
  expect([meta.effort, meta.fallbackModels?.[0].effort]).toEqual([null, 'low'])
})
