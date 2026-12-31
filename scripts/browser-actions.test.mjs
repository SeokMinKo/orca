import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'

const { test } = process.env.VITEST ? await import('vitest') : createRequire(import.meta.url)('node:test')
const dom = readFileSync('src-tauri/src/browser_dom.js', 'utf8')
const token = 'a'.repeat(32)

function page(html) {
  const { window } = new JSDOM(html, { url: 'https://example.com/list', runScripts: 'outside-only' })
  window.HTMLElement.prototype.getClientRects = function () { return this.closest('[hidden]') ? [] : [{}] }
  window.HTMLElement.prototype.scrollIntoView = () => {}
  // A test cannot make trusted events; only this copy of the script takes the others.
  const run = window.eval(dom.replaceAll('.isTrusted', '.type'))
  const sent = []
  window.ipc = { postMessage: (body) => sent.push(JSON.parse(body)) }
  const $ = (css) => window.document.querySelector(css)
  const fire = (el, type, init = {}, Kind = 'Event') => el.dispatchEvent(new window[Kind](type, { bubbles: true, cancelable: true, composed: true, ...init }))
  return {
    window, run, sent, $, fire,
    act: (op, extra = {}) => { sent.length = 0; run({ action: 'act', op, ...extra }, 'id'); return sent.find((m) => m.type === 'rpc_reply').result },
    record: (fresh = true) => run({ action: 'recorder', token, enabled: true, fresh }, null),
    events: () => sent.filter((m) => m.type === 'record').map((m) => m.event),
    type: (el, value) => { el.focus(); el.value = value; fire(el, 'input') },
    press: (el, key = 'Enter') => fire(el, 'keydown', { key }, 'KeyboardEvent'),
  }
}

const login = '<form method="post"><label>User <input name="user" type="email"></label><input id="pw" name="pw" type="password" aria-label="hunter2-label"><button>Sign in</button></form>'

test('a recording never holds what is typed into a password field, whatever the page makes of the field', async () => {
  for (const change of [
    (p) => p,
    (p) => { p.$('#pw').type = 'text' },
    (p) => { p.$('#pw').setAttribute('autocomplete', 'current-password'); p.$('#pw').type = 'text' },
  ]) {
    const p = page(login)
    p.record()
    change(p)
    await new Promise((done) => setTimeout(done))
    p.type(p.$('[name=user]'), 'alice@example.com')
    p.fire(p.$('[name=user]'), 'change')
    p.type(p.$('#pw'), 'hunter2')
    p.fire(p.$('#pw'), 'change')
    p.fire(p.$('#pw'), 'focusout')
    p.press(p.$('#pw'))
    p.fire(p.$('button'), 'click')
    p.window.dispatchEvent(new p.window.Event('pagehide'))
    assert.deepEqual(p.events(), [{ kind: 'password_detected' }], p.window.document.body.innerHTML)
    assert.ok(!JSON.stringify(p.sent).includes('hunter2') && !JSON.stringify(p.sent).includes('alice'))
    p.window.close()
  }
})

test('a password field that appears later and a login without a form are covered too', async () => {
  const p = page('<div id="root"><input name="user"></div><button id="go">Go</button><input autocomplete="one-time-code" id="otp"><input autocomplete="cc-number" id="card">')
  p.record()
  p.$('#root').insertAdjacentHTML('beforeend', '<input type="password" id="late">')
  await new Promise((done) => setTimeout(done))
  p.$('#late').type = 'text'
  await new Promise((done) => setTimeout(done))
  p.type(p.$('#late'), 'hunter2')
  p.fire(p.$('#go'), 'click')
  p.type(p.$('#otp'), '123456')
  p.type(p.$('#card'), '4111')
  p.fire(p.$('#card'), 'focusout')
  assert.deepEqual(p.events(), [{ kind: 'password_detected' }, { kind: 'skipped' }])
  p.window.close()
})

test('a recording names every element in several ways and says each thing once', () => {
  const p = page(`<form><label for="q">Search for</label><input id="q" name="q" data-testid="search"><button id="go">Find</button></form>
    <select name="size"><option value="s">Small</option><option value="l">Large</option></select>
    <label><input type="checkbox" name="agree"> I agree</label><div><a href="/x" aria-label="Next page"><b>Next</b></a></div>`)
  p.record()
  p.record(false)
  p.type(p.$('#q'), 'sa')
  p.type(p.$('#q'), 'sales')
  p.press(p.$('#q'))
  p.fire(p.$('#go'), 'click', { detail: 0 }, 'MouseEvent')
  p.$('select').value = 'l'
  p.fire(p.$('select'), 'change')
  p.fire(p.$('label:last-of-type'), 'click')
  p.$('[name=agree]').checked = true
  p.fire(p.$('[name=agree]'), 'change')
  p.fire(p.$('b'), 'click', { detail: 1 }, 'MouseEvent')
  const [typed, key, selected, checked, click, ...more] = p.events()
  assert.equal(more.length, 0)
  assert.deepEqual([typed.kind, typed.text], ['type', 'sales'])
  assert.deepEqual(typed.anchor, { css: '#q', testId: 'search', name: 'q', labelText: 'Search for', role: 'textbox', urlPattern: 'https://example.com/list' })
  assert.deepEqual([key.kind, key.key, key.submit], ['key', 'Enter', true])
  assert.deepEqual([selected.kind, selected.value, checked.kind, checked.checked, checked.anchor.labelText], ['select', 'l', 'check', true, 'I agree'])
  assert.deepEqual([click.kind, click.anchor.ariaLabel, click.anchor.role, click.anchor.text], ['click', 'Next page', 'link', 'Next'])
  p.sent.length = 0
  p.run({ action: 'recorder', token, enabled: false }, null)
  p.fire(p.$('a'), 'click')
  assert.equal(p.sent.length, 0)
  p.window.close()
})

test('what the app itself does on the page is recorded only when asked to', () => {
  const p = page('<input id="q"><button id="b">B</button><input id="pw" type="password">')
  p.run({ action: 'type', target: '#q', text: 'x', clear: true }, 'id')
  assert.equal(p.events().length, 0)
  p.run({ action: 'type', target: '#q', text: 'y', clear: true, record: token }, 'id')
  p.run({ action: 'click', target: '#b', record: token }, 'id')
  p.run({ action: 'type', target: '#pw', text: 'hunter2', clear: true, record: token }, 'id')
  assert.deepEqual(p.events().map((e) => [e.kind, e.text]), [['type', 'y'], ['click', undefined], ['password_detected', undefined]])
  assert.ok(!JSON.stringify(p.sent).includes('hunter2'))
  p.window.close()
})

test('an element is found by its selector, then by what it is, and never by a guess', () => {
  const p = page(`<div><button data-testid="save" name="s1">Save</button><button name="s2" aria-label="Store">Save</button></div>
    <button id="only">Only</button><label>City <input name="city"></label><p hidden><button name="gone">Gone</button></p>`)
  const hit = (anchor) => {
    let clicked = null
    const seen = (e) => { clicked = e.target.name || e.target.id }
    p.window.addEventListener('click', seen, { once: true })
    const reply = p.act({ kind: 'click', anchor })
    p.window.removeEventListener('click', seen)
    return reply.ok ? clicked : reply.reason
  }
  assert.equal(hit({ css: '#only', text: 'Renamed' }), 'only')
  assert.equal(hit({ css: '#lost', testId: 'save', name: 's2' }), 's1')
  assert.equal(hit({ css: 'button', name: 's2', text: 'Save' }), 's2')
  assert.equal(hit({ css: '#lost', ariaLabel: 'Store', role: 'button' }), 's2')
  assert.equal(hit({ css: '#lost', labelText: 'City' }), 'city')
  assert.equal(hit({ css: '#lost', role: 'button', text: 'Only' }), 'only')
  assert.equal(hit({ css: '#lost', role: 'button', text: 'Save' }), 'ambiguous')
  assert.equal(hit({ css: '#lost', role: 'button' }), 'not_found')
  assert.equal(hit({ css: '#lost', name: 'gone' }), 'not_found')
  assert.equal(hit({ css: ':nth-child(1)>:nth-child(2)>:nth-child(1)>:nth-child(1)', name: 's2' }), 's2', 'a position whose element became another one')
  assert.equal(hit({ css: '[[[', text: 'Only' }), 'only')
  p.window.close()
})

test('steps type, choose, check, press and wait, but not in a password field', () => {
  const p = page(`<form><input id="t" value="a"><input id="pw" type="password"><select id="s"><option value="1">One</option><option value="2">Two</option></select>
    <input type="checkbox" id="c"><input id="off" disabled></form>`)
  let submits = 0
  p.window.document.addEventListener('submit', (e) => { e.preventDefault(); submits++ })
  const at = (css) => ({ css })
  assert.ok(p.act({ kind: 'type', anchor: at('#t'), text: 'b', clear: false }).ok && p.$('#t').value === 'ab')
  assert.ok(p.act({ kind: 'type', anchor: at('#t'), text: 'b', clear: true }).ok && p.$('#t').value === 'b')
  assert.ok(p.act({ kind: 'select', anchor: at('#s'), value: 'Two' }).ok && p.$('#s').value === '2')
  assert.equal(p.act({ kind: 'select', anchor: at('#s'), value: 'Ten' }).reason, 'no_option')
  assert.ok(p.act({ kind: 'check', anchor: at('#c'), checked: true }).ok && p.$('#c').checked)
  assert.ok(p.act({ kind: 'check', anchor: at('#c'), checked: true }).ok && p.$('#c').checked)
  assert.ok(p.act({ kind: 'key', anchor: at('#t'), key: 'Enter', submit: true }).ok && submits === 1)
  assert.equal(p.act({ kind: 'type', anchor: at('#pw'), text: 'x', clear: true }).reason, 'password_field')
  assert.equal(p.act({ kind: 'key', anchor: at('#pw'), key: 'x' }).reason, 'password_field')
  assert.equal(p.act({ kind: 'type', anchor: at('#t'), text: 'x', clear: true }, { selector: '#pw' }).reason, 'password_field')
  assert.equal(p.$('#pw').value, '')
  assert.equal(p.act({ kind: 'click', anchor: at('#off') }).reason, 'not_ready')
  assert.ok(p.act({ kind: 'wait', text: 'Two', urlContains: '/list', anchor: at('#t') }).ok)
  assert.equal(p.act({ kind: 'wait', text: 'Three' }).ok, false)
  assert.equal(p.act({ kind: 'click', anchor: at('#x') }, { selector: 'a[' }).reason, 'not_found')
  p.window.close()
})

test('values are read as text, attribute, list and table, and never from a password field', () => {
  const p = page(`<h1 id="h"> Total
    12 </h1><a id="a" href="/doc">Doc</a><ul id="l"><li><b>A</b><i title="1">x</i></li><li><b>B</b></li></ul>
    <table id="t"><thead><tr><th>Name</th><th>Name</th><th></th></tr></thead><tbody><tr><td>Kim</td><td>3</td><td>z</td></tr><tr><td>Lee</td><td>4</td></tr></tbody></table>
    <table id="bare"><tr><td>1</td><td>2</td></tr></table><input id="pw" type="password" value="hunter2"><div id="box"><input id="v" value="seen"></div>`)
  const read = (css, mode, more = {}) => p.act({ kind: 'extract', key: 'k', anchor: { css }, mode, ...more })
  assert.equal(read('#h', 'single_text').value, 'Total 12')
  assert.equal(read('#a', 'single_attr', { attribute: 'href' }).value, 'https://example.com/doc')
  assert.equal(read('#v', 'single_text').value, 'seen')
  assert.deepEqual(read('#l', 'list').value, ['Ax', 'B'])
  assert.deepEqual(read('#l', 'list', { itemSelector: 'li', columns: [{ key: 'n', selector: 'b' }, { key: 't', selector: 'i', attribute: 'title' }] }).value,
    [{ n: 'A', t: '1' }, { n: 'B', t: null }])
  assert.deepEqual(read('#t', 'table').value, { headers: ['Name', 'Name_2', 'column3'], rows: [{ Name: 'Kim', Name_2: '3', column3: 'z' }, { Name: 'Lee', Name_2: '4', column3: null }] })
  assert.deepEqual(read('#bare', 'table').value, { headers: ['column1', 'column2'], rows: [{ column1: '1', column2: '2' }] })
  assert.equal(read('#pw', 'single_attr', { attribute: 'value' }).reason, 'password_field')
  assert.ok(!JSON.stringify([read('body', 'single_text'), read('body', 'list', { itemSelector: 'input', columns: [{ key: 'v', attribute: 'value' }] })]).includes('hunter2'))
  p.$('#l').innerHTML = '<li>' + '가'.repeat(5000) + '</li>'.repeat(1) + ('<li>' + '가'.repeat(5000) + '</li>').repeat(60)
  const large = read('#l', 'list')
  assert.ok(large.truncated && new TextEncoder().encode(JSON.stringify(large)).length < 300 * 1024)
  p.window.close()
})

test('a value to read is picked once, with a guess how to read it', async () => {
  for (const [html, css, mode, found] of [
    ['<table id="t"><tr><td id="c">1</td></tr></table>', '#c', 'table', '#t'],
    ['<ul id="l"><li id="c">1</li></ul>', '#c', 'list', '#l'],
    ['<p id="c">1</p>', '#c', 'single_text', '#c'],
  ]) {
    const p = page(html)
    p.record()
    p.run({ action: 'picker', enabled: true, selectors: [], extract: token }, null)
    p.fire(p.$(css), 'click')
    await new Promise((done) => setTimeout(done))
    assert.equal(p.$('[data-orca-lite-picker]'), null)
    p.fire(p.$(css), 'click', { detail: 1 }, 'MouseEvent')
    const picks = p.sent.filter((m) => m.type === 'extract_pick')
    assert.equal(picks.length, 1)
    assert.deepEqual([picks[0].token, picks[0].mode, picks[0].anchor.css], [token, mode, found])
    assert.deepEqual(p.events().map((e) => e.kind), ['click'], 'only the click after the pick is part of the recording')
    p.window.close()
  }
  const p = page('<input id="pw" type="password" value="hunter2">')
  p.run({ action: 'picker', enabled: true, selectors: [], extract: token }, null)
  p.fire(p.$('#pw'), 'click')
  assert.equal(p.sent.length, 0)
  p.window.close()
})

test('challenge check detects CAPTCHA and 2FA/OTP pages without false positives', () => {
  const check = (html) => {
    const p = page(html)
    p.run({ action: 'challenge' }, 'id')
    const result = p.sent.find((m) => m.type === 'rpc_reply').result.challenge
    p.window.close()
    return result
  }
  assert.equal(check('<main><h1>Dashboard</h1><p>Sales: $120</p></main>'), null)
  assert.equal(check('<div class="cf-turnstile"></div>'), 'captcha_detected')
  assert.equal(check('<p>Verify that you are human</p>'), 'captcha_detected')
  assert.equal(check('<input autocomplete="one-time-code" name="otp">'), 'two_factor_detected')
  assert.equal(check('<h2>Two-factor authentication</h2>'), 'two_factor_detected')
  // Passive reCAPTCHA v3 badge must not false-positive; active bframe must detect.
  assert.equal(
    check('<main><div class="grecaptcha-badge"><iframe src="/recaptcha/api2/anchor?size=invisible"></iframe></div></main>'),
    null
  )
  assert.equal(
    check('<main><iframe src="/recaptcha/api2/bframe?hl=en"></iframe></main>'),
    'captcha_detected'
  )
})

test('act click runs el.click() before replying and reports click_failed if click throws', () => {
  const p = page('<button id="ok">OK</button><button id="boom">Boom</button>')
  let order = []
  p.$('#ok').addEventListener('click', () => order.push('clicked'))
  const origPost = p.window.ipc.postMessage
  p.window.ipc.postMessage = (body) => {
    order.push('replied')
    origPost(body)
  }
  const okRes = p.act({ kind: 'click', anchor: { css: '#ok' } })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.clicked, true)
  assert.deepEqual(order, ['clicked', 'replied'])

  p.$('#boom').click = () => { throw new Error('broken click handler') }
  const failRes = p.act({ kind: 'click', anchor: { css: '#boom' } })
  assert.equal(failRes.ok, false)
  assert.equal(failRes.reason, 'click_failed')
  p.window.close()
})

test('in-page find highlights matches, cycles next/prev, skips inputs/scripts, and clears cleanly', () => {
  const p = page(`
    <main>
      <p>Alpha beta alpha</p>
      <input id="inp" value="alpha">
      <script>const secret = "alpha";</script>
      <p>Third ALPHA match</p>
    </main>
  `)
  const find = (query, direction = 'next', clear = false) => {
    p.sent.length = 0
    p.run({ action: 'find', query, direction, clear }, 'id')
    return p.sent.find((m) => m.type === 'rpc_reply').result
  }
  assert.deepEqual(find('alpha', 'next'), { query: 'alpha', total: 3, current: 1 })
  assert.equal(p.window.document.querySelectorAll('mark[data-orca-find]').length, 3)
  assert.equal(p.$('#inp').value, 'alpha')
  assert.deepEqual(find('alpha', 'next'), { query: 'alpha', total: 3, current: 2 })
  assert.deepEqual(find('alpha', 'next'), { query: 'alpha', total: 3, current: 3 })
  assert.deepEqual(find('alpha', 'next'), { query: 'alpha', total: 3, current: 1 })
  assert.deepEqual(find('alpha', 'prev'), { query: 'alpha', total: 3, current: 3 })
  assert.deepEqual(find('', 'next', true), { query: '', total: 0, current: 0 })
  assert.equal(p.window.document.querySelectorAll('mark[data-orca-find]').length, 0)
  assert.equal(p.window.document.querySelector('p').textContent, 'Alpha beta alpha')
  p.window.close()
})

test('recorder captures scroll coalescing, special keys, multiline textarea Enter, file input, and SPA popstate', async () => {
  const p = page(`
    <textarea id="bio"></textarea>
    <input id="q" type="text">
    <input id="up" type="file">
    <button id="done">Done</button>
  `)
  p.record()

  // 1. Multiline Enter inside textarea vs special keys Tab/Escape/ArrowDown
  p.type(p.$('#bio'), 'line1')
  p.press(p.$('#bio'), 'Enter')
  p.press(p.$('#bio'), 'Tab')
  p.press(p.$('#done'), 'Escape')
  p.press(p.$('#done'), 'ArrowDown')

  // 2. Scroll coalescing (>= 40px flushed before next action)
  p.window.scrollY = 320
  p.window.dispatchEvent(new p.window.Event('scroll'))
  p.fire(p.$('#done'), 'click', { detail: 1 }, 'MouseEvent')

  // 3. File attachment records sanitized filenames
  Object.defineProperty(p.$('#up'), 'files', { value: [{ name: 'monthly.csv' }], configurable: true })
  p.fire(p.$('#up'), 'change')

  // 4. SPA popstate records back, once no click can have caused it
  const later = p.window.Date.now() + 5000
  p.window.Date.now = () => later
  p.window.dispatchEvent(new p.window.PopStateEvent('popstate'))

  const evs = p.events()
  assert.ok(evs.some((e) => e.kind === 'key' && e.key === 'Enter' && e.multiline === true && e.submit === false))
  assert.ok(!evs.some((e) => e.kind === 'key' && e.key === 'Tab'))
  assert.ok(evs.some((e) => e.kind === 'key' && e.key === 'Escape'))
  assert.ok(evs.some((e) => e.kind === 'key' && e.key === 'ArrowDown'))
  assert.ok(evs.some((e) => e.kind === 'scroll' && e.dy === 320))
  assert.ok(evs.some((e) => e.kind === 'file_input' && e.paths[0] === 'monthly.csv'))
  assert.ok(evs.some((e) => e.kind === 'back'))
  p.window.close()
})

test('act executes multiline Enter, scroll, dismiss_popup, and login_outcome detects visible login errors with 0B password reads', () => {
  const p = page(`
    <form><textarea id="bio">hello</textarea></form>
    <dialog open id="dlg"><button id="cls">닫기</button></dialog>
    <form id="login"><input id="pw" type="password" value="secret-pw-00"><div role="alert">비밀번호가 일치하지 않습니다</div></form>
  `)
  let submitted = false
  p.$('form').addEventListener('submit', (e) => { e.preventDefault(); submitted = true })
  const keyRes = p.act({ kind: 'key', anchor: { css: '#bio' }, key: 'Enter', submit: false, multiline: true })
  assert.equal(keyRes.ok, true)
  assert.equal(submitted, false)
  assert.equal(p.$('#bio').value, 'hello\n')

  let closed = false
  p.$('#cls').addEventListener('click', () => { closed = true })
  const dismissRes = p.act({ kind: 'dismiss_popup' })
  assert.equal(dismissRes.ok, true)
  assert.equal(dismissRes.method, 'click')
  assert.equal(closed, true)

  p.sent.length = 0
  p.run({ action: 'login_outcome' }, 'id')
  const outcome = p.sent.find((m) => m.type === 'rpc_reply').result
  assert.equal(outcome.hasVisiblePassword, true)
  assert.equal(outcome.loginFailed, true)
  assert.ok(outcome.errorMessage.includes('비밀번호가 일치하지 않습니다'))
  assert.ok(!JSON.stringify(outcome).includes('secret-pw-00'))
  p.window.close()
})

test('observe reports non-interactive data landmarks and matchedTargets readiness while blocking password probes (0B secrets)', () => {
  const p = page(`
    <main>
      <button id="query-run-v2" data-testid="query-run-v2" type="button">조회</button>
      <table id="result-table">
        <thead><tr><th>Order</th><th>Status</th></tr></thead>
        <tbody><tr><td>ORDER-7741</td><td>STATUS-CONFIRMED</td></tr></tbody>
      </table>
      <ul id="items-list"><li>A</li><li>B</li><li>C</li></ul>
      <div id="summary-card" data-testid="summary-card">Ready</div>
      <table id="hidden-table" hidden><tr><td>Hidden</td></tr></table>
      <div id="login-box" data-testid="login-box">
        <input id="pw" type="password" value="hunter2-secret">
      </div>
      <div id="late-host"></div>
    </main>
  `)
  const observe = (probe_selectors) => {
    p.sent.length = 0
    p.run({ action: 'observe', max_elements: 80, probe_selectors }, 'id')
    return p.sent.find((m) => m.type === 'rpc_reply').result
  }

  const probes = ['#result-table', '#late-table', '#hidden-table', '#user-password', 'input[type="password"]', '#pw']
  const obs1 = observe(probes)

  // Landmarks include visible non-interactive data containers, exclude interactive elements, hidden tables, and password containers.
  const lmBySel = Object.fromEntries(obs1.landmarks.map((l) => [l.selector, l]))
  assert.ok(lmBySel['#result-table'], 'result table should be reported in landmarks')
  assert.equal(lmBySel['#result-table'].tag, 'table')
  assert.equal(lmBySel['#result-table'].id, 'result-table')
  assert.equal(lmBySel['#result-table'].rowCount, 2)
  assert.equal(lmBySel['#result-table'].inViewport, true)
  assert.equal(lmBySel['#items-list']?.rowCount, 3)
  assert.ok(lmBySel['#summary-card'], 'visible non-interactive data-testid container should be in landmarks')
  assert.equal(lmBySel['#query-run-v2'], undefined, 'interactive button already in elements must not duplicate in landmarks')
  assert.equal(lmBySel['#hidden-table'], undefined, 'hidden table must not appear in landmarks')
  assert.equal(lmBySel['#login-box'], undefined, 'container holding password input must not appear in landmarks')

  // matchedTargets reports presence/visibility/rowCount and strictly blocks password selectors & password nodes.
  const mtBySel = Object.fromEntries(obs1.matchedTargets.map((m) => [m.selector, m]))
  assert.deepEqual(mtBySel['#result-table'], {
    selector: '#result-table',
    present: true,
    visible: true,
    inViewport: true,
    rowCount: 2,
  })
  assert.deepEqual(mtBySel['#late-table'], {
    selector: '#late-table',
    present: false,
    visible: false,
    inViewport: false,
  })
  assert.equal(mtBySel['#hidden-table']?.present, true)
  assert.equal(mtBySel['#hidden-table']?.visible, false)
  assert.equal(mtBySel['#hidden-table']?.inViewport, false)
  assert.equal(mtBySel['#user-password'], undefined, 'password selector must be blocked')
  assert.equal(mtBySel['input[type="password"]'], undefined, 'password input selector must be blocked')
  assert.equal(mtBySel['#pw'], undefined, 'password element match must be blocked even without password in selector')
  assert.ok(!JSON.stringify(obs1).includes('hunter2-secret'), '0B password value exposure')

  // domFingerprint reflects matchedTargets changes immediately when a new table renders.
  p.$('#late-host').innerHTML = '<table id="late-table"><tr><td>Row1</td></tr></table>'
  const obs2 = observe(probes)
  assert.notEqual(obs2.domFingerprint, obs1.domFingerprint)
  const lateAfter = obs2.matchedTargets.find((m) => m.selector === '#late-table')
  assert.equal(lateAfter?.present, true)
  assert.equal(lateAfter?.visible, true)
  assert.equal(lateAfter?.rowCount, 1)
  p.window.close()
})

test('autonomous dismiss_popup, click, and key block sensitive actions, non-modal buttons, CSS aliases, and payment form submits', () => {
  const p = page(`
    <dialog open id="pay-dlg">
      <h2>결제 확인</h2>
      <button id="pay-now" type="button">결제 확정</button>
      <button id="close-ok" type="button">닫기</button>
    </dialog>
    <button id="plain-btn" type="button">Plain Action</button>
    <button id="plain-pay" type="button">Pay Now</button>
    <form id="checkout-form" action="/checkout">
      <input id="coupon" type="text" value="SAVE10">
      <button id="submit-order" type="submit">Complete Purchase</button>
    </form>
  `)
  let hits = 0
  for (const id of ['#pay-now', '#plain-btn', '#plain-pay', '#submit-order']) {
    p.$(id).addEventListener('click', () => { hits++ })
  }
  p.$('#checkout-form').addEventListener('submit', (e) => { e.preventDefault(); hits++ })

  // 1. dismiss_popup targeting sensitive modal button -> sensitive_action_confirmation, 0 clicks!
  assert.equal(p.act({ kind: 'dismiss_popup' }, { selector: '#pay-now', autonomous: true }).reason, 'sensitive_action_confirmation')
  // 2. dismiss_popup targeting sensitive plain-page button -> sensitive_action_confirmation, 0 clicks!
  assert.equal(p.act({ kind: 'dismiss_popup' }, { selector: '#plain-pay', autonomous: true }).reason, 'sensitive_action_confirmation')
  // 3. dismiss_popup targeting arbitrary non-modal plain-page button -> not_in_modal, 0 clicks!
  assert.equal(p.act({ kind: 'dismiss_popup' }, { selector: '#plain-btn', autonomous: true }).reason, 'not_in_modal')
  // 4. Autonomous click via CSS alias (`button#plain-pay`) -> sensitive_action_confirmation, 0 clicks!
  assert.equal(
    p.act({ kind: 'click', anchor: { css: '#old' } }, { selector: 'button#plain-pay', autonomous: true }).reason,
    'sensitive_action_confirmation'
  )
  // 5. Autonomous Space key on payment button -> sensitive_action_confirmation!
  assert.equal(
    p.act({ kind: 'key', anchor: { css: '#plain-pay' }, key: 'Space', submit: false }, { selector: '#plain-pay', autonomous: true }).reason,
    'sensitive_action_confirmation'
  )
  // 6. Autonomous Enter+submit on activeElement inside payment form -> sensitive_action_confirmation, 0 submits!
  p.$('#coupon').focus()
  assert.equal(
    p.act({ kind: 'key', key: 'Enter', submit: true }, { autonomous: true }).reason,
    'sensitive_action_confirmation'
  )
  assert.equal(hits, 0)
  p.window.close()
})

test('observe masks revealed password, OTP, and data-sensitive fields and sets hasPasswordField=true with 0B leakage', () => {
  const p = page(`
    <main>
      <input id="user_pwd" type="text" value="MyPass!99">
      <input id="otp_box" type="text" autocomplete="one-time-code" value="987654">
      <div data-sensitive="1"><input id="card_sec" type="text" value="CVV-999"></div>
      <input id="shipping_addr" type="text" value="Seoul">
    </main>
  `)
  p.sent.length = 0
  p.run({ action: 'observe', max_elements: 40 }, 'id')
  const obs = p.sent.find((m) => m.type === 'rpc_reply').result
  assert.equal(obs.hasPasswordField, true)
  const raw = JSON.stringify(obs)
  assert.ok(!raw.includes('MyPass!99'), 'revealed pwd value leaked')
  assert.ok(!raw.includes('987654'), 'OTP value leaked')
  assert.ok(!raw.includes('CVV-999'), 'data-sensitive value leaked')
  const pwdEl = obs.elements.find((e) => e.selector === '#user_pwd')
  assert.equal(pwdEl?.state?.sensitive, true)
  assert.equal(pwdEl?.state?.value, undefined)
  const shipEl = obs.elements.find((e) => e.selector === '#shipping_addr')
  assert.equal(shipEl?.state?.value, 'Seoul')
  p.window.close()
})

test('recorder accumulates container scroll deltas on the same element', () => {
  const p = page('<div id="scroller"></div><button id="done">Done</button>')
  p.record()
  const scroller = p.$('#scroller')
  p.fire(scroller, 'wheel')
  scroller.scrollTop = 120
  p.fire(scroller, 'scroll')
  scroller.scrollTop = 280
  p.fire(scroller, 'scroll')
  p.fire(p.$('#done'), 'click', { detail: 1 }, 'MouseEvent')
  const scrolls = p.events().filter((e) => e.kind === 'scroll')
  assert.equal(scrolls.length, 1)
  assert.equal(scrolls[0].dy, 280)
  assert.equal(scrolls[0].anchor?.css, '#scroller')
  p.window.close()
})

test('a page that scrolls by itself records nothing, and generated ids are not what an element is found by', () => {
  const p = page('<div id="scroller"></div><button id=":r1f:" aria-label="Save">Save</button>')
  p.record()
  p.$('#scroller').scrollTop = 500
  p.fire(p.$('#scroller'), 'scroll')
  p.fire(p.$('button'), 'click', { detail: 1 }, 'MouseEvent')
  assert.deepEqual(p.events().map((e) => e.kind), ['click'])
  assert.ok(!p.events()[0].anchor.css.includes('r1f'))
  p.window.close()
})

test('what a menu hides on the press is still recorded and replays with a full press', () => {
  const p = page('<ul><li id="pick" role="option">Seoul</li></ul><button id="menu">Menu</button>')
  p.record()
  p.fire(p.$('#pick'), 'pointerdown', {}, 'MouseEvent')
  p.$('#pick').hidden = true
  p.fire(p.window.document.body, 'click', { detail: 1 }, 'MouseEvent')
  assert.deepEqual(p.events().map((e) => [e.kind, e.anchor.text]), [['click', 'Seoul']])
  const seen = []
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) p.$('#menu').addEventListener(type, () => seen.push(type))
  assert.equal(p.act({ kind: 'click', anchor: { css: '#menu', role: 'button' } }).ok, true)
  assert.deepEqual(seen, ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'])
  p.window.close()
})

test('the rest of a login form is recorded as part of the login and its button is not recorded twice', () => {
  const p = page('<form method="post"><input name="user"><input id="pw" type="password"><input type="checkbox" id="keep"><button type="button" id="go">로그인</button></form>')
  p.record()
  p.type(p.$('#pw'), 'hunter2')
  p.fire(p.$('#pw'), 'change')
  p.$('#keep').checked = true
  p.fire(p.$('#keep'), 'change')
  p.fire(p.$('#go'), 'click', { detail: 1 }, 'MouseEvent')
  assert.deepEqual(p.events().map((e) => [e.kind, e.login]), [['password_detected', undefined], ['check', true]])
  p.window.close()
})

test('real input is only asked for where it reaches the element, and a press that misses is stopped', () => {
  const p = page('<button id="go">Go</button><button id="other">Other</button><input id="q">')
  const box = { x: 10, y: 20, width: 40, height: 10 }
  p.window.HTMLElement.prototype.getBoundingClientRect = () => box
  Object.defineProperty(p.window.document, 'visibilityState', { value: 'visible' })
  let top = p.$('#go')
  p.window.document.elementFromPoint = () => top
  const clicked = []
  for (const el of p.window.document.querySelectorAll('button')) el.addEventListener('click', () => clicked.push(el.id))
  const landed = () => { p.sent.length = 0; p.run({ action: 'landed' }, 'id'); return p.sent[0].result.landed }
  const click = () => p.act({ kind: 'click', anchor: { css: '#go' } }, { native: true })

  const asked = click()
  assert.deepEqual([asked.native.kind, asked.native.x, asked.native.y, clicked.length], ['click', 30, 25, 0])
  p.fire(p.$('#other'), 'pointerdown')
  p.fire(p.$('#other'), 'click')
  assert.deepEqual([landed(), clicked], [false, []])

  click()
  p.fire(p.$('#go'), 'pointerdown')
  p.fire(p.$('#go'), 'click')
  assert.deepEqual([landed(), clicked], [true, ['go']])
  p.fire(p.$('#other'), 'click')
  assert.deepEqual(clicked, ['go', 'other'], 'the user has the page back')
  assert.equal(landed(), true, 'a new page counts as reached, or the step would run twice')

  // Something lies over it: the step is done in the page, as before.
  top = p.$('#other')
  assert.equal(click().native, undefined)
  assert.deepEqual(clicked, ['go', 'other', 'go'])
  assert.equal(p.act({ kind: 'type', anchor: { css: '#q' }, text: 'ab', clear: true }, { native: true }).native.text, 'ab')
  assert.equal(p.$('#q').value, '')
})
