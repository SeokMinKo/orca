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
  const observed = []
  let renderStep = 0
  let clock = 0
  let draft = ''
  let request = 0
  const randomUUID = () => 'caller-request-' + ++request
  const crypto = { randomUUID }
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
    row.dataset.waitingRequest = 'qa-' + text.slice(8, 9)
    const rect = { x: 1, y: 1, width: 40, height: 20 }
    row.getBoundingClientRect = steer.getBoundingClientRect = () => rect
    row.append(label, steer)
    queue.append(row)
  }
  send.form.addEventListener('submit', event => {
    event.preventDefault()
    crypto.randomUUID()
    add(textarea.value)
  })
  textarea.addEventListener('keydown', (event) => {
    if (event.shiftKey || event.isComposing) return
    if (draft === 'Item577-A') {
      attempts.push([agent.textContent, textarea.value, send.disabled])
      if (agent.textContent !== 'Codex' || textarea.value !== draft || send.disabled) return
      reply.textContent = 'Item577 fixture active'
      send.setAttribute('aria-label', 'Add to waiting requests')
      send.type = 'submit'
    } else if (textarea.value === 'Item577-E') {
      queue.replaceChildren()
      reply.textContent = 'Item577 fixture answer D'
    } else {
      add(textarea.value)
    }
    crypto.randomUUID()
    event.preventDefault()
  })
  queue.getBoundingClientRect = () => ({ x: 0, y: 0, width: 100, height: 100 })
  window.__TAURI_INTERNALS__ = { invoke: async (name, input) => {
    logs.push([name, input])
    if (input.event === 'qa_chat_waiting_visible') window.__qaShotDone = 30
    if (input.event === 'qa_chat_observed_input') observed.push(...input.data.inputs)
  } }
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
      window, document, crypto, queueMicrotask, HTMLTextAreaElement: window.HTMLTextAreaElement, Event: window.Event,
      KeyboardEvent: window.KeyboardEvent, CompositionEvent: window.CompositionEvent,
      innerWidth: 1360, innerHeight: 860, Date: { now: () => clock }, setTimeout: step
    })
    await run(30)
    assert.equal(crypto.randomUUID, randomUUID)
    assert.deepEqual(attempts, [['Codex', 'Item577-A', false]])
    assert.equal(logs.filter(([, record]) => record.event === 'qa_chat_steer_done').length, 1,
      JSON.stringify({ missing: logs.filter(([, record]) => record.event === 'qa_missing'), waiting: queue.textContent }))
    assert.equal(logs.filter(([, record]) => record.event === 'qa_chat_waiting_visible').length, 1)
    assert.deepEqual(observed.map(e => [e.label, e.type, e.key, e.ctrl, e.shift, e.composing, e.target]), [
      ['A', 'keydown', 'Enter', true, false, false, 'composer'],
      ['B', 'keydown', 'Enter', false, true, false, 'composer'],
      ['B', 'keydown', 'Enter', true, false, true, 'composer'],
      ['B', 'click', null, false, false, false, 'queue-send'],
      ['B', 'submit', null, false, false, false, 'queue-form'],
      ['C', 'keydown', 'Enter', false, false, false, 'composer'],
      ['D', 'keydown', 'Enter', false, false, false, 'composer'],
      ['C', 'click', null, false, false, false, 'waiting-steer'],
      ['E', 'keydown', 'Enter', true, false, false, 'composer'],
    ])
    assert.equal(observed[7].requestId, 'qa-C')
    assert.deepEqual(JSON.parse(JSON.stringify(observed.map(e => e.generatedIds))), [
      ['caller-request-1'], [], [], [], ['caller-request-2'], ['caller-request-3'], ['caller-request-4'], [], ['caller-request-5']
    ])
    assert.equal(logs.filter(([name, record]) => name === 'ui_ready' && record.painted).length, 1)
  } finally {
    window.close()
  }
})
