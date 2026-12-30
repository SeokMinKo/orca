import { act } from 'react'
import { expect, it } from 'vitest'
import { useApp } from '@/store/app-store'
import { mount } from '@/test-fixture'
import { until } from '@/test-setup'
import { BotsPage } from '../bots/BotsPage'
import { WorkspacePage } from '../workspace/WorkspacePage'

const toggle = () => document.querySelector<HTMLButtonElement>('[data-testid="header-sidecar-toggle"]')

it.each([['worktree', <WorkspacePage />], ['bot', <BotsPage />]])('opens and closes the sidecar from the header of a %s', async (kind, page) => {
  await mount(page, (command) => {
    if (command === 'bots_list') return [{ slug: 'rev', name: 'Reviewer', agentId: 'claude', mode: 'read', soul: '', memory: '', notes: [] }]
    if (['items_list', 'threads_list', 'thread_messages', 'sidecar_list'].includes(command)) return []
  })
  if (kind === 'bot') await act(async () => [...document.querySelectorAll('button')].find((node) => node.textContent?.includes('Reviewer'))!.click())
  await until('the header', toggle)
  const seen = () => [toggle()!.getAttribute('aria-label'), toggle()!.getAttribute('aria-pressed'), toggle()!.querySelector('svg')!.classList.contains('lucide-panel-right-close')]
  expect(document.querySelectorAll('[data-testid="header-sidecar-toggle"]')).toHaveLength(1)
  expect(seen()).toEqual(['사이드카 열기', 'false', false])
  // The shortcut is the one that toggles it everywhere.
  expect(toggle()!.title).toMatch(/^사이드카 열기 \(.+\\\)$/)
  expect(toggle()!.className).toContain('focus-visible:ring')
  await act(async () => toggle()!.click())
  expect(useApp.getState().settings.sidecarOpen).toBe(true)
  await until('the sidecar', () => document.querySelector('aside[aria-label="Sidecar"]'))
  expect(seen()).toEqual(['사이드카 닫기', 'true', true])
  await act(async () => toggle()!.click())
  expect(document.querySelector('aside[aria-label="Sidecar"]')).toBeNull()
  expect(seen()).toEqual(['사이드카 열기', 'false', false])
})
