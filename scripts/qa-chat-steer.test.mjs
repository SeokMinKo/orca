import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { JSDOM } from 'jsdom'

const { it } = process.env.VITEST ? await import('vitest') : createRequire(import.meta.url)('node:test')
const scene = readFileSync('scripts/qa-scenes.js', 'utf8')

it('waits for the Codex choice, committed draft and enabled Send before submitting A once', async () => {
  const dom = new JSDOM('<form><button type="button" aria-label="Agent">Choose an agent</button><textarea aria-label="Message"></textarea><button type="button" aria-label="Send" disabled></button><ol aria-label="Waiting requests"></ol></form><p id="reply"></p>')
  const { window } = dom
  const { document } = window
  const textarea = document.querySelector('textarea')
  const send = document.querySelector('[aria-label=Send]')
  const agent = document.querySelector('[aria-label=Agent]')
  const queue = document.querySelector('ol')
  const reply = document.querySelector('#reply')
  const logs = []
  const attempts = []
  let renderStep = 0
  let clock = 0
  let draft = ''
  Object.defineProperty(document.body, 'innerText', { get: () => document.body.textContent })
  textarea.addEventListener('input', () => {
    draft = textarea.value
    if (draft === 'Item577-A' && renderStep < 3) textarea.value = ''
  })
  const add = (text) => {
    const row = document.createElement('li')
    const label = document.createElement('p')
    label.textContent = text
    const steer = document.createElement('button')
    steer.type = 'button'
    steer.textContent = 'Steer'
    steer.addEventListener('click', () => row.remove())
    row.append(label, steer)
    queue.append(row)
  }
  send.addEventListener('click', () => add(textarea.value))
  textarea.addEventListener('keydown', (event) => {
    if (event.shiftKey || event.isComposing) return
    if (draft === 'Item577-A') {
      attempts.push([agent.textContent, textarea.value, send.disabled])
      if (agent.textContent !== 'Codex' || textarea.value !== draft || send.disabled) return
      reply.textContent = 'Item577 fixture active'
      send.setAttribute('aria-label', 'Add to waiting requests')
    } else if (textarea.value === 'Item577-E') {
      queue.replaceChildren()
      reply.textContent = 'Item577 fixture answer D'
    } else {
      add(textarea.value)
    }
    event.preventDefault()
  })
  window.__TAURI_INTERNALS__ = { invoke: async (name, input) => logs.push([name, input]) }
  const step = (resume, ms) => {
    clock += ms
    renderStep++
    if (renderStep === 1) agent.textContent = 'Codex'
    if (renderStep === 2) textarea.value = draft
    if (renderStep === 3) send.disabled = false
    resume()
  }
  try {
    const run = runInNewContext(scene, {
      window, document, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event,
      KeyboardEvent: window.KeyboardEvent, CompositionEvent: window.CompositionEvent,
      innerWidth: 1360, innerHeight: 860, Date: { now: () => clock }, setTimeout: step
    })
    await run(30)
    assert.deepEqual(attempts, [['Codex', 'Item577-A', false]])
    assert.equal(logs.filter(([, record]) => record.event === 'qa_chat_steer_done').length, 1)
    assert.equal(logs.filter(([name, record]) => name === 'ui_ready' && record.painted).length, 1)
  } finally {
    window.close()
  }
})
