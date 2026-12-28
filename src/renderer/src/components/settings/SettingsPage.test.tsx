import { act } from 'react'
import { expect, it } from 'vitest'
import { useApp } from '@/store/app-store'
import { mount } from '@/test-fixture'
import { SettingsPage } from './SettingsPage'

it('names every agent that may run the verification commands', async () => {
  await mount(<SettingsPage />, (command) => (command === 'workspace_verify_bash' ? true : undefined))
  await act(async () => useApp.setState({ settingsSection: 'agents' }))
  expect(document.body.textContent).toContain('Claude and OpenCode can run common tests')
})
