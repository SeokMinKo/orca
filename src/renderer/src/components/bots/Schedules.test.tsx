import { expect, it } from 'vitest'
import type { Bot } from '@/lib/ipc'
import { button, fill, mount, press } from '@/test-fixture'
import { shows } from '@/test-setup'
import { Schedules } from './Schedules'

const bot = { slug: 'rev', name: 'Reviewer', agentId: 'claude', mode: 'read' } as unknown as Bot

function cronInput(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Cron expression"]')
  if (!input) throw new Error('Missing Cron expression input')
  return input
}

it('builds interval, daily, weekly, and monthly schedules visually and syncs bidirectionally with Advanced Cron', async () => {
  const created: unknown[] = []
  await mount(<Schedules bots={[bot]} />, (cmd, args) => {
    if (cmd === 'automation_action') {
      const { action, input } = args as { action: string; input: unknown }
      if (action === 'create') created.push(input)
      return []
    }
  })

  await fill('Schedule', 'cron')
  // Default visual mode opens with 0 9 * * 1-5 -> 매주 월~금 오전 9:00 실행 (로컬 시간)
  await shows('매주 월~금 오전 9:00 실행 (로컬 시간)')
  await shows('다음 3회 실행 예정 (로컬 시간)')
  expect(document.querySelectorAll('[aria-label="스케줄 미리보기"] ol li')).toHaveLength(3)

  // Interval presets & custom numeric input
  await press('간격 반복')
  await press('30분')
  await shows('30분마다 실행 (로컬 시간)')
  await press('1시간')
  await shows('매시간 정각 실행 (로컬 시간)')
  await press('3시간')
  await shows('3시간마다 정각 실행 (로컬 시간)')
  await fill('반복 간격', '4')
  await shows('4시간마다 정각 실행 (로컬 시간)')

  // Daily mode
  await press('매일')
  await fill('실행 시', '17')
  await fill('실행 분', '45')
  await shows('매일 오후 5:45 실행 (로컬 시간)')

  // Weekly shortcuts & individual weekday toggle chips
  await press('매주')
  await press('주말')
  await shows('매주 토·일 오후 5:45 실행 (로컬 시간)')
  await press('수')
  await shows('매주 수·토·일 오후 5:45 실행 (로컬 시간)')
  await press('평일(월~금)')
  await shows('매주 월~금 오후 5:45 실행 (로컬 시간)')

  // Monthly mode + 29~31 guidance note
  await press('매월')
  await fill('실행 일', '31')
  await shows('매월 31일 오후 5:45 실행 (로컬 시간)')
  await shows('29~31일은 해당 날짜가 없는 짧은 달에는 건너뜁니다.')

  // Switch to Advanced Cron -> exact generated expression shown, and editing syncs back to Visual
  await press('고급 (직접 Cron)')
  expect(cronInput().value).toBe('45 17 31 * *')
  await fill('Cron expression', '*/15 * * * *')
  await shows('15분마다 실행 (로컬 시간)')
  await press('쉬운 설정')
  expect(button('15분').getAttribute('aria-pressed')).toBe('true')

  // Save payload sends exact cron string
  await fill('Name', 'Quarter-hour check')
  await fill('Prompt', 'Inspect status')
  await press('Create automation')
  expect(created).toEqual([
    expect.objectContaining({
      name: 'Quarter-hour check',
      bot: 'rev',
      prompt: 'Inspect status',
      cron: '*/15 * * * *'
    })
  ])
})

it('preserves complex non-visual Cron losslessly across Easy/Advanced mode toggles and edit roundtrips', async () => {
  const complex = '5,10 8-10/2 * * *'
  const job = {
    id: 12,
    name: 'Morning burst',
    bot: 'rev',
    prompt: 'Check build',
    command: [],
    cron: complex,
    nextRunAt: new Date(2026, 11, 25, 8, 5).getTime(),
    enabled: true,
    debounceMs: 1000,
    concurrency: 1,
    approved: true
  }
  const edits: unknown[] = []
  await mount(<Schedules bots={[bot]} />, (cmd, args) => {
    if (cmd === 'automation_action') return (args as { action: string }).action === 'list' ? [job] : []
    if (cmd === 'automation_show') return job
    if (cmd === 'automation_edit') {
      edits.push(args)
      return job
    }
  })

  // List card shows natural-language summary and raw cron badge with tooltip
  await shows('매일 8·10시 5·10분 실행 (로컬 시간)')
  const badge = document.querySelector(`[title="${complex}"]`)
  expect(badge?.textContent).toBe(complex)

  // Editing opens directly in Advanced mode without corrupting the complex cron
  await press('Edit')
  expect(cronInput().value).toBe(complex)
  await shows('고급 Cron 식 · 원본 유지')

  // Toggling to Easy and back to Advanced never overwrites the complex cron
  await press('쉬운 설정')
  await shows('그대로 유지되고 있습니다')
  await press('고급 (직접 Cron)')
  expect(cronInput().value).toBe(complex)

  // Saving an unrelated name change does not overwrite cron
  await fill('Name', 'Morning burst v2')
  await press('Save changes')
  expect(edits).toEqual([
    {
      id: 12,
      patch: expect.objectContaining({ name: 'Morning burst v2' })
    }
  ])
  expect((edits[0] as { patch: Record<string, unknown> }).patch.cron).toBeUndefined()
})

it('blocks saving with a friendly inline error for impossible or invalid Cron expressions', async () => {
  const created: unknown[] = []
  await mount(<Schedules bots={[bot]} />, (cmd, args) => {
    if (cmd === 'automation_action') {
      if ((args as { action: string }).action === 'create') created.push(args)
      return []
    }
  })

  await fill('Schedule', 'cron')
  await fill('Prompt', 'Run job')
  await press('고급 (직접 Cron)')

  for (const [bad, expectedText] of [
    ['0 0 30 2 *', '불가능한 스케줄'],
    ['0 0 31 4 *', '불가능한 스케줄'],
    ['60 * * * *', '0~59'],
    ['0 25 * * *', '0~23'],
    ['* * * *', '5개 필드']
  ]) {
    await fill('Cron expression', bad)
    await shows(expectedText)
    expect(document.querySelector('[role=alert]')?.textContent).toContain(expectedText)
    expect(button('Create automation').disabled).toBe(true)
  }

  // Recovering to a valid schedule re-enables save
  await fill('Cron expression', '0 9 * * 1-5')
  await shows('매주 월~금 오전 9:00 실행 (로컬 시간)')
  expect(button('Create automation').disabled).toBe(false)
  expect(created).toEqual([])
})

it('displays natural-language summary, next run time, and raw Cron badge in schedule list cards and Details', async () => {
  const nextRun = new Date(2026, 11, 25, 9, 0)
  const job = {
    id: 21,
    name: 'Daily review',
    bot: 'rev',
    prompt: 'Review diffs',
    command: [],
    cron: '0 9 * * 1-5',
    nextRunAt: nextRun.getTime(),
    enabled: true,
    debounceMs: 1000,
    concurrency: 1,
    approved: true
  }
  await mount(<Schedules bots={[bot]} />, (cmd, args) => {
    if (cmd === 'automation_action') return (args as { action: string }).action === 'list' ? [job] : []
    if (cmd === 'automation_show') return job
  })

  await shows('Daily review')
  await shows('매주 월~금 오전 9:00 실행 (로컬 시간)')
  await shows('다음 실행: 2026.12.25 (금) 오전 9:00')
  const badge = document.querySelector('[title="0 9 * * 1-5"]')
  expect(badge?.textContent).toBe('0 9 * * 1-5')

  await press('Details')
  await shows('Review diffs')
  expect(document.querySelectorAll('[title="0 9 * * 1-5"]').length).toBeGreaterThanOrEqual(2)
})
