import { act } from 'react'
import { toast } from 'sonner'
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

it('shows whether an imported bot has full access because of a choice, never because of its folder', async () => {
  const sent: unknown[] = []
  await mount(<ImportBot close={() => undefined} imported={() => undefined} />, (command, args) => {
    if (command !== 'bot_import') return
    const { mode } = args as { mode: string }
    sent.push(mode)
    return { slug: 'rev', name: 'Rev', mode }
  })
  const form = document.querySelector('form')!
  const badge = () => [...form.querySelectorAll('span[title]')].some((node) => node.textContent === 'Full access')
  const ignored = 'Access set in its bot.json is ignored.'
  const told = () => toast.getToasts().map((t) => ('title' in t ? [t.title, t.description] : [])).at(-1)
  await fill('Source folder', '/bots/rev')
  expect([badge(), form.textContent!.includes(ignored)]).toEqual([false, true])

  await fill('Import access mode', 'full')
  expect(badge(), 'shown before the warning was accepted').toBe(false)
  await press('Cancel', [...document.querySelectorAll('[role=dialog]')].at(-1))
  expect(badge()).toBe(false)
  await press('Import copy')
  expect(told()).toEqual(['Imported Rev', 'Access: Read only'])

  await fill('Import access mode', 'full')
  await press('Allow full access')
  expect([badge(), form.textContent!.includes(ignored)]).toEqual([true, false])
  expect(form.textContent).toContain('Also when a schedule or another bot starts it')
  await press('Import copy')
  expect(told()).toEqual(['Imported Rev', 'Access: Full access'])

  await fill('Import access mode', 'edit')
  expect([badge(), form.textContent!.includes(ignored)]).toEqual([false, true])
  expect(sent).toEqual(['read', 'full'])
})

it('suggests models only once the field is used, says they are unchecked, and takes any name', async () => {
  const asked: unknown[] = []
  await mount(<Form saved={() => undefined} />, (command, args) => {
    if (command !== 'models_list') return
    asked.push(args)
    return { models: [{ model: 'opus', source: 'builtin' }], warnings: [] }
  })
  const input = document.querySelector<HTMLInputElement>('[aria-label="Primary model"]')!
  expect(asked).toEqual([])
  await act(async () => input.focus())
  await act(async () => { input.blur(); input.focus() })
  expect(asked).toEqual([{ agent: 'claude', bot: null }])
  expect(document.getElementById(input.getAttribute('list')!)!.querySelector('option')!.value).toBe('opus')
  expect(document.getElementById(input.getAttribute('aria-describedby')!)!.textContent).toContain('not checked with the provider')
  await fill('Primary model', 'my-own-model')
  expect(input.value).toBe('my-own-model')
})
