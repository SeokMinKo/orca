import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { takeWarnings } from './test-setup'

it('notices two siblings with one key', () => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const root = createRoot(document.createElement('div'))
  act(() => root.render([<p key="news">a</p>, <p key="news">b</p>]))
  act(() => root.unmount())
  expect(takeWarnings().join()).toContain('two children with the same key')
})
