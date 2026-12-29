((request, reqId) => {
  const interactive = 'button,a[href],input,textarea,select,[role],[contenteditable],[tabindex],summary'
  const text = (value, bytes) => {
    const encoder = new TextEncoder()
    let result = String(value ?? '').slice(0, bytes)
    while (encoder.encode(result).length > bytes) result = result.slice(0, Math.floor(result.length * 0.8))
    return result
  }
  const label = (el) => el.matches('input[type="password" i]') ? '' : text(el.getAttribute('aria-label') || el.getAttribute('placeholder') ||
    el.innerText || el.getAttribute('title'), 512)
  const selector = (el) => {
    const parts = []
    for (let node = el; node && parts.length < 48; node = node.parentElement) {
      if (node.id && document.getElementById(node.id) === node) {
        parts.unshift('#' + CSS.escape(node.id))
        break
      }
      let index = 1
      for (let s = node.previousElementSibling; s; s = s.previousElementSibling) index++
      parts.unshift(':nth-child(' + index + ')')
    }
    const result = parts.join('>')
    if (text(result, 1024) !== result || document.querySelector(result) !== el) return ''
    return result
  }
  const rect = (el) => {
    const { x, y, width, height } = el.getBoundingClientRect()
    return { x, y, width, height }
  }
  const role = (el) => el.getAttribute('role') || ({ a: 'link', textarea: 'textbox', select: 'combobox',
    input: ({ checkbox: 'checkbox', radio: 'radio', submit: 'button' })[el.type] || 'textbox' })[el.localName] || el.localName
  const post = (msg) => window.ipc.postMessage(JSON.stringify(msg))
  const reply = (result) => post({ type: 'rpc_reply', reqId, result })
  const tidy = (value, bytes = 512) => text(String(value ?? '').replace(/\s+/g, ' ').trim(), bytes)
  const shown = (el) => el.innerText ?? el.textContent
  const visible = (el) => {
    const style = getComputedStyle(el)
    return el.getClientRects().length > 0 && style.visibility !== 'hidden' && style.display !== 'none'
  }
  const secret = (el) => el instanceof HTMLInputElement && (el.type === 'password' || /\b(?:current|new)-password\b/i.test(el.autocomplete))
  const writes = (el) => el instanceof HTMLTextAreaElement || el.isContentEditable ||
    el instanceof HTMLInputElement && !/^(?:button|submit|reset|image|checkbox|radio|file|hidden)$/.test(el.type)
  const labelled = (el) => {
    const parts = Array.from(el.labels ?? [])
    for (const id of (el.getAttribute('aria-labelledby') || '').split(/\s+/)) parts.push(id && document.getElementById(id))
    return tidy(parts.filter(Boolean).map((part) => {
      const copy = part.cloneNode(true)
      copy.querySelectorAll?.('input,select,textarea,button').forEach((control) => control.remove())
      return copy.textContent
    }).join(' '))
  }
  const traits = {
    testId: (el) => tidy(el.getAttribute('data-testid') || el.getAttribute('data-test-id')),
    name: (el) => tidy(el.getAttribute('name')),
    ariaLabel: (el) => tidy(el.getAttribute('aria-label')),
    labelText: labelled,
    text: (el) => el.matches('input[type="submit" i],input[type="button" i]') ? tidy(el.value, 256)
      : writes(el) || el.matches('input,select') ? '' : tidy(shown(el), 256),
    role: (el) => tidy(role(el), 64),
  }
  const weights = { testId: 32, name: 16, ariaLabel: 8, labelText: 4, text: 2, role: 1 }
  const anchor = (el, read = false) => {
    const made = { css: selector(el), urlPattern: text(location.origin + location.pathname, 1024) }
    for (const key in traits) if (!(read && key === 'text')) made[key] = traits[key](el)
    for (const key in made) if (!made[key]) delete made[key]
    return made
  }
  const score = (el, wanted) => {
    let sum = 0
    for (const key in weights) if (wanted[key] && traits[key](el) === tidy(wanted[key], key === 'text' ? 256 : key === 'role' ? 64 : 512)) sum += weights[key]
    return sum
  }
  // A selector that fits one element wins. One that only counts positions must also agree with what the element is.
  const resolve = (wanted) => {
    let exact = []
    try {
      if (wanted.css) exact = Array.from(document.querySelectorAll(wanted.css))
    } catch {
      console.warn('Recorded selector is not valid')
    }
    const known = Object.keys(weights).some((key) => key !== 'role' && wanted[key])
    if (exact.length === 1 && (!known || !wanted.css.includes(':nth-child(') || score(exact[0], wanted) > 1)) return { el: exact[0] }
    const pool = exact.length > 1 ? exact
      : document.querySelectorAll(interactive + ',[data-testid],[data-test-id],[name],[aria-label],table,ul,ol,h1,h2,h3,h4')
    let best = []
    let top = 1
    for (const el of pool) {
      const sum = visible(el) ? score(el, wanted) : 0
      if (sum > top) [best, top] = [[el], sum]
      else if (sum === top && sum > 1) best.push(el)
    }
    return best.length === 1 ? { el: best[0] } : { reason: best.length || exact.length > 1 ? 'ambiguous' : 'not_found' }
  }
  const fill = (el, value, clear) => {
    el.focus()
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const prototype = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(el, (clear ? '' : el.value) + value)
    } else if (el.isContentEditable) el.textContent = (clear ? '' : el.textContent) + value
    else return false
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  }
  // Keeps one reply well below the size the app accepts.
  let left = 200 * 1024
  let truncated = false
  const read = (el, attribute) => {
    if (!el || secret(el)) return null
    let value = attribute ? el.getAttribute(attribute) : el.matches('input,textarea,select') ? el.value : tidy(shown(el), 65536)
    if (attribute === 'value' && 'value' in el) value = el.value
    if (value === null) return null
    if (attribute === 'href' || attribute === 'src') value = new URL(value, document.baseURI).href
    const result = text(value, Math.min(65536, Math.max(left, 0)))
    if (result.length < value.length) truncated = true
    left -= new TextEncoder().encode(result).length + 16
    return result
  }
  const within = (el, css) => css ? el.querySelector(css) : el
  const items = (list) => {
    if (list.length > 1000) truncated = true
    return Array.from(list).slice(0, 1000)
  }
  const collect = (list, make) => {
    const result = []
    for (const el of items(list)) {
      if (left <= 0) { truncated = true; break }
      result.push(make(el))
    }
    return result
  }
  const extract = (op, el) => {
    const record = (item) => Object.fromEntries(op.columns.map((c) => [c.key, read(within(item, c.selector), c.attribute)]))
    if (op.mode === 'list') {
      const list = op.itemSelector ? el.querySelectorAll(op.itemSelector) : el.children
      return collect(list, (item) => op.columns?.length ? record(item) : read(item, op.attribute))
    }
    if (op.mode !== 'table') return read(el, op.mode === 'single_attr' ? op.attribute : undefined)
    const table = el.closest('table') ?? el.querySelector('table') ?? el
    const rows = Array.from(op.itemSelector ? table.querySelectorAll(op.itemSelector) : table.rows ?? table.querySelectorAll('[role="row"]'))
    if (op.columns?.length) return { headers: op.columns.map((c) => c.key), rows: collect(rows.filter((row) => !row.closest('thead')), record) }
    const cells = (row) => Array.from(row.querySelectorAll(':scope>td,:scope>th,:scope>[role$="cell"],:scope>[role$="header"]'))
    const head = rows.find((row) => cells(row).length && cells(row).every((cell) => cell.matches('th,[role="columnheader"]')))
    const width = Math.min(64, rows.reduce((most, row) => Math.max(most, cells(row).length), 0))
    const headers = []
    for (let i = 0; i < width; i++) {
      const name = tidy(head && cells(head)[i] && shown(cells(head)[i]), 128) || 'column' + (i + 1)
      let free = name
      for (let n = 2; headers.includes(free); n++) free = name + '_' + n
      headers.push(free)
    }
    return { headers, rows: collect(rows.filter((row) => row !== head && cells(row).length), (row) => {
      const own = cells(row)
      return Object.fromEntries(headers.map((name, i) => [name, read(own[i])]))
    }) }
  }
  const act = () => {
    const op = request.op
    const fail = (reason) => reply({ ok: false, reason })
    if (op.kind === 'wait') {
      return reply({ ok: (!op.urlContains || location.href.includes(op.urlContains)) &&
        (!op.text || shown(document.body).includes(op.text)) && (!op.anchor || Boolean(resolve(op.anchor).el)) })
    }
    let found = { el: document.activeElement ?? document.body }
    if (request.selector) {
      try {
        found = { el: document.querySelector(request.selector) }
      } catch {
        found = {}
      }
    } else if (op.anchor) found = resolve(op.anchor)
    const el = found.el
    if (!el) return fail(found.reason ?? 'not_found')
    if (op.kind === 'extract') {
      if (secret(el)) return fail('password_field')
      const value = extract(op, el)
      return value === null ? fail('no_value') : reply({ ok: true, value, truncated })
    }
    if (el.matches(':disabled')) return fail('not_ready')
    el.scrollIntoView({ block: 'center' })
    if (op.kind === 'click') {
      if (!el.isConnected || el.matches(':disabled') || !visible(el)) return fail('not_ready')
      const urlBefore = location.href
      try {
        el.click()
      } catch (err) {
        return reply({ ok: false, reason: 'click_failed', error: text(err?.message ?? err, 256) })
      }
      return reply({ ok: true, clicked: true, urlBefore, urlAfter: location.href })
    }
    if (secret(el) && (op.kind === 'type' || op.key?.length === 1)) return fail('password_field')
    if (op.kind === 'type') return writes(el) && !el.readOnly ? reply({ ok: fill(el, op.text, op.clear) }) : fail('not_ready')
    if (op.kind === 'select') {
      const option = el instanceof HTMLSelectElement &&
        (Array.from(el.options).find((o) => o.value === op.value) ?? Array.from(el.options).find((o) => tidy(o.text) === tidy(op.value)))
      if (!option) return fail('no_option')
      el.value = option.value
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return reply({ ok: true })
    }
    if (op.kind === 'check') {
      try {
        if ((el.checked ?? el.getAttribute('aria-checked') === 'true') !== op.checked) el.click()
      } catch (err) {
        return reply({ ok: false, reason: 'click_failed', error: text(err?.message ?? err, 256) })
      }
      return reply({ ok: true })
    }
    if (op.kind !== 'key') return fail('not_ready')
    try {
      el.focus()
      const init = { key: op.key, code: op.key, bubbles: true, cancelable: true }
      const go = el.dispatchEvent(new KeyboardEvent('keydown', init))
      el.dispatchEvent(new KeyboardEvent('keyup', init))
      if (go && op.submit && el.form) el.form.requestSubmit()
    } catch (err) {
      return reply({ ok: false, reason: 'key_failed', error: text(err?.message ?? err, 256) })
    }
    return reply({ ok: true })
  }
  const recorded = (record, event) => post({ type: 'record', token: record, event })
  const recorder = () => {
    if (!request.enabled || request.fresh) document.dispatchEvent(new Event('orca-lite-recorder-stop'))
    // Both ends of a page load ask for a recorder; the first one stays.
    if (!request.enabled || !document.dispatchEvent(new Event('orca-lite-recorder-ping', { cancelable: true }))) return
    const controller = new AbortController()
    const options = { capture: true, signal: controller.signal }
    const passwords = new WeakSet()
    const notice = (root) => root.querySelectorAll?.('input[type="password" i]').forEach((el) => passwords.add(el))
    const observer = new MutationObserver((changes) => {
      for (const change of changes) {
        if (change.type === 'attributes' && change.oldValue?.toLowerCase() === 'password') passwords.add(change.target)
        for (const node of change.addedNodes) {
          if (node instanceof HTMLInputElement && node.type === 'password') passwords.add(node)
          notice(node)
        }
      }
    })
    observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['type'], attributeOldValue: true })
    notice(document)
    const hidden = (el) => secret(el) || passwords.has(el)
    const once = new Set()
    const say = (event) => recorded(request.token, event)
    const sayOnce = (kind) => {
      if (!once.has(kind)) say({ kind })
      once.add(kind)
    }
    const fields = (el) => Array.from((el.form ?? document).querySelectorAll('input')).filter((field) => el.form ? field.form === el.form : !field.form)
    const loginField = (el) => fields(el).some((field) => hidden(field) && visible(field))
    // The vault fills in the name along with the password.
    const isUser = (el) => el instanceof HTMLInputElement && loginField(el) &&
      fields(el).filter((field) => !hidden(field) && ['text', 'email', 'tel'].includes(field.type) && visible(field)).length === 1
    const picking = () => document.querySelector('[data-orca-lite-picker]')
    let typing = null
    let entered = null
    let loose = false
    const flush = () => {
      const el = typing
      typing = null
      if (el && !hidden(el) && !isUser(el)) say({ kind: 'type', anchor: anchor(el), text: text(el.value ?? shown(el), 16384) })
    }
    const listen = (type, handle) => window.addEventListener(type, (event) => {
      if (event.isTrusted && event.target instanceof Element && !picking()) handle(event.target, event)
    }, options)
    listen('input', (el) => {
      if (!writes(el)) return
      if (hidden(el)) {
        typing = null
        loose = !el.form
        return sayOnce('password_detected')
      }
      if (/one-time-code|cc-/i.test(el.autocomplete ?? '')) return sayOnce('skipped')
      if (typing !== el) flush()
      typing = el
    })
    listen('change', (el) => {
      if (el instanceof HTMLSelectElement) return say({ kind: 'select', anchor: anchor(el), value: text(el.value, 1024) })
      if (el.matches('input[type="checkbox" i],input[type="radio" i]')) return say({ kind: 'check', anchor: anchor(el), checked: el.checked })
      flush()
    })
    listen('focusout', flush)
    listen('keydown', (el, event) => {
      if (event.key !== 'Enter' || event.isComposing || !(el instanceof HTMLInputElement) || !writes(el)) return
      flush()
      entered = { form: el.form, at: event.timeStamp }
      if (loginField(el)) return sayOnce('password_detected')
      say({ kind: 'key', anchor: anchor(el), key: 'Enter', submit: Boolean(el.form) })
    })
    listen('click', (target, event) => {
      flush()
      const el = target.closest('button,a[href],input,select,textarea,[role],[contenteditable],summary,label') ?? target
      const control = el instanceof HTMLLabelElement ? el.control : el
      if (control && (writes(control) || control.matches('select,option,input[type="checkbox" i],input[type="radio" i],input[type="file" i]'))) return
      const submits = el.form && el.type === 'submit'
      // The browser clicks the button itself when Enter sends the form.
      if (submits && event.detail === 0 && entered?.form === el.form && event.timeStamp - entered.at < 200) return
      if (submits && loginField(el)) return sayOnce('password_detected')
      if (loose && el.matches('button,input,[role="button"]')) return void (loose = false)
      say({ kind: 'click', anchor: anchor(el) })
    })
    window.addEventListener('pagehide', flush, options)
    document.addEventListener('orca-lite-recorder-ping', (event) => event.preventDefault(), options)
    document.addEventListener('orca-lite-recorder-stop', () => {
      flush()
      observer.disconnect()
      controller.abort()
    }, options)
  }
  const picker = () => {
    document.dispatchEvent(new Event('orca-lite-picker-stop'))
    if (!request.enabled) return
    const host = document.createElement('div')
    host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important'
    host.setAttribute('data-orca-lite-picker', '')
    const shadow = host.attachShadow({ mode: 'closed' })
    const box = document.createElement('div')
    box.style.cssText = 'position:fixed;pointer-events:none;outline:2px solid #171717;box-shadow:inset 0 0 0 2px #fff'
    shadow.append(box)
    document.documentElement.append(host)
    const controller = new AbortController()
    const options = { capture: true, signal: controller.signal }
    let count = 0
    const pins = []
    const place = () => {
      for (const [el, pin] of pins) {
        const { x, y } = rect(el)
        Object.assign(pin.style, { left: x + 'px', top: y + 'px', display: el.isConnected ? 'block' : 'none' })
      }
    }
    const addPin = (el) => {
      const pin = document.createElement('span')
      pin.style.cssText = 'position:fixed;pointer-events:none;border:1px solid #fff;border-radius:999px;background:#171717;color:#fff;font:600 12px/20px system-ui;padding:0 6px'
      pin.textContent = '#' + (++count)
      shadow.append(pin)
      pins.push([el, pin])
    }
    for (const css of request.selectors) {
      try {
        const el = document.querySelector(css)
        if (el) addPin(el)
      } catch {
        console.warn('Browser pin selector is no longer valid')
      }
    }
    place()
    document.addEventListener('orca-lite-picker-stop', () => {
      controller.abort()
      host.remove()
    }, { once: true, signal: controller.signal })
    window.addEventListener('scroll', place, options)
    window.addEventListener('resize', place, options)
    window.addEventListener('pointermove', (event) => {
      if (!(event.target instanceof Element)) return
      const { x, y, width, height } = rect(event.target)
      Object.assign(box.style, { left: x + 'px', top: y + 'px', width: width + 'px', height: height + 'px' })
    }, options)
    window.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopImmediatePropagation()
      const el = event.target
      if (!(el instanceof Element) || count >= 100) return
      if (request.extract) {
        if (secret(el)) return
        const table = el.closest('table')
        const list = el.closest('li')?.closest('ul,ol')
        // Later listeners of this same click still see the picker.
        setTimeout(() => host.remove())
        controller.abort()
        return post({ type: 'extract_pick', token: request.extract, anchor: anchor(table ?? list ?? el, true), mode: table ? 'table' : list ? 'list' : 'single_text' })
      }
      const css = selector(el)
      if (!css) return
      const index = Array.from(document.querySelectorAll(interactive)).indexOf(el)
      addPin(el)
      place()
      post({ type: 'pin_select', pin: { url: location.href, title: text(document.title, 512),
        selector: css, textSnippet: label(el), rect: rect(el), ref: '@e' + (index < 0 ? 1000000 + count : index + 1) } })
    }, options)
  }
  const findInPage = () => {
    const clearMarks = () => {
      const marks = Array.from(document.querySelectorAll('mark[data-orca-find]'))
      const parents = new Set()
      for (const m of marks) {
        const p = m.parentNode
        if (!p) continue
        parents.add(p)
        p.replaceChild(document.createTextNode(m.textContent ?? ''), m)
      }
      for (const p of parents) p.normalize?.()
      document.querySelector('style[data-orca-find-style]')?.remove()
      delete document.__orcaFind
    }
    const query = String(request.query ?? '').slice(0, 256)
    const dir = request.direction === 'prev' ? -1 : 1
    if (request.clear || !query) {
      clearMarks()
      return reply({ query: '', total: 0, current: 0 })
    }
    const existing = Array.from(document.querySelectorAll('mark[data-orca-find]'))
    if (document.__orcaFind?.query === query && existing.length > 0) {
      const prev = document.__orcaFind.index
      if (existing[prev]) existing[prev].removeAttribute('data-orca-find-active')
      const next = (prev + dir + existing.length) % existing.length
      document.__orcaFind.index = next
      existing[next].setAttribute('data-orca-find-active', '1')
      existing[next].scrollIntoView?.({ block: 'center', inline: 'nearest' })
      return reply({ query, total: existing.length, current: next + 1 })
    }
    clearMarks()
    if (!document.body) return reply({ query, total: 0, current: 0 })
    const style = document.createElement('style')
    style.setAttribute('data-orca-find-style', '1')
    style.textContent = 'mark[data-orca-find]{background:#fef08a!important;color:#171717!important;border-radius:2px!important;padding:0!important}mark[data-orca-find][data-orca-find-active="1"]{background:#f97316!important;color:#ffffff!important;outline:2px solid #ea580c!important}'
    ;(document.head || document.documentElement).appendChild(style)
    const needle = query.toLowerCase()
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    const nodes = []
    for (let node = walker.nextNode(); node && nodes.length < 15000; node = walker.nextNode()) {
      const parent = node.parentElement
      if (!parent || parent.closest('script,style,noscript,input,textarea,select,option,svg,canvas,[contenteditable],[data-orca-lite-picker],[hidden],[aria-hidden="true" i]')) continue
      if (!visible(parent)) continue
      if ((node.data || '').toLowerCase().includes(needle)) nodes.push(node)
    }
    const marks = []
    const MAX_MATCHES = 500
    for (const node of nodes) {
      if (marks.length >= MAX_MATCHES) break
      const raw = node.data
      const lower = raw.toLowerCase()
      let offset = 0
      const frag = document.createDocumentFragment()
      let matched = false
      while (marks.length < MAX_MATCHES) {
        const idx = lower.indexOf(needle, offset)
        if (idx < 0) break
        matched = true
        if (idx > offset) frag.appendChild(document.createTextNode(raw.slice(offset, idx)))
        const mark = document.createElement('mark')
        mark.setAttribute('data-orca-find', '1')
        mark.textContent = raw.slice(idx, idx + query.length)
        frag.appendChild(mark)
        marks.push(mark)
        offset = idx + query.length
      }
      if (matched) {
        if (offset < raw.length) frag.appendChild(document.createTextNode(raw.slice(offset)))
        node.parentNode?.replaceChild(frag, node)
      }
    }
    if (!marks.length) {
      style.remove()
      return reply({ query, total: 0, current: 0 })
    }
    const startIdx = dir < 0 ? marks.length - 1 : 0
    marks[startIdx].setAttribute('data-orca-find-active', '1')
    marks[startIdx].scrollIntoView?.({ block: 'center', inline: 'nearest' })
    document.__orcaFind = { query, index: startIdx }
    return reply({ query, total: marks.length, current: startIdx + 1 })
  }
  try {
    if (request.action === 'picker') return picker()
    if (request.action === 'recorder') return recorder()
    if (request.action === 'act') return act()
    if (request.action === 'find') return findInPage()
    if (request.action === 'challenge') {
      const shownVisible = (el) => el && visible(el) && !el.closest('[hidden],[inert]') && getComputedStyle(el).opacity !== '0'
      const all = (css) => Array.from(document.querySelectorAll(css)).filter(shownVisible)
      const isPassiveRecaptchaV3 = (el) => {
        if (!el) return false
        if (el.matches?.('.grecaptcha-badge,.g-recaptcha-response') || el.closest?.('.grecaptcha-badge')) return true
        if (el.tagName === 'IFRAME') {
          const src = String(el.getAttribute('src') || '')
          if (/recaptcha\/(?:api2|enterprise)\/bframe/i.test(src)) return false
          if (/recaptcha\/(?:api2|enterprise)\/anchor/i.test(src)) {
            const r = el.getBoundingClientRect()
            if (/[?&]size=invisible\b/i.test(src) || (r.width > 0 && r.width < 10) || (r.height > 0 && r.height < 10)) return true
          }
        }
        if ((el.getAttribute('data-size') || '').toLowerCase() === 'invisible') return true
        if (el.matches?.('button,input[type="submit" i]') && el.hasAttribute('data-sitekey') && !el.closest('.h-captcha,.cf-turnstile')) return true
        return false
      }
      const captcha = '.g-recaptcha,.h-captcha,.cf-turnstile,[data-sitekey],iframe[src*="recaptcha" i],iframe[src*="hcaptcha" i],iframe[src*="turnstile" i],iframe[src*="challenges.cloudflare" i],[id*="captcha" i],[class*="captcha" i],[name*="captcha" i]'
      const captchaNodes = all(captcha).filter((el) => !isPassiveRecaptchaV3(el))
      let bodyText = document.body ? shown(document.body) : ''
      for (const b of document.querySelectorAll('.grecaptcha-badge')) {
        const bt = (shown(b) || '').trim()
        if (bt) bodyText = bodyText.replace(bt, '')
      }
      if (captchaNodes.length || /verify (?:that )?you are human|i'?m not a robot|보안\s*문자|사람인지 확인/i.test(bodyText)) return reply({ challenge: 'captcha_detected' })
      const otp = /(?:^|[^a-z])(?:t?otp|2fa|mfa)|two[\s-]*factor|verification[\s_-]*code|authenticator|인증\s*번호|2\s*단계\s*인증/i
      const passwords = all('input[type="password" i]')
      const twoFactor = all('input').some((el) => {
        const hint = [el.name, el.id, el.placeholder, el.getAttribute('aria-label'), ...Array.from(el.labels || [], (l) => l.textContent)].join(' ')
        return el.autocomplete === 'one-time-code' ||
          (otp.test(hint) && (!passwords.length || el.required || el === document.activeElement || !el.disabled && !el.readOnly))
      })
      if (twoFactor || (!passwords.length && all('h1,h2,h3,h4,h5,h6,[role="heading"]').some((el) => otp.test(el.textContent)))) return reply({ challenge: 'two_factor_detected' })
      return reply({ challenge: null })
    }
    if (request.action === 'page_context') {
      const limit = request.max_chars
      const activeSecret = document.activeElement && secret(document.activeElement)
      const rawSelection = !activeSecret ? String(window.getSelection?.()?.toString?.() ?? '').replace(/\s+/g, ' ').trim() : ''
      const selectionText = rawSelection ? Array.from(rawSelection).slice(0, Math.min(2000, limit)).join('') : ''
      const vpW = window.innerWidth || 1280
      const vpH = window.innerHeight || 900
      const inViewport = (el) => {
        const r = el.getBoundingClientRect()
        if (r.width === 0 && r.height === 0) return false
        return r.bottom > 0 && r.top < vpH && r.right > 0 && r.left < vpW
      }
      const viewportParts = []
      const otherParts = []
      let viewportChars = 0
      let otherChars = 0
      let totalBodyChars = 0
      let scanned = 0
      let scanOverflow = false
      if (document.body) {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (++scanned > 20000) { scanOverflow = true; break }
          const parent = node.parentElement
          if (!parent || parent.closest('script,style,noscript,input,textarea,select,[hidden],[aria-hidden="true" i],[data-orca-lite-picker]')) continue
          const style = getComputedStyle(parent)
          if (!parent.getClientRects().length || style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') continue
          const content = node.data.replace(/\s+/g, ' ').trim()
          if (!content) continue
          const chars = Array.from(content)
          totalBodyChars += chars.length + (totalBodyChars > 0 ? 1 : 0)
          if (inViewport(parent)) {
            if (viewportChars <= limit) {
              const take = chars.slice(0, Math.max(0, limit + 1 - viewportChars))
              if (viewportParts.length) viewportChars++
              viewportChars += take.length
              viewportParts.push(take.join(''))
            }
          } else if (otherChars <= limit) {
            const take = chars.slice(0, Math.max(0, limit + 1 - otherChars))
            if (otherParts.length) otherChars++
            otherChars += take.length
            otherParts.push(take.join(''))
          }
        }
      }
      const headings = []
      if (document.body) {
        for (const h of document.querySelectorAll('h1,h2,h3')) {
          if (headings.length >= 12) break
          if (!visible(h) || h.closest('[hidden],[aria-hidden="true" i]')) continue
          const labelText = tidy(shown(h), 120)
          if (labelText) headings.push(h.tagName.toLowerCase() + ': ' + labelText)
        }
      }
      const tableSummaries = []
      if (document.body) {
        for (const tbl of document.querySelectorAll('table')) {
          if (tableSummaries.length >= 3) break
          if (!visible(tbl) || tbl.closest('[hidden],[aria-hidden="true" i]')) continue
          const headers = Array.from(tbl.querySelectorAll('th')).slice(0, 8).map((th) => tidy(shown(th), 48)).filter(Boolean)
          const rowCount = tbl.rows?.length ?? tbl.querySelectorAll('tr').length
          tableSummaries.push((headers.length ? headers.join(' | ') : 'table') + ' (' + rowCount + ' rows)')
        }
      }
      const keyLinks = []
      if (document.body) {
        for (const a of document.querySelectorAll('a[href]')) {
          if (keyLinks.length >= 10) break
          if (!visible(a) || a.closest('[hidden],[aria-hidden="true" i]')) continue
          let href = ''
          try {
            const u = new URL(a.getAttribute('href'), document.baseURI)
            if (u.protocol === 'http:' || u.protocol === 'https:') href = u.href
          } catch {}
          const t = tidy(shown(a), 80)
          if (t && href) keyLinks.push(t + ' (' + text(href, 180) + ')')
        }
      }
      const sections = []
      let used = 0
      const pushSection = (chunk) => {
        if (!chunk) return false
        const sep = sections.length ? '\n\n' : ''
        const avail = limit - used - sep.length
        if (avail <= 0) return true
        const chars = Array.from(chunk)
        if (chars.length <= avail) {
          sections.push(sep + chunk)
          used += sep.length + chars.length
          return false
        }
        sections.push(sep + chars.slice(0, avail).join(''))
        used = limit
        return true
      }
      let wasTruncated = scanOverflow
      if (selectionText) {
        wasTruncated = pushSection('[Selected text]\n' + selectionText) || wasTruncated
      }
      const vpText = viewportParts.join(' ')
      const restText = otherParts.join(' ')
      if (vpText && restText) {
        wasTruncated = pushSection(vpText) || wasTruncated
        wasTruncated = pushSection(restText) || wasTruncated
      } else if (vpText || restText) {
        wasTruncated = pushSection(vpText || restText) || wasTruncated
      }
      const structLines = []
      if (headings.length) structLines.push('Headings: ' + headings.join(' ; '))
      if (tableSummaries.length) structLines.push('Tables: ' + tableSummaries.join(' ; '))
      if (keyLinks.length) structLines.push('Links: ' + keyLinks.join(' ; '))
      if (structLines.length && (limit - used >= 40 || used === 0)) {
        const structBlock = '[Page structure]\n' + structLines.join('\n')
        const sepLen = sections.length ? 2 : 0
        const avail = limit - used - sepLen
        if (avail > 0) {
          const chars = Array.from(structBlock)
          sections.push((sections.length ? '\n\n' : '') + chars.slice(0, avail).join(''))
          used += sepLen + Math.min(chars.length, avail)
        }
      }
      const finalText = Array.from(sections.join('')).slice(0, limit).join('')
      if (totalBodyChars > limit || (rawSelection.length > selectionText.length)) wasTruncated = true
      const canvasOnly = totalBodyChars === 0 && !selectionText && Boolean(document.querySelector('canvas,svg'))
      return reply({
        text: finalText,
        truncated: wasTruncated,
        selection: selectionText || null,
        hasSelection: Boolean(selectionText),
        viewportChars,
        totalBodyChars,
        headings,
        tableCount: tableSummaries.length,
        linkCount: keyLinks.length,
        canvasOnly,
      })
    }
    if (request.action === 'snapshot') {
      const nodes = document.querySelectorAll(interactive)
      const elements = []
      let truncated = nodes.length > request.max_elements
      for (let i = 0; i < Math.min(nodes.length, request.max_elements); i++) {
        const el = nodes[i]
        const css = selector(el)
        if (!css) { truncated = true; continue }
        elements.push({ ref: '@e' + (i + 1), selector: css, tag: text(el.localName, 64), role: text(role(el), 64), text: label(el), rect: rect(el) })
      }
      return reply({ elements, truncated })
    }
    const el = request.target ? document.querySelector(request.target) : window
    if (!el) return reply({ ok: false })
    if (request.record && request.target) {
      if (secret(el)) recorded(request.record, { kind: 'password_detected' })
      else if (request.action === 'click') recorded(request.record, { kind: 'click', anchor: anchor(el) })
    }
    if (request.action === 'click') el.click()
    if (request.action === 'scroll') el.scrollBy(request.dx, request.dy)
    if (request.action === 'type') {
      if (!fill(el, request.text, request.clear)) return reply({ ok: false })
      if (request.record && !secret(el)) recorded(request.record, { kind: 'type', anchor: anchor(el), text: text(el.value ?? shown(el), 16384) })
    }
    reply({ ok: true })
  } catch {
    reply({ ok: false })
  }
})
