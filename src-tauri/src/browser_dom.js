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
  const post = (msg) => window.ipc.postMessage(JSON.stringify(msg))
  const reply = (result) => post({ type: 'rpc_reply', reqId, result })
  const picker = () => {
    document.dispatchEvent(new Event('orca-lite-picker-stop'))
    if (!request.enabled) return
    const host = document.createElement('div')
    host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important'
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
      const css = selector(el)
      if (!css) return
      const index = Array.from(document.querySelectorAll(interactive)).indexOf(el)
      addPin(el)
      place()
      post({ type: 'pin_select', pin: { url: location.href, title: text(document.title, 512),
        selector: css, textSnippet: label(el), rect: rect(el), ref: '@e' + (index < 0 ? 1000000 + count : index + 1) } })
    }, options)
  }
  try {
    if (request.action === 'picker') return picker()
    if (request.action === 'page_context') {
      const limit = request.max_chars
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
      const parts = []
      let count = 0
      let scanned = 0
      for (let node = walker.nextNode(); node && count <= limit && ++scanned <= 20000; node = walker.nextNode()) {
        const parent = node.parentElement
        if (!parent || parent.closest('script,style,noscript,input,textarea,select,[hidden],[aria-hidden="true" i]')) continue
        const style = getComputedStyle(parent)
        if (!parent.getClientRects().length || style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') continue
        const content = node.data.replace(/\s+/g, ' ').trim()
        if (!content) continue
        const piece = Array.from(content.slice(0, (limit + 1) * 2)).slice(0, limit + 1)
        if (parts.length) count++
        count += piece.length
        parts.push(piece.join(''))
      }
      return reply({ text: Array.from(parts.join(' ')).slice(0, limit).join(''), truncated: count > limit || scanned > 20000 })
    }
    if (request.action === 'snapshot') {
      const nodes = document.querySelectorAll(interactive)
      const elements = []
      let truncated = nodes.length > request.max_elements
      for (let i = 0; i < Math.min(nodes.length, request.max_elements); i++) {
        const el = nodes[i]
        const css = selector(el)
        if (!css) { truncated = true; continue }
        const tag = el.localName
        const role = el.getAttribute('role') || ({ a: 'link', textarea: 'textbox', select: 'combobox',
          input: ({ checkbox: 'checkbox', radio: 'radio', submit: 'button' })[el.type] || 'textbox' })[tag] || tag
        elements.push({ ref: '@e' + (i + 1), selector: css, tag: text(tag, 64), role: text(role, 64), text: label(el), rect: rect(el) })
      }
      return reply({ elements, truncated })
    }
    const el = request.target ? document.querySelector(request.target) : window
    if (!el) return reply({ ok: false })
    if (request.action === 'click') el.click()
    if (request.action === 'scroll') el.scrollBy(request.dx, request.dy)
    if (request.action === 'type') {
      el.focus()
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        const prototype = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype
        Object.getOwnPropertyDescriptor(prototype, 'value').set.call(el, (request.clear ? '' : el.value) + request.text)
      } else if (el.isContentEditable) el.textContent = (request.clear ? '' : el.textContent) + request.text
      else return reply({ ok: false })
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: request.text }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    }
    reply({ ok: true })
  } catch {
    reply({ ok: false })
  }
})
