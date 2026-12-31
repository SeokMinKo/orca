import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { JSDOM } from 'jsdom'

const { it } = process.env.VITEST ? await import('vitest') : createRequire(import.meta.url)('node:test')
const scene = readFileSync('scripts/qa-scenes.js', 'utf8')

for (const scenario of ['worktree', 'open sidebar', 'late sidebar', 'missing sidebar']) it('waits for the Codex composer and the exact chat in ' + scenario, async () => {
  const withSidebar = scenario !== 'worktree'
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
  let composerStep = null
  let clock = 0
  let draft = ''
  let request = 0
  let chatGroups
  let mountAutoExpanded
  const disclosures = []
  if (withSidebar) {
    chatGroups = document.createElement('aside')
    let active = 2
    const drafts = new Map()
    for (const [suffix, ids] of [['A', [2, 1, 3]], ['B', [4, 5, 6]]]) {
      const list = document.createElement('section')
      list.setAttribute('role', 'group')
      const name = 'Steer QA ' + suffix + ' chats'
      list.setAttribute('aria-label', name)
      for (const id of ids) {
        const button = document.createElement('button')
        button.dataset.botChatId = id
        button.textContent = 'Same title#' + id
        button.setAttribute('aria-label', 'Same title (chat ' + id + ')')
        button.addEventListener('click', () => {
          drafts.set(active, textarea.value)
          chatGroups.querySelector('[aria-current]')?.removeAttribute('aria-current')
          active = id
          button.setAttribute('aria-current', 'true')
          textarea.value = draft = drafts.get(active) ?? ''
          if (active === 1) send.form.append(queue)
          else queue.remove()
        })
        list.append(button)
      }
      if (scenario === 'open sidebar') {
        chatGroups.append(list)
      } else if (suffix === 'A') {
        if (scenario === 'late sidebar') {
          mountAutoExpanded = () => chatGroups.prepend(list)
        } else {
          const other = document.createElement('button')
          other.setAttribute('aria-label', 'Show ' + name + ' archive')
          other.setAttribute('aria-expanded', 'false')
          other.addEventListener('click', () => disclosures.push('unrelated archive'))
          chatGroups.append(other)
        }
      } else {
        const show = document.createElement('button')
        show.setAttribute('aria-label', 'Show ' + name)
        show.setAttribute('aria-expanded', 'false')
        show.addEventListener('click', () => {
          disclosures.push(name)
          queueMicrotask(() => show.replaceWith(list))
        })
        chatGroups.append(show)
      }
    }
    document.body.append(chatGroups)
  }
  const randomUUID = () => 'caller-request-' + ++request
  const crypto = { randomUUID }
  Object.defineProperty(document.body, 'innerText', { get: () => document.body.textContent })
  textarea.addEventListener('input', () => {
    draft = textarea.value
    if (draft === 'Item577-A' && composerStep === null) {
      composerStep = 0
      textarea.value = ''
    }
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
    if (withSidebar) textarea.value = draft = ''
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
      if (chatGroups) {
        const older = chatGroups.querySelector('[data-bot-chat-id="2"]')
        older.parentElement.insertBefore(older, chatGroups.querySelector('[data-bot-chat-id="3"]'))
      }
    } else {
      add(textarea.value)
    }
    crypto.randomUUID()
    if (withSidebar) textarea.value = draft = ''
    event.preventDefault()
  })
  queue.getBoundingClientRect = () => ({ x: 0, y: 0, width: 100, height: 100 })
  window.__TAURI_INTERNALS__ = { invoke: async (name, input) => {
    logs.push([name, input])
    if (name === 'bots_list') return withSidebar ? [{ slug: 'steer-qa-a' }, { slug: 'steer-qa-b' }] : []
    if (input.event === 'qa_chat_waiting_visible') window.__qaShotDone = 30
    if (input.event === 'qa_chat_observed_input') observed.push(...input.data.inputs)
  } }
  const step = (resume, ms) => {
    clock += ms
    if (clock === 120) mountAutoExpanded?.()
    if (composerStep !== null) {
      composerStep++
      if (composerStep === 1) agent.textContent = 'Codex'
      if (composerStep === 2) textarea.value = draft
      if (composerStep === 3) send.disabled = false
    }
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
    const errors = logs.filter(([, record]) => record.event === 'qa_missing').map(([, record]) => record.data.error)
    if (scenario === 'missing sidebar') {
      assert.equal(errors.length, 1)
      assert.match(errors[0], /^Error: Missing .*Steer QA A chats/)
      assert.ok(clock >= 12000 && clock <= 12060, 'missing group exceeded the readiness deadline')
      assert.deepEqual(disclosures, [])
      assert.deepEqual(attempts, [])
      assert.equal(logs.some(([name]) => name === 'ui_ready'), false)
      return
    }
    assert.deepEqual(errors, [])
    assert.deepEqual(attempts, [['Codex', 'Item577-A', false]])
    assert.equal(logs.filter(([, record]) => record.event === 'qa_chat_steer_done').length, 1,
      JSON.stringify({ missing: logs.filter(([, record]) => record.event === 'qa_missing'), waiting: queue.textContent }))
    assert.deepEqual(disclosures, scenario === 'late sidebar' ? ['Steer QA B chats'] : [])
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
    if (withSidebar) {
      const reports = logs.filter(([, record]) => record.event === 'qa_chat_sidebar')
      assert.deepEqual(JSON.parse(JSON.stringify(reports.map(([, record]) => record.data))), [
        { active: 1, sameBot: 2, otherBot: 4, before: [2, 1, 3], after: [1, 2, 3], otherOrder: [4, 5, 6] }
      ])
    }
    assert.equal(logs.filter(([name, record]) => name === 'ui_ready' && record.painted).length, 1)
  } finally {
    window.close()
  }
})
