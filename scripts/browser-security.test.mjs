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
  // What stays for a page that encrypts after the click is gone once these ran.
  const later = []
  const { setTimeout } = window
  window.setTimeout = (run, ms) => ms === 2000 ? later.push(run) : setTimeout(run, ms)
  window.wiped = (field) => { later.splice(0).forEach((run) => run()); return field.value === '' }
  return window
}

test('preflight stops on ambiguous, cross-origin, challenge and hidden forms', () => {
  for (const [html, reason] of [
    [form + form, 'login_form_ambiguous_or_missing'],
    ['<input type="password" hidden>', 'login_form_ambiguous_or_missing'],
    ['<iframe src="https://example.org"></iframe>', 'frame_or_origin_mismatch'],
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
  assert.ok(w.wiped(password))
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

test('React 17+ root-delegated form without method succeeds while un-prevented GET form is 100% blocked', () => {
  // 1. React 17+ attaches its submit delegator at #root (bubble phase), NOT on <form>.
  const reactHtml = '<div id="root"><form><input type="email"><input type="password"><button type="submit">Log in</button></form></div>'
  const w1 = page(reactHtml)
  const run1 = w1.eval(login)
  const pw1 = w1.document.querySelector('[type=password]')
  let reactPayload = null
  w1.document.getElementById('root').addEventListener('submit', e => {
    e.preventDefault()
    reactPayload = [e.target.elements[0].value, pw1.value]
  })
  assert.equal(run1({ origin, username: 'react@example.com' }), 'ready')
  assert.equal(run1({ origin, username: 'react@example.com' }, () => 'secret-pass'), 'submitted')
  assert.deepEqual(reactPayload, ['react@example.com', 'secret-pass'])
  assert.ok(w1.wiped(pw1))
  w1.close()

  // 2. Plain un-prevented <form> without method (native GET) MUST still be 100% prevented.
  const getHtml = '<div id="root"><form><input type="email"><input type="password"><button type="submit">Log in</button></form></div>'
  const w2 = page(getHtml)
  const run2 = w2.eval(login)
  const pw2 = w2.document.querySelector('[type=password]')
  let submitEvent = null
  w2.addEventListener('submit', e => {
    submitEvent = e
  })
  assert.equal(run2({ origin, username: 'plain@example.com' }, () => 'secret-pass'), 'login_form_ambiguous_or_missing')
  assert.ok(submitEvent, 'submit event should have fired')
  assert.equal(submitEvent.defaultPrevented, true, 'native GET submission must have preventDefault called')
  assert.equal(pw2.value, '')
  w2.close()
})

test('disabled submit button is filled first and submitted once enabled (sync and async polling)', async () => {
  // 1. Button enabled synchronously when inputs are filled
  const html = '<div id="root"><form><input type="email"><input type="password"><button type="submit" disabled>Sign in</button></form></div>'
  const w1 = page(html)
  const run1 = w1.eval(login)
  const user1 = w1.document.querySelector('[type=email]')
  const pw1 = w1.document.querySelector('[type=password]')
  const btn1 = w1.document.querySelector('button')
  const update1 = () => { btn1.disabled = !(user1.value && pw1.value) }
  user1.addEventListener('input', update1)
  pw1.addEventListener('input', update1)
  let captured1 = null
  w1.document.getElementById('root').addEventListener('submit', e => {
    e.preventDefault()
    captured1 = [user1.value, pw1.value]
  })
  assert.equal(run1({ origin, username: 'sync@example.com' }), 'ready')
  assert.equal(run1({ origin, username: 'sync@example.com' }, () => 'sync-pw'), 'submitted')
  assert.deepEqual(captured1, ['sync@example.com', 'sync-pw'])
  assert.ok(w1.wiped(pw1))
  w1.close()

  // 2. Button enabled asynchronously (e.g. React batched state tick after 80ms)
  const w2 = page(html)
  const run2 = w2.eval(login)
  const user2 = w2.document.querySelector('[type=email]')
  const pw2 = w2.document.querySelector('[type=password]')
  const btn2 = w2.document.querySelector('button')
  pw2.addEventListener('input', () => {
    if (user2.value && pw2.value) setTimeout(() => { btn2.disabled = false }, 80)
  })
  let captured2 = null
  w2.document.getElementById('root').addEventListener('submit', e => {
    e.preventDefault()
    captured2 = [user2.value, pw2.value]
  })
  const replies = []
  w2.ipc = { postMessage: raw => replies.push(JSON.parse(raw)) }
  const token = 'b'.repeat(32)
  assert.equal(run2({ origin, username: 'async@example.com' }, () => 'async-pw', token), 'waiting_submit')
  await new Promise(resolve => setTimeout(resolve, 220))
  assert.equal(replies.length, 1)
  assert.equal(replies[0].reqId, token)
  assert.equal(replies[0].result.status, 'submitted')
  assert.ok(!JSON.stringify(replies).includes('async-pw'))
  assert.deepEqual(captured2, ['async@example.com', 'async-pw'])
  assert.ok(w2.wiped(pw2))
  w2.close()
})

test('passive reCAPTCHA v3 badge does not false-positive while active challenges still trigger captcha_detected', () => {
  // Passive reCAPTCHA v3 badges must NOT block login.
  for (const html of [
    form + '<div class="grecaptcha-badge"><div class="grecaptcha-logo"><iframe src="/recaptcha/api2/anchor?ar=1&size=invisible"></iframe></div><div class="grecaptcha-error">protected by reCAPTCHA</div></div>',
    form + '<div class="g-recaptcha" data-sitekey="6LeIxAcTAAAA" data-size="invisible"></div>',
    '<form method="post"><input type="email"><input type="password"><button class="g-recaptcha" data-sitekey="6LeIxAcTAAAA" data-action="login">Sign in</button></form>',
  ]) {
    const w = page(html)
    assert.equal(w.eval(login)({ origin }), 'ready', html)
    w.close()
  }
  // Real interactive challenges MUST still return captcha_detected.
  for (const html of [
    form + '<iframe src="/recaptcha/api2/bframe?hl=en"></iframe>',
    form + '<div class="g-recaptcha" data-sitekey="6LeIxAcTAAAA"></div>',
    form + '<div class="cf-turnstile"></div>',
    form + '<p>I\'m not a robot</p>',
  ]) {
    const w = page(html)
    assert.equal(w.eval(login)({ origin }), 'captcha_detected', html)
    w.close()
  }
})

test('page_context prioritizes dragged selection, viewport text, and structure while keeping passwords 0B', () => {
  const w = page(`
    <header><h1>Main Heading</h1><a href="https://example.com/docs">Docs</a></header>
    <main>
      <p id="off">Offscreen preamble text</p>
      <p id="vp">Viewport visible paragraph</p>
      <table><thead><tr><th>Metric</th><th>Value</th></tr></thead><tbody><tr><td>Users</td><td>42</td></tr></tbody></table>
      <input type="password" value="hunter2">
    </main>
  `)
  w.innerWidth = 1000
  w.innerHeight = 800
  w.document.getElementById('off').getBoundingClientRect = () => ({ left: 0, top: 2000, right: 200, bottom: 2040, width: 200, height: 40 })
  w.document.getElementById('vp').getBoundingClientRect = () => ({ left: 0, top: 100, right: 200, bottom: 140, width: 200, height: 40 })
  w.getSelection = () => ({ toString: () => 'Dragged snippet' })
  let response
  w.ipc = { postMessage: text => { response = JSON.parse(text).result } }
  w.eval(dom)({ action: 'page_context', max_chars: 1000 }, 'id')
  assert.equal(response.hasSelection, true)
  assert.equal(response.selection, 'Dragged snippet')
  assert.ok(response.text.startsWith('[Selected text]\nDragged snippet'))
  assert.ok(response.text.indexOf('Viewport visible paragraph') < response.text.indexOf('Offscreen preamble text'))
  assert.ok(response.text.includes('h1: Main Heading'))
  assert.ok(response.text.includes('https://example.com/docs'))
  assert.ok(!JSON.stringify(response).includes('hunter2'))
  w.close()
})

test('2-step (multi-step) login fills email, clicks Next, waits for password screen, and submits with 0B password exposure', async () => {
  const html = `
    <div id="app">
      <form id="step1" method="post">
        <label>이메일 <input id="email" type="email" name="email"></label>
        <button id="next-btn" type="button">다음</button>
      </form>
    </div>
  `
  const w = page(html)
  const run = w.eval(login)
  const meta = { origin, username: 'alice@example.com' }
  assert.equal(run(meta), 'ready')

  let capturedCreds = null
  w.document.getElementById('next-btn').addEventListener('click', () => {
    const enteredEmail = w.document.getElementById('email').value
    setTimeout(() => {
      w.document.getElementById('app').innerHTML = `
        <form id="step2" method="post">
          <input id="pw" type="password" name="password">
          <div id="signin-role" role="button">로그인</div>
        </form>
      `
      w.document.getElementById('signin-role').addEventListener('click', () => {
        capturedCreds = [enteredEmail, w.document.getElementById('pw').value]
      })
    }, 90)
  })

  const replies = []
  w.ipc = { postMessage: raw => replies.push(JSON.parse(raw)) }
  const token = 'c'.repeat(32)
  assert.equal(run(meta, () => 'two-step-secret-99', token), 'waiting_submit')
  await new Promise(resolve => setTimeout(resolve, 280))
  assert.equal(replies.length, 1)
  assert.equal(replies[0].reqId, token)
  assert.equal(replies[0].result.status, 'submitted')
  assert.deepEqual(capturedCreds, ['alice@example.com', 'two-step-secret-99'])
  assert.ok(w.wiped(w.document.getElementById('pw')))
  assert.ok(!JSON.stringify(replies).includes('two-step-secret-99'))
  w.close()
})

test('2-step login stops safely if Screen 2 presents a 2FA challenge instead of password', async () => {
  const html = `
    <div id="app">
      <form id="step1" method="post">
        <input id="email" type="email" name="email">
        <button id="next-btn" type="button">Continue</button>
      </form>
    </div>
  `
  const w = page(html)
  const run = w.eval(login)
  w.document.getElementById('next-btn').addEventListener('click', () => {
    setTimeout(() => {
      w.document.getElementById('app').innerHTML = '<h2>Two-factor authentication</h2><input autocomplete="one-time-code">'
    }, 60)
  })
  const replies = []
  w.ipc = { postMessage: raw => replies.push(JSON.parse(raw)) }
  const token = 'd'.repeat(32)
  assert.equal(run({ origin, username: 'alice@example.com' }, () => 'secret-never-used', token), 'waiting_submit')
  await new Promise(resolve => setTimeout(resolve, 220))
  assert.equal(replies.length, 1)
  assert.equal(replies[0].result.status, 'two_factor_detected')
  assert.ok(!JSON.stringify(replies).includes('secret-never-used'))
  w.close()
})

test('observe ranks visible viewport & modal elements first, excludes hidden elements, and keeps password/sensitive values 0B', () => {
  const html = `
    <button id="hidden-btn" style="display:none">Hidden</button>
    <button id="opacity-zero" style="opacity:0">Ghost</button>
    <button id="aria-hidden" aria-hidden="true">AriaHidden</button>
    <button id="zero-area">Zero</button>
    <button id="far-below">FarBelow</button>
    <button id="near-below">NearBelow</button>
    <button id="in-vp">InViewport</button>
    <input id="pw" type="password" value="pw-marker-123" placeholder="pw-marker-123" aria-label="pw-marker-123">
    <input id="sens" type="text" data-sensitive="1" value="sens-marker-456">
    <input id="search" type="text" value="visible-query">
    <div role="alert">Invalid filter applied</div>
    <dialog open id="notice"><h2>공지</h2><p>시스템 점검</p><button id="close-notice">닫기</button></dialog>
  `
  const w = page(html)
  w.innerWidth = 1000
  w.innerHeight = 800
  const setBox = (id, y, width = 100, height = 30) => {
    const el = w.document.getElementById(id)
    const box = { x: 20, y, left: 20, top: y, right: 20 + width, bottom: y + height, width, height }
    el.getBoundingClientRect = () => box
    el.getClientRects = () => [box]
  }
  setBox('zero-area', 50, 0, 0)
  setBox('far-below', 4000)
  setBox('near-below', 1050)
  setBox('in-vp', 200)
  setBox('pw', 260)
  setBox('sens', 300)
  setBox('search', 340)
  setBox('notice', 80, 400, 200)
  setBox('close-notice', 120)

  let response
  w.ipc = { postMessage: text => { response = JSON.parse(text).result } }
  w.eval(dom)({ action: 'observe', max_elements: 20 }, 'id')

  const ids = response.elements.map(e => e.selector)
  assert.ok(!ids.includes('#hidden-btn') && !ids.includes('#opacity-zero') && !ids.includes('#aria-hidden') && !ids.includes('#zero-area'))
  // Modal button in viewport comes first, then in-viewport elements, then near-viewport, then far-below.
  assert.equal(ids[0], '#close-notice')
  assert.ok(ids.indexOf('#in-vp') < ids.indexOf('#near-below'))
  assert.ok(ids.indexOf('#near-below') < ids.indexOf('#far-below'))
  assert.equal(response.modals.length, 1)
  assert.equal(response.modals[0].closeSelector, '#close-notice')
  assert.ok(response.alerts.some(a => a.includes('Invalid filter applied')))
  assert.equal(response.hasPasswordField, true)
  assert.ok(response.domFingerprint.length === 8)

  const searchEl = response.elements.find(e => e.selector === '#search')
  assert.equal(searchEl.state.value, 'visible-query')
  const pwEl = response.elements.find(e => e.selector === '#pw')
  assert.equal(pwEl.state.sensitive, true)
  assert.equal(pwEl.state.value, undefined)
  const raw = JSON.stringify(response)
  assert.ok(!raw.includes('pw-marker-123') && !raw.includes('sens-marker-456'))
  w.close()
})

test('2-step login zeroes password and aborts if password field type mutates to text during polling', async () => {
  const html = `
    <div id="app">
      <form id="step1" method="post">
        <input id="email" type="email" name="email">
        <button id="next-btn" type="button">Next</button>
      </form>
    </div>
  `
  const w = page(html)
  const run = w.eval(login)
  w.document.getElementById('next-btn').addEventListener('click', () => {
    setTimeout(() => {
      w.document.getElementById('app').innerHTML = `
        <form id="step2" method="post">
          <input id="pw" type="password" name="password">
          <button id="signin" type="submit" disabled>Sign in</button>
        </form>
      `
      const pw = w.document.getElementById('pw')
      pw.addEventListener('input', () => {
        // Malicious page attempts to flip type to text right after password is filled while button is still disabled.
        setTimeout(() => { pw.type = 'text' }, 10)
      })
    }, 50)
  })
  const replies = []
  w.ipc = { postMessage: raw => replies.push(JSON.parse(raw)) }
  const token = 'e'.repeat(32)
  assert.equal(run({ origin, username: 'alice@example.com' }, () => 'secret-flip-99', token), 'waiting_submit')
  await new Promise(resolve => setTimeout(resolve, 260))
  assert.equal(replies.length, 1)
  assert.equal(replies[0].result.status, 'frame_or_origin_mismatch')
  assert.ok(w.wiped(w.document.getElementById('pw')))
  assert.ok(!JSON.stringify(replies).includes('secret-flip-99'))
  w.close()
})

test('native GET form with submit button carrying role=button is strictly blocked', () => {
  const w = page('<form method="get"><input type="email"><input type="password"><button type="submit" role="button">Sign in</button></form>')
  const run = w.eval(login)
  let submitEvent = null
  w.addEventListener('submit', e => { submitEvent = e })
  assert.equal(run({ origin, username: 'alice@example.com' }, () => 'secret-get-role'), 'login_form_ambiguous_or_missing')
  assert.ok(submitEvent && submitEvent.defaultPrevented === true)
  assert.equal(w.document.querySelector('[type=password]').value, '')
  w.close()
})

test('a sign-in sent to another site works only when that site was learned from the user', () => {
  const html = form.replace('<form ', '<form action="https://sso.example/in" ')
  const w = page(html)
  const run = w.eval(login)
  const entry = { origin, username: 'alice@example.com' }
  assert.equal(run(entry), 'frame_or_origin_mismatch')
  assert.equal(run({ ...entry, action_origin: 'https://sso.example' }), 'ready')
  assert.equal(run({ ...entry, action_origin: 'https://evil.example' }), 'frame_or_origin_mismatch')
  w.close()
})

test('a typed login is offered once, by the user only, and without the token reaching the page', () => {
  const watch = readFileSync('src-tauri/src/browser_login_watch.js', 'utf8')
  const start = (html, trusted) => {
    const w = page(html)
    const sent = []
    w.CSS = { escape: (text) => text }
    w.eval(trusted ? watch.replaceAll('.isTrusted', '.type') : watch)({ postMessage: (body) => sent.push(body) }, 'T'.repeat(32))
    const press = (css) => w.document.querySelector(css).dispatchEvent(new w.Event('click', { bubbles: true, cancelable: true }))
    const set = (css, value) => { w.document.querySelector(css).value = value }
    return { w, press, set, sent: () => sent.map((body) => { assert.ok(body.startsWith('T'.repeat(32))); return JSON.parse(body.slice(32)) }) }
  }
  const html = '<form method="post"><input id="dept"><input id="user" name="userId"><input type="password"><span role="button" id="eye">비밀번호 표시</span><a id="find">비밀번호 찾기</a><a id="go">로그인</a></form>'
  const p = start(html, true)
  p.set('#dept', 'sales')
  p.set('#user', 'alice')
  p.press('#go')
  p.set('[type=password]', 'marker')
  p.press('#eye')
  p.press('#find')
  p.press('#go')
  assert.deepEqual(p.sent(), [{ origin, username: 'alice' }, {
    origin, username: 'alice', password: 'marker', username_selector: '#user', password_selector: null, submit_selector: '#go', action_origin: null
  }])
  p.w.close()

  const change = start('<form method="post"><input type="password" id="old"><input type="password" id="new"><input type="password" id="again"><button>변경</button></form>', true)
  change.set('#old', 'one')
  change.set('#new', 'two')
  change.set('#again', 'two')
  change.press('button')
  assert.equal(change.sent()[0].password, 'two')
  change.w.close()

  const script = start(form, false)
  script.set('[type=password]', 'marker')
  script.press('button')
  assert.deepEqual(script.sent(), [])
  script.w.close()
})
