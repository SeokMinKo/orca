import { expect, it, vi } from 'vitest'
import type { BotMeta } from '@/lib/ipc'
import { fill, mount, options, pickOption, press } from '@/test-fixture'
import { ImportBot } from './Orchestration'
import { useBotForm } from './BotForm'
import { ModePicker } from '../chat/AgentPicker'

const bot: BotMeta = { name: 'Rev', description: '', agentId: 'claude', model: null, effort: null, fallbackModels: [], mode: 'read' }

function Form({ saved }: { saved: (mode: string) => void }) {
  const { meta, fields } = useBotForm(bot)
  return <form aria-label="Bot" onSubmit={(event) => { event.preventDefault(); saved(meta.mode) }}>{fields}<button type="submit">Save</button></form>
}

it('asks before a bot gets full access, and agreeing saves nothing by itself', async () => {
  const saved = vi.fn()
  await mount(<Form saved={saved} />, () => undefined)
  const form = document.querySelector('form')!
  await pickOption('Access', 'Full access')
  await press('Cancel', document.querySelector('[role=dialog]')!)
  expect(form.textContent).not.toContain('Also when a schedule')
  await pickOption('Access', 'Full access')
  await press('Allow full access')
  expect(saved).not.toHaveBeenCalled()
  expect(form.textContent).toContain('Also when a schedule')
  await press('Save')
  expect(saved.mock.calls).toEqual([['full']])
})

it('offers no full access where the choice would become a default', async () => {
  await mount(<ModePicker value="read" onChange={() => undefined} offerFull={false} />, () => undefined)
  expect((await options('Access')).map((node) => node.textContent)).toHaveLength(3)
  expect(document.body.textContent).not.toContain('Full access')
})

it('imports a bot with full access only after the warning', async () => {
  const modes: unknown[] = []
  await mount(<ImportBot close={() => undefined} imported={() => undefined} />, (command, args) => {
    if (command !== 'bot_import') return
    modes.push((args as { mode: string }).mode)
    return { slug: 'rev' }
  })
  await fill('Source folder', '/bots/rev')
  await fill('Import access mode', 'full')
  await press('Cancel', [...document.querySelectorAll('[role=dialog]')].at(-1))
  await press('Import copy')
  await fill('Import access mode', 'full')
  await press('Allow full access')
  expect(modes).toEqual(['read'])
  await press('Import copy')
  expect(modes).toEqual(['read', 'full'])
})
