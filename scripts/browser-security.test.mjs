import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'

const { test } = process.env.VITEST ? await import('vitest') : createRequire(import.meta.url)('node:test')
const login = readFileSync('crates/orca-lite-core/src/browser_login.js', 'utf8')
const dom = readFileSync('src-tauri/src/browser_dom.js', 'utf8')
const origin = 'https://example.com'
const form = '<form method="post"><input type="email"><input type="password"><button>Go</button></form>'
function page(html) {
  const { window } = new JSDOM(html, { url: origin, runScripts: 'outside-only' })
  window.HTMLElement.prototype.getClientRects = function () { return this.hidden ? [] : [{}] }
  return window
}

test('preflight stops on ambiguous, cross-origin, challenge and hidden forms', () => {
  for (const [html, reason] of [
    [form + form, 'login_form_ambiguous_or_missing'],
    ['<input type="password" hidden>', 'login_form_ambiguous_or_missing'],
    ['<iframe src="https://example.org"></iframe>', 'login_form_ambiguous_or_missing'],
    [form.replace('<form ', '<form action="https://example.org" '), 'frame_or_origin_mismatch'],
    [form.replace('<button>', '<button formaction="https://example.org">'), 'frame_or_origin_mismatch'],
    [form + '<input required autocomplete="one-time-code">', 'two_factor_detected'],
    ['<label>인증번호<input></label>', 'two_factor_detected'],
    ['<h2>Two-factor authentication</h2>', 'two_factor_detected'],
    [form + '<iframe src="/recaptcha"></iframe>', 'captcha_detected'],
    [form + '<div class="cf-turnstile"></div>', 'captcha_detected'],
    [form + '<p>Verify you are human</p>', 'captcha_detected']
  ]) {
    const w = page(html)
    assert.equal(w.eval(login)({ origin }), reason, html)
    w.close()
  }
})

test('blind submission rechecks origin and form before using the secret and returns a fixed status', () => {
  const w = page(form)
  const run = w.eval(login)
  const meta = { origin, username: 'alice@example.com' }
  const password = w.document.querySelector('[type=password]')
  assert.equal(run(meta), 'ready')
  assert.equal(run({ ...meta, origin: 'https://' + 'a.example.com' }, () => 'marker'), 'frame_or_origin_mismatch')
  assert.equal(password.value, '')
  let submitted
  w.document.querySelector('form').addEventListener('submit', e => {
    e.preventDefault()
    submitted = [e.target.elements[0].value, password.value]
  })
  assert.equal(run(meta, () => 'marker'), 'submitted')
  assert.deepEqual(submitted, ['alice@example.com', 'marker'])
  assert.equal(password.value, '')
  w.close()
})

test('a native GET never submits credentials and invalid controls do not count as submission', () => {
  const w = page(form.replace('method="post"', 'method="get"'))
  const run = w.eval(login)
  assert.equal(run({ origin, username: 'alice@example.com' }, () => 'marker'), 'login_form_ambiguous_or_missing')
  assert.equal(run({ origin, username: 'invalid' }, () => 'marker'), 'login_form_ambiguous_or_missing')
  assert.equal(w.document.querySelector('[type=password]').value, '')
  w.close()
})

test('context and snapshots omit sensitive controls and hidden text', () => {
  const w = page(form + '<div>Visible</div><div aria-hidden="true">marker</div><script>marker</script><style>marker</style><div hidden>marker</div>')
  const password = w.document.querySelector('[type=password]')
  password.value = 'marker'
  password.placeholder = 'marker'
  let response
  w.ipc = { postMessage: text => { response = JSON.parse(text).result } }
  const run = w.eval(dom)
  run({ action: 'snapshot', max_elements: 10 }, 'id')
  assert.ok(!JSON.stringify(response).includes('marker'))
  run({ action: 'page_context', max_chars: 100 }, 'id')
  assert.ok(response.text.includes('Visible'))
  assert.ok(!JSON.stringify(response).includes('marker'))
  run({ action: 'page_context', max_chars: 3 }, 'id')
  assert.equal(response.truncated, true)
  assert.equal(response.text.length, 3)
  w.close()
})
