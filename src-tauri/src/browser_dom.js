((request, reqId) => {
  const interactive = 'button,a[href],input,textarea,select,[role],[contenteditable],[tabindex],summary'
  const text = (value, bytes) => {
    const encoder = new TextEncoder()
    let result = String(value ?? '').slice(0, bytes)
    while (encoder.encode(result).length > bytes) result = result.slice(0, Math.floor(result.length * 0.8))
    return result
  }
  const tidy = (value, bytes = 512) => text(String(value ?? '').replace(/\s+/g, ' ').trim(), bytes)
  const labelled = (el) => {
    const parts = Array.from(el.labels ?? [])
    for (const id of (el.getAttribute?.('aria-labelledby') || '').split(/\s+/)) parts.push(id && document.getElementById(id))
    return tidy(parts.filter(Boolean).map((part) => {
      const copy = part.cloneNode(true)
      copy.querySelectorAll?.('input,select,textarea,button').forEach((control) => control.remove())
      return copy.textContent
    }).join(' '))
  }
  const secret = (el) => el instanceof HTMLInputElement && (el.type === 'password' || /\b(?:current|new)-password\b/i.test(el.autocomplete))
  const isSensitiveField = (el) => {
    if (!el || !(el instanceof Element)) return false
    if (secret(el)) return true
    if (el.hasAttribute?.('data-sensitive') || el.closest?.('[data-sensitive]')) return true
    const ac = String(el.getAttribute?.('autocomplete') || '')
    if (/password|one-time-code|cc-/i.test(ac)) return true
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable) {
      const rawHint = [
        el.name,
        el.id,
        el.getAttribute?.('aria-label'),
        el.getAttribute?.('placeholder'),
        el.getAttribute?.('data-testid'),
        el.getAttribute?.('data-test-id'),
        labelled(el),
      ].join(' ')
      const hint = rawHint.replace(/([a-z])([A-Z])/g, '$1 $2')
      if (/password|passwd|passphrase|passcode|pwd|secret|비밀번호|암호|패스워드|보안카드|인증번호/i.test(hint)) return true
      if (/(?:^|[^a-z])(?:pin|otp|cvv|cvc)(?:$|[^a-z])/i.test(hint)) return true
    }
    return false
  }
  const KO_SENSITIVE = [
    '결제', '구매하기', '구매 확정', '구매확정', '주문 확정', '주문확정', '주문하기',
    '송금', '계좌이체', '계좌 이체', '이체하기', '계정 삭제', '계정삭제',
    '회원 탈퇴', '회원탈퇴', '탈퇴하기', '영구 삭제', '영구삭제', '최종 제출', '최종제출',
  ]
  const EN_SENSITIVE = [
    'checkout', 'check out', 'place order', 'complete purchase', 'complete order',
    'pay now', 'make payment', 'confirm payment', 'submit payment', 'wire transfer',
    'bank transfer', 'send money', 'delete account', 'remove account', 'close account',
    'permanently delete', 'final submit', 'purchase now', 'buy now',
  ]
  const isSensitiveActionText = (raw) => {
    const src = String(raw ?? '')
    if (!src) return false
    if (KO_SENSITIVE.some((mark) => src.includes(mark))) return true
    const norm = src.toLowerCase().replace(/[-_/]+/g, ' ').replace(/\s+/g, ' ')
    return EN_SENSITIVE.some((phrase) => norm.includes(phrase))
  }
  const label = (el) => isSensitiveField(el) ? '' : text(el.getAttribute('aria-label') || el.getAttribute('placeholder') ||
    el.innerText || el.getAttribute('title'), 512)
  const sensitiveElText = (el) => {
    if (!el || !(el instanceof Element) || isSensitiveField(el)) return ''
    return [
      label(el),
      tidy(el.innerText ?? el.textContent, 512),
      el.getAttribute?.('aria-label') || '',
      el.getAttribute?.('title') || '',
      el.matches?.('input[type="submit" i],input[type="button" i]') ? (el.value || '') : '',
      el.id || '',
      el.getAttribute?.('name') || '',
      el.getAttribute?.('data-testid') || '',
      el.getAttribute?.('href') || '',
      el.getAttribute?.('formaction') || '',
    ].join(' ')
  }
  const isSensitiveActionEl = (el) => isSensitiveActionText(sensitiveElText(el))
  const isSensitiveForm = (form) => {
    if (!form || !(form instanceof Element)) return false
    const parts = [
      form.getAttribute?.('action') || '',
      form.id || '',
      form.getAttribute?.('name') || '',
      form.getAttribute?.('aria-label') || '',
    ]
    for (const node of form.querySelectorAll('button,input[type="submit" i],input[type="button" i],[role="button"],h1,h2,h3,h4,legend')) {
      if (isSensitiveField(node)) continue
      parts.push(sensitiveElText(node))
      parts.push(tidy(node.innerText ?? node.textContent, 256))
    }
    return isSensitiveActionText(parts.join(' '))
  }
  // Frameworks number these anew on every load.
  const generated = (id) => /:r|«|^(?:_r_|radix-|headlessui-|react-|mui-|mat-|cdk-|ember|ext-|yui_|gwt-|__)|\d{4,}|(?=[a-f]*\d)[0-9a-f]{8,}/i.test(id)
  const selector = (el) => {
    const parts = []
    for (let node = el; node && parts.length < 48; node = node.parentElement) {
      if (node.id && !generated(node.id) && document.getElementById(node.id) === node) {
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
  const shown = (el) => el.innerText ?? el.textContent
  const visible = (el) => {
    const style = getComputedStyle(el)
    return el.getClientRects().length > 0 && style.visibility !== 'hidden' && style.display !== 'none'
  }
  const strictVisible = (el) => {
    if (!el || !el.isConnected) return false
    if (el.closest?.('[hidden],[inert],[aria-hidden="true" i],[data-orca-lite-picker]')) return false
    const rects = el.getClientRects()
    if (!rects.length) return false
    const style = getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false
    if (parseFloat(style.opacity || '1') === 0) return false
    if (style.clip === 'rect(0px, 0px, 0px, 0px)' || style.clipPath === 'inset(50%)' || style.clipPath === 'inset(100%)') return false
    const r = el.getBoundingClientRect()
    const hasGeom = typeof rects[0]?.width === 'number' || r.width > 0 || r.height > 0 || r.top !== 0 || r.left !== 0
    if (hasGeom && (r.width <= 0 || r.height <= 0)) return false
    if (hasGeom && (r.right < -2000 || r.left < -5000)) return false
    return true
  }
  const writes = (el) => el instanceof HTMLTextAreaElement || el.isContentEditable ||
    el instanceof HTMLInputElement && !/^(?:button|submit|reset|image|checkbox|radio|file|hidden)$/.test(el.type)
  const hasSensitiveDescendant = (node) =>
    Boolean(node && (isSensitiveField(node) || Array.from(node.querySelectorAll?.('input,textarea,[contenteditable],[data-sensitive]') ?? []).some((el) => isSensitiveField(el) && (secret(el) || strictVisible(el)))))
  const traits = {
    testId: (el) => tidy(el.getAttribute('data-testid') || el.getAttribute('data-test-id')),
    name: (el) => tidy(el.getAttribute('name')),
    ariaLabel: (el) => isSensitiveField(el) ? '' : tidy(el.getAttribute('aria-label')),
    labelText: (el) => isSensitiveField(el) ? '' : labelled(el),
    text: (el) => isSensitiveField(el) ? ''
      : el.matches('input[type="submit" i],input[type="button" i]') ? tidy(el.value, 256)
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
    const unsure = () => wanted.css.includes(':nth-child(') || (wanted.css.match(/#(?:\\.|[\w-])+/g) ?? []).some((id) => generated(id.slice(1).replace(/\\/g, '')))
    // "Inbox (3)" is still the inbox when it says "Inbox (12)".
    const counted = (value) => tidy(value, 256).replace(/\d+/g, '#')
    const alike = (el) => Boolean(wanted.text && wanted.role) && traits.role(el) === tidy(wanted.role, 64) && counted(traits.text(el)) === counted(wanted.text)
    if (exact.length === 1 && (!known || !unsure() || score(exact[0], wanted) > 1 || alike(exact[0]))) return { el: exact[0] }
    const tag = /^[a-z][a-z0-9]*$/.test(wanted.role ?? '') ? ',' + wanted.role : ''
    const pool = exact.length > 1 ? exact
      : document.querySelectorAll(interactive + ',[data-testid],[data-test-id],[name],[aria-label],table,ul,ol,h1,h2,h3,h4' + tag)
    let best = []
    let top = 1
    for (const el of pool) {
      const sum = visible(el) ? score(el, wanted) : 0
      if (sum > top) [best, top] = [[el], sum]
      else if (sum === top && sum > 1) best.push(el)
    }
    return best.length === 1 ? { el: best[0] } : { reason: best.length || exact.length > 1 ? 'ambiguous' : 'not_found' }
  }
  const KEY_CODES = { Enter: 13, Tab: 9, Escape: 27, Space: 32, Backspace: 8, Delete: 46, Home: 36, End: 35, PageUp: 33, PageDown: 34,
    ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 }
  // Older pages only look at keyCode.
  const strike = (el, type, name) => {
    const key = name === 'Space' ? ' ' : name
    const code = KEY_CODES[name] ?? (/^[\x20-\x7e]$/.test(name) ? name.toUpperCase().charCodeAt(0) : 229)
    return el.dispatchEvent(new KeyboardEvent(type, { key, code: name, keyCode: code, which: code, bubbles: true, cancelable: true, composed: true }))
  }
  // Menus and pickers open on the press, not on the click.
  const press = (el) => {
    const { x, y, width, height } = rect(el)
    const at = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x + width / 2, clientY: y + height / 2, button: 0, detail: 1 }
    const send = (type, buttons = 0, more = {}) => {
      const pointer = type.startsWith('pointer')
      const Kind = pointer && window.PointerEvent || MouseEvent
      return el.dispatchEvent(new Kind(type, { ...at, buttons, ...(pointer ? { pointerId: 1, isPrimary: true, pointerType: 'mouse' } : {}), ...more }))
    }
    for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) {
      send(type, 0, type.endsWith('enter') ? { bubbles: false, cancelable: false } : {})
    }
    send('pointerdown', 1)
    if (send('mousedown', 1)) {
      const focusable = el.closest('button,a[href],input,textarea,select,[tabindex],[contenteditable],summary')
      if (focusable) focusable.focus({ preventScroll: true })
      else document.activeElement?.blur?.()
    }
    send('pointerup')
    send('mouseup')
    if (el.isConnected) el.click()
  }
  const fill = (el, value, clear) => {
    el.focus()
    const last = Array.from(value).at(-1) ?? 'Backspace'
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      strike(el, 'keydown', last)
      const prototype = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(el, (clear ? '' : el.value) + value)
    } else if (el.isContentEditable) {
      // Editors keep a model of their own, which only follows real editing.
      const wanted = tidy((clear ? '' : shown(el)) + value, 16384)
      const range = document.createRange()
      range.selectNodeContents(el)
      if (!clear) range.collapse(false)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      if (document.execCommand?.('insertText', false, value) && tidy(shown(el), 16384) === wanted) return true
      if (tidy(shown(el), 16384) !== wanted) el.textContent = (clear ? '' : el.textContent) + value
    } else return false
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }))
    strike(el, 'keyup', last)
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  }
  const LANDED = 'orca-lite-landed'
  // Where real input can reach the element, says so instead of doing the step here. The app sends the input and then
  // asks whether it landed. A press that would hit something else is stopped, so nothing wrong is ever clicked.
  const native = (kind, el, answer, more = {}) => {
    if (!request.native || document.visibilityState !== 'visible' || (window.visualViewport?.scale ?? 1) !== 1) return false
    let spot = {}
    if (kind === 'click') {
      // This element's click opens a file chooser of the system; as an event of ours it does not.
      if (el.matches('input[type="file" i]') || el.closest('label')?.control?.type === 'file') return false
      el.scrollIntoView({ block: 'center', behavior: 'instant' })
      const part = [el.getBoundingClientRect(), ...el.getClientRects()].find((r) => {
        if (r.width < 1 || r.height < 1) return false
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
const inner = hit?.closest(interactive + ',label')
        return hit === el || el.contains(hit) && (inner === el || !el.contains(inner))
      })
      if (!part) return false
      spot = { x: part.x + part.width / 2, y: part.y + part.height / 2 }
    } else if (document.activeElement !== el) return false
    const old = {}
    document.dispatchEvent(new CustomEvent(LANDED, { detail: old }))
    const watch = new AbortController()
    let landed = false
    const seen = (type) => window.addEventListener(type, (event) => {
      if (!event.isTrusted || landed) return
      if (kind !== 'click' || event.composedPath().includes(el)) landed = true
      else { event.preventDefault(); event.stopImmediatePropagation() }
    }, { capture: true, signal: watch.signal })
    for (const type of { click: ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'], type: ['input'], key: ['keydown'] }[kind]) seen(type)
    // The user's own clicks are never held up for long.
    setTimeout(() => watch.abort(), 6000)
    document.addEventListener(LANDED, (event) => {
      event.detail.landed = landed
      watch.abort()
      if (landed && kind === 'type') el.dispatchEvent(new Event('change', { bubbles: true }))
    }, { once: true })
    reply({ ...answer, native: { kind, focused: document.hasFocus(), ...spot, ...more } })
    return true
  }
  const keyOf = (name) => {
    const key = name === 'Space' ? ' ' : name
    const one = Array.from(key).length === 1
    return { key, code: one && name !== 'Space' ? '' : name, keyCode: KEY_CODES[name] ?? (/^[a-z0-9]$/i.test(name) ? name.toUpperCase().charCodeAt(0) : 229),
      ...(name === 'Enter' ? { insert: '\r' } : one ? { insert: key } : {}) }
  }
  // Puts the caret where the text belongs: over the old text, or behind it.
  const caret = (el, all) => {
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement && /^(?:text|search|url|tel|email|number)$/.test(el.type)) {
      if (all) el.select()
      else if (el.selectionEnd !== null) el.setSelectionRange(el.value.length, el.value.length)
      // The caret of an e-mail or number field can't be set.
      else return el.value === ''
      return true
    }
    if (!el.isContentEditable) return false
    const range = document.createRange()
    range.selectNodeContents(el)
    if (!all) range.collapse(false)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    return Boolean(selection)
  }
  const typeNatively = (el, value, clear, answer) => {
    if (!request.native || !value && !clear) return false
    el.focus()
    const last = value ? keyOf(Array.from(value).at(-1)) : keyOf('Backspace')
    delete last.insert
    return document.activeElement === el && caret(el, clear) && native('type', el, answer, { text: value, ...last })
  }
  const insertNewline = (el, wasFocused = false) => {
    el.focus()
    if (el instanceof HTMLTextAreaElement) {
      const start = wasFocused ? (el.selectionStart ?? el.value.length) : el.value.length
      const end = wasFocused ? (el.selectionEnd ?? el.value.length) : el.value.length
      const next = el.value.slice(0, start) + '\n' + el.value.slice(end)
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, next)
      try { el.setSelectionRange(start + 1, start + 1) } catch {}
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertLineBreak', data: null }))
      return true
    }
    if (el.isContentEditable) {
      el.textContent = (el.textContent ?? '') + '\n'
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertLineBreak', data: null }))
      return true
    }
    return false
  }
  const fnv1a = (str) => {
    let h = 0x811c9dc5
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i)
      h = Math.imul(h, 0x01000193)
    }
    return (h >>> 0).toString(16).padStart(8, '0')
  }
  const sanitizeHref = (el) => {
    if (!el.matches?.('a[href]')) return undefined
    try {
      const u = new URL(el.getAttribute('href'), document.baseURI)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined
      for (const k of Array.from(u.searchParams.keys())) {
        if (/pass|token|secret|key|auth/i.test(k)) u.searchParams.set(k, 'REDACTED')
      }
      return text(u.href, 256)
    } catch {
      return undefined
    }
  }
  const findOpenModals = () => {
    const seen = new Set()
    const list = []
    const candidates = document.querySelectorAll('dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"],.modal.show,.modal.open,.modal-backdrop')
    for (const el of candidates) {
      if (!strictVisible(el)) continue
      if (seen.has(el)) continue
      seen.add(el)
      list.push(el)
    }
    // Also detect custom fixed overlays with high z-index that contain buttons.
    if (list.length < 3 && document.body) {
      const vpW = window.innerWidth || 1280
      const vpH = window.innerHeight || 900
      for (const el of document.querySelectorAll('div,section,aside')) {
        if (list.length >= 5 || seen.has(el) || !strictVisible(el)) continue
        const style = getComputedStyle(el)
        const z = parseInt(style.zIndex || '0', 10)
        if ((style.position === 'fixed' || style.position === 'absolute') && z >= 100) {
          const r = el.getBoundingClientRect()
          if (r.width >= vpW * 0.15 && r.height >= vpH * 0.1 && el.querySelector('button,[role="button"]')) {
            if (!list.some((existing) => existing.contains(el) || el.contains(existing))) {
              seen.add(el)
              list.push(el)
            }
          }
        }
      }
    }
    return list.slice(0, 5)
  }
  const findModalCloseButton = (modal) => {
    if (!modal) return null
    const explicit = modal.querySelector('button[aria-label*="close" i],button[aria-label*="닫기"],button[data-dismiss],button[data-close],[role="button"][aria-label*="close" i],[role="button"][aria-label*="닫기"]')
    if (explicit && strictVisible(explicit) && !explicit.matches(':disabled')) return explicit
    const btns = Array.from(modal.querySelectorAll('button,[role="button"],a[href]')).filter((b) => strictVisible(b) && !b.matches(':disabled'))
    const closeRe = /^(?:×|✕|✖|x|close|dismiss|ok|확인|닫기|창\s*닫기|공지\s*닫기|오늘\s*하루\s*보지\s*않기|그만\s*보기|나중에)$/i
    return btns.find((b) => closeRe.test(tidy(shown(b) || b.getAttribute('aria-label') || '', 64))) || null
  }
  const rankInteractive = (maxElements) => {
    const vpW = window.innerWidth || 1280
    const vpH = window.innerHeight || 900
    const modals = findOpenModals()
    const raw = Array.from(document.querySelectorAll(interactive))
    const ranked = []
    let skipped = false
    for (let domIdx = 0; domIdx < raw.length; domIdx++) {
      const el = raw[domIdx]
      if (!strictVisible(el)) continue
      const css = selector(el)
      if (!css) { skipped = true; continue }
      const rects = el.getClientRects()
      const r = el.getBoundingClientRect()
      const hasGeom = typeof rects[0]?.width === 'number' || r.width > 0 || r.height > 0 || r.top !== 0 || r.left !== 0
      const inViewport = hasGeom ? (r.bottom > 0 && r.top < vpH && r.right > 0 && r.left < vpW) : true
      const nearViewport = !inViewport && hasGeom && r.bottom > -vpH * 1.5 && r.top < vpH * 2.5 && r.right > -vpW && r.left < vpW * 2
      const inModal = modals.some((m) => m.contains(el))
      const tier = inModal && inViewport ? 0 : inViewport ? 1 : nearViewport ? 2 : 3
      const dist = hasGeom ? Math.abs((r.top + r.height / 2) - vpH / 2) : domIdx
      ranked.push({ el, css, rect: r, inViewport, nearViewport, inModal, tier, dist, domIdx })
    }
    ranked.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier
      if (a.tier <= 1) {
        const yDiff = Math.round(a.rect.top / 8) - Math.round(b.rect.top / 8)
        if (yDiff !== 0) return yDiff
        const xDiff = Math.round(a.rect.left) - Math.round(b.rect.left)
        if (xDiff !== 0) return xDiff
      } else if (a.tier === 2) {
        if (Math.abs(a.dist - b.dist) > 16) return a.dist - b.dist
      }
      return a.domIdx - b.domIdx
    })
    const truncated = skipped || ranked.length > maxElements
    return { items: ranked.slice(0, maxElements), truncated, modals, vpW, vpH }
  }
  const collectBodySummary = (maxChars) => {
    const vpW = window.innerWidth || 1280
    const vpH = window.innerHeight || 900
    const inVp = (el) => {
      const r = el.getBoundingClientRect()
      const rects = el.getClientRects()
      const hasGeom = typeof rects[0]?.width === 'number' || r.width > 0 || r.height > 0 || r.top !== 0 || r.left !== 0
      if (!hasGeom) return true
      if (r.width <= 0 || r.height <= 0) return false
      return r.bottom > 0 && r.top < vpH && r.right > 0 && r.left < vpW
    }
    const vpParts = []
    const otherParts = []
    let vpLen = 0
    let otherLen = 0
    if (document.body) {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
      let scanned = 0
      for (let node = walker.nextNode(); node && ++scanned <= 12000; node = walker.nextNode()) {
        const parent = node.parentElement
        if (!parent || parent.closest('script,style,noscript,input,textarea,select,[hidden],[aria-hidden="true" i],[data-orca-lite-picker],[data-sensitive]')) continue
        if (isSensitiveField(parent) || !strictVisible(parent)) continue
        const chunk = (node.data || '').replace(/\s+/g, ' ').trim()
        if (!chunk) continue
        if (inVp(parent)) {
          if (vpLen < maxChars) { vpParts.push(chunk); vpLen += chunk.length + 1 }
        } else if (otherLen < maxChars) {
          otherParts.push(chunk); otherLen += chunk.length + 1
        }
      }
    }
    const combined = [vpParts.join(' '), otherParts.join(' ')].filter(Boolean).join('\n')
    return Array.from(combined).slice(0, maxChars).join('')
  }
  // Keeps one reply well below the size the app accepts.
  let left = 200 * 1024
  let truncated = false
  const read = (el, attribute) => {
    if (!el || secret(el) || isSensitiveField(el)) return null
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
    if (op.kind === 'dismiss_popup') {
      const modals = findOpenModals()
      let closeEl = null
      if (request.selector) {
        try { closeEl = document.querySelector(request.selector) } catch {}
        if (!closeEl) return fail(modals.length ? 'not_found' : 'not_in_modal')
        if (secret(closeEl) || isSensitiveField(closeEl)) return fail('password_field')
        if (isSensitiveActionEl(closeEl)) return fail('sensitive_action_confirmation')
        if (!modals.some((m) => m.contains(closeEl))) return fail('not_in_modal')
      } else if (modals.length) {
        closeEl = findModalCloseButton(modals[0])
        if (closeEl) {
          if (secret(closeEl) || isSensitiveField(closeEl)) return fail('password_field')
          if (isSensitiveActionEl(closeEl)) return fail('sensitive_action_confirmation')
        }
      }
      if (closeEl && strictVisible(closeEl) && !closeEl.matches(':disabled')) {
        const resolvedAnchor = anchor(closeEl)
        if (native('click', closeEl, { ok: true, method: 'click', selector: resolvedAnchor.css, anchor: resolvedAnchor })) return
        try {
          closeEl.click()
          return reply({ ok: true, method: 'click', selector: resolvedAnchor.css, anchor: resolvedAnchor })
        } catch (err) {
          return reply({ ok: false, reason: 'click_failed', error: text(err?.message ?? err, 256) })
        }
      }
      const targetEl = document.activeElement ?? document.body
      try {
        const init = { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }
        targetEl?.dispatchEvent(new KeyboardEvent('keydown', init))
        targetEl?.dispatchEvent(new KeyboardEvent('keyup', init))
        return reply({ ok: true, method: 'escape' })
      } catch {
        return fail('dismiss_failed')
      }
    }
    if (op.kind === 'scroll') {
      let targetEl = null
      if (request.selector) {
        try { targetEl = document.querySelector(request.selector) } catch {}
      } else if (op.anchor) {
        targetEl = resolve(op.anchor).el ?? null
      }
      const dx = Number(op.dx || 0)
      const dy = Number(op.dy || 0)
      if (targetEl) {
        if (dx === 0 && dy === 0) targetEl.scrollIntoView({ block: 'center' })
        else targetEl.scrollBy?.(dx, dy)
      } else {
        window.scrollBy?.(dx, dy)
      }
      return reply({ ok: true, scrollX: Math.round(window.scrollX || 0), scrollY: Math.round(window.scrollY || 0) })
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
      if (isSensitiveField(el)) return fail('password_field')
      const value = extract(op, el)
      return value === null ? fail('no_value') : reply({ ok: true, value, truncated, resolvedAnchor: anchor(el, true) })
    }
    if (op.kind === 'file_input') {
      if (secret(el)) return fail('password_field')
      if (isSensitiveField(el)) return fail('password_field')
      if (!(el instanceof HTMLInputElement) || el.type !== 'file' || el.matches(':disabled')) return fail('not_ready')
      if (!Array.isArray(request.files) || !request.files.length) return fail('file_attachment_required')
      try {
        const dt = new DataTransfer()
        for (const f of request.files) {
          const bin = atob(f.base64)
          const bytes = new Uint8Array(bin.length)
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
          dt.items.add(new File([bytes], f.name, { type: f.mimeType || 'application/octet-stream' }))
        }
        el.files = dt.files
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
        return reply({ ok: true })
      } catch (err) {
        return reply({ ok: false, reason: 'file_attachment_failed', error: text(err?.message ?? err, 256) })
      }
    }
    if (el.matches(':disabled')) return fail('not_ready')
    el.scrollIntoView({ block: 'center' })
    if (op.kind === 'click') {
      // A menu that opens under the pointer cannot open here, but its entries still work.
      if (!el.isConnected || el.matches(':disabled') || !(visible(el) || request.force && !request.autonomous)) return fail('not_ready')
      if (request.autonomous) {
        if (secret(el) || isSensitiveField(el)) return fail('password_field')
        const clickable = el.closest?.('button,a[href],[role="button"]') ?? el
        if (isSensitiveActionEl(el) || isSensitiveActionEl(clickable)) return fail('sensitive_action_confirmation')
      }
      const resolvedAnchor = isSensitiveField(el) ? undefined : anchor(el)
      const urlBefore = location.href
      if (native('click', el, { ok: true, clicked: true, urlBefore, resolvedAnchor })) return
      try {
        press(el)
      } catch (err) {
        return reply({ ok: false, reason: 'click_failed', error: text(err?.message ?? err, 256) })
      }
      return reply({ ok: true, clicked: true, urlBefore, urlAfter: location.href, resolvedAnchor })
    }
    if ((secret(el) || isSensitiveField(el)) && (op.kind === 'type' || op.key?.length === 1)) return fail('password_field')
    if (op.kind === 'type') {
      if (!writes(el) || el.readOnly) return fail('not_ready')
      const resolvedAnchor = anchor(el)
      if (typeNatively(el, op.text, op.clear, { ok: true, resolvedAnchor })) return
      return reply({ ok: fill(el, op.text, op.clear), resolvedAnchor })
    }
    if (op.kind === 'select') {
      if (request.autonomous) {
        if (secret(el) || isSensitiveField(el)) return fail('password_field')
        if (isSensitiveActionEl(el) || isSensitiveActionText(op.value)) return fail('sensitive_action_confirmation')
      }
      const option = el instanceof HTMLSelectElement &&
        (Array.from(el.options).find((o) => o.value === op.value) ?? Array.from(el.options).find((o) => tidy(o.text) === tidy(op.value)))
      if (!option) return fail('no_option')
      el.value = option.value
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return reply({ ok: true, resolvedAnchor: anchor(el) })
    }
    if (op.kind === 'check') {
      if (request.autonomous) {
        if (secret(el) || isSensitiveField(el)) return fail('password_field')
        if (isSensitiveActionEl(el)) return fail('sensitive_action_confirmation')
      }
      const wrong = (el.checked ?? el.getAttribute('aria-checked') === 'true') !== op.checked
      if (wrong && native('click', el, { ok: true, resolvedAnchor: anchor(el) })) return
      try {
        if (wrong) el.click()
      } catch (err) {
        return reply({ ok: false, reason: 'click_failed', error: text(err?.message ?? err, 256) })
      }
      return reply({ ok: true, resolvedAnchor: anchor(el) })
    }
    if (op.kind !== 'key') return fail('not_ready')
    if (request.autonomous) {
      if (secret(el) || isSensitiveField(el)) return fail('password_field')
      if (op.key === 'Enter' || op.key === 'Space' || op.key === ' ' || op.submit) {
        const clickable = el.closest?.('button,a[href],[role="button"]')
        if (isSensitiveActionEl(el) || (clickable && isSensitiveActionEl(clickable)) || (el.form && isSensitiveForm(el.form))) {
          return fail('sensitive_action_confirmation')
        }
      }
    }
    try {
      const wasFocused = document.activeElement === el
      el.focus()
      const button = op.key === 'Enter' && op.submit && !op.multiline && el.form &&
        Array.from(el.form.elements).find((item) => item.matches('button,input') && /^(?:submit|image)$/.test(item.type))
      if (button?.disabled) return fail('not_ready')
      // A real Enter does by itself what the page has it do, also where the recorded one did nothing.
      const many = el instanceof HTMLTextAreaElement || el.isContentEditable
      if (op.key !== 'Enter' || (op.multiline ? many : Boolean(op.submit) === Boolean(el.form) && !many)) {
        if (!wasFocused && many) caret(el, false)
        if (native('key', el, { ok: true }, keyOf(op.key))) return
      }
      let go = strike(el, 'keydown', op.key)
      if (go && (op.key === 'Enter' || op.key === 'Space' || op.key.length === 1)) go = strike(el, 'keypress', op.key)
      if (go && op.multiline && op.key === 'Enter' && (el instanceof HTMLTextAreaElement || el.isContentEditable)) {
        insertNewline(el, wasFocused)
      }
      if (go && !op.multiline && op.submit && el.form) {
        // As a browser does it: Enter presses the first submit button.
        if (button) button.click()
        else el.form.requestSubmit()
      }
      strike(el, 'keyup', op.key)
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
    // A login is replayed as one step that also sends the form, so the rest of that form belongs before it.
    const LOGIN = /log\s*-?in|sign\s*-?in|로그인|접속|확인|입장|submit|continue|next|다음|계속/i
    const REVEAL = /show|hide|reveal|toggle|표시|보기|숨기/i
    let typing = null
    let entered = null
    let loose = false
    let login = null
    const inLogin = (el) => Boolean(login) && (el.form ?? el.closest?.('form') ?? null) === login.form
    const early = (el) => inLogin(el) ? { login: true } : {}
    const presses = (el) => el.matches('button,a,input,[role="button"]')
    let pressed = null
    const gone = (el) => !el.isConnected || !visible(el)
    let handledAt = 0
    const handled = () => { handledAt = Date.now() }
    for (const type of ['wheel', 'touchmove', 'pointerdown', 'pointermove', 'keydown']) {
      window.addEventListener(type, (event) => { if (event.isTrusted && (type !== 'pointermove' || event.buttons)) handled() }, { ...options, passive: true })
    }
    const scrolled = new WeakMap()
    // Coalesced scroll recording (debounced 250ms, threshold >= 40px).
    let lastScrollX = Math.round(window.scrollX || 0)
    let lastScrollY = Math.round(window.scrollY || 0)
    let scrollTimer = null
    let pendingScroll = null
    const flushScroll = () => {
      if (scrollTimer) { clearTimeout(scrollTimer); scrollTimer = null }
      const p = pendingScroll
      pendingScroll = null
      if (!p) return
      const dx = Math.round(p.dx)
      const dy = Math.round(p.dy)
      if (Math.abs(dx) < 40 && Math.abs(dy) < 40) return
      const ev = { kind: 'scroll', dx, dy }
      if (p.anchor) ev.anchor = p.anchor
      say(ev)
    }
    const flush = () => {
      flushScroll()
      const el = typing
      typing = null
      if (el && !hidden(el) && !isUser(el)) say({ kind: 'type', anchor: anchor(el), text: text(el.value ?? shown(el), 16384), ...early(el) })
    }
    const listen = (type, handle) => window.addEventListener(type, (event) => {
      if (event.isTrusted && event.target instanceof Element && !picking()) handle(event.target, event)
    }, options)
    // Track SPA history direction for popstate back/forward detection.
    const histStack = [location.href]
    let clickedAt = 0
    let histPos = 0
    window.addEventListener('popstate', () => {
      if (picking()) return
      flush()
      // A click on a link within the page, or on what closes a dialog, brings this along again.
      if (Date.now() - clickedAt < 800) return
      const nowUrl = location.href
      if (histPos > 0 && histStack[histPos - 1] === nowUrl) {
        histPos--
        say({ kind: 'back' })
      } else if (histPos + 1 < histStack.length && histStack[histPos + 1] === nowUrl) {
        histPos++
        say({ kind: 'forward' })
      } else {
        say({ kind: 'back' })
      }
    }, options)
    window.addEventListener('scroll', (event) => {
      if (!event.isTrusted || picking()) return
      const target = event.target
      if (target === document || target === window || target === document.documentElement || target === document.body) {
        const nx = Math.round(window.scrollX || 0)
        const ny = Math.round(window.scrollY || 0)
        const dx = nx - lastScrollX
        const dy = ny - lastScrollY
        lastScrollX = nx
        lastScrollY = ny
        // Pages also scroll by themselves, and will again.
        if (dx === 0 && dy === 0 || Date.now() - handledAt > 1500) return
        if (pendingScroll && pendingScroll.anchor) flushScroll()
        pendingScroll = pendingScroll && !pendingScroll.anchor
          ? { dx: pendingScroll.dx + dx, dy: pendingScroll.dy + dy }
          : { dx, dy }
      } else if (target instanceof Element && !hidden(target)) {
        const [prevX, prevY] = scrolled.get(target) ?? [0, 0]
        const nx = Math.round(target.scrollLeft || 0)
        const ny = Math.round(target.scrollTop || 0)
        scrolled.set(target, [nx, ny])
        const dx = nx - prevX
        const dy = ny - prevY
        if (dx === 0 && dy === 0 || Date.now() - handledAt > 1500) return
        if (pendingScroll && pendingScroll.target !== target) flushScroll()
        pendingScroll = pendingScroll && pendingScroll.target === target
          ? { target, dx: pendingScroll.dx + dx, dy: pendingScroll.dy + dy, anchor: pendingScroll.anchor }
          : { target, dx, dy, anchor: anchor(target) }
      } else {
        return
      }
      if (scrollTimer) clearTimeout(scrollTimer)
      scrollTimer = setTimeout(flushScroll, 250)
    }, { capture: true, passive: true, signal: controller.signal })
    listen('input', (el) => {
      if (!writes(el)) return
      if (hidden(el)) login = { form: el.form ?? null }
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
      if (el instanceof HTMLSelectElement) return say({ kind: 'select', anchor: anchor(el), value: text(el.value, 1024), ...early(el) })
      if (el.matches('input[type="checkbox" i],input[type="radio" i]')) return say({ kind: 'check', anchor: anchor(el), checked: el.checked, ...early(el) })
      if (el.matches('input[type="file" i]')) {
        const paths = Array.from(el.files || []).map((f) => text(f.name || '', 256)).filter(Boolean).slice(0, 16)
        if (paths.length) return say({ kind: 'file_input', anchor: anchor(el), paths })
        return
      }
      flush()
    })
    listen('focusout', flush)
    const specialKeys = new Set(['Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'])
    listen('keydown', (el, event) => {
      if (event.isComposing) return
      if (event.key === 'Enter') {
        if (el instanceof HTMLTextAreaElement || el.isContentEditable) {
          flush()
          if (hidden(el)) return sayOnce('password_detected')
          return say({ kind: 'key', anchor: anchor(el), key: 'Enter', submit: false, multiline: true })
        }
        if (!(el instanceof HTMLInputElement) || !writes(el)) return
        flush()
        entered = { form: el.form, at: event.timeStamp }
        if (loginField(el)) return sayOnce('password_detected')
        return say({ kind: 'key', anchor: anchor(el), key: 'Enter', submit: Boolean(el.form) })
      }
      if (specialKeys.has(event.key)) {
        if (hidden(el)) return
        // Avoid spamming ArrowLeft/ArrowRight while actively editing text inside an input.
        if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && writes(el) && typing === el) return
        flush()
        say({ kind: 'key', anchor: el !== document.body && el !== document.documentElement ? anchor(el) : undefined, key: event.key, submit: false })
      }
    })
    const owner = (target) => target.closest('button,a[href],input,select,textarea,[role],[contenteditable],summary,label') ?? target
    // Taken at the press: a list of suggestions is often gone before the click.
    listen('pointerdown', (target) => {
      const el = owner(target)
      pressed = el === document.body || el === document.documentElement ? null : { el, anchor: anchor(el) }
    })
    listen('pointerup', () => {
      const was = pressed
      if (was) setTimeout(() => {
        if (pressed !== was) return
        pressed = null
        if (gone(was.el) && !writes(was.el)) { flush(); say({ kind: 'click', anchor: was.anchor }) }
      }, 60)
    })
    window.addEventListener('blur', () => setTimeout(() => {
      if (!controller.signal.aborted && document.activeElement instanceof HTMLIFrameElement) sayOnce('frame_skipped')
    }), options)
    listen('click', (target, event) => {
      flush()
      clickedAt = Date.now()
      const was = pressed
      pressed = null
      const swapped = was && gone(was.el)
      const el = swapped ? was.el : owner(target)
      if (el === document.body || el === document.documentElement) return
      const control = el instanceof HTMLLabelElement ? el.control : el
      if (control && (writes(control) || control.matches('select,option,input[type="checkbox" i],input[type="radio" i],input[type="file" i]'))) return
      const submits = el.form && el.type === 'submit'
      // The browser clicks the button itself when Enter sends the form.
      if (submits && event.detail === 0 && entered?.form === el.form && event.timeStamp - entered.at < 200) return
      if (submits && loginField(el)) return sayOnce('password_detected')
      if (inLogin(el) && presses(el)) {
        const name = [shown(el), el.value, el.id, el.className, el.getAttribute('aria-label'), el.title, el.querySelector('img')?.alt].join(' ')
        if (REVEAL.test(name)) return
        if (LOGIN.test(name)) return void (login = null, loose = false)
      }
      if (loose && el.matches('button,input,[role="button"]')) return void (loose = false)
      say({ kind: 'click', anchor: swapped ? was.anchor : anchor(el) })
      setTimeout(() => {
        if (location.href !== histStack[histPos]) {
          histStack.splice(histPos + 1)
          histStack.push(location.href)
          histPos = histStack.length - 1
        }
      }, 0)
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
    if (request.action === 'ready') return reply({ ready: document.readyState !== 'loading', since: performance.timeOrigin })
    if (request.action === 'login_outcome') {
      const hasVisiblePassword = Array.from(document.querySelectorAll('input[type="password" i]')).some(strictVisible)
      const errRe = /invalid (?:password|credentials|email|username|login)|wrong password|incorrect password|authentication failed|login failed|sign[- ]?in failed|비밀번호가\s*(?:틀|일치하지)|아이디\s*또는\s*비밀번호|로그인(?:에)?\s*실패|인증에\s*실패/i
      let errorMessage = null
      const alertNodes = document.querySelectorAll('[role="alert"],[aria-live="assertive"],.error,.alert-danger,.login-error,[class*="error" i]')
      for (const node of alertNodes) {
        if (!strictVisible(node) || hasSensitiveDescendant(node)) continue
        const msg = tidy(shown(node), 256)
        if (msg && errRe.test(msg)) { errorMessage = msg; break }
      }
      return reply({ hasVisiblePassword, loginFailed: Boolean(hasVisiblePassword && errorMessage), errorMessage })
    }
    if (request.action === 'observe') {
      const max = Math.min(Math.max(Number(request.max_elements || 80), 1), 150)
      const { items: ranked, truncated: isTrunc, modals, vpW, vpH } = rankInteractive(max)
      const elements = []
      const elRefMap = new Map()
      for (let i = 0; i < ranked.length; i++) {
        const item = ranked[i]
        const el = item.el
        const idx = i + 1
        const ref = '@e' + idx
        elRefMap.set(el, ref)
        const sensitive = isSensitiveField(el)
        const st = {}
        if (el.matches?.(':disabled') || el.getAttribute?.('aria-disabled') === 'true') st.disabled = true
        if (el.matches?.('input[type="checkbox" i],input[type="radio" i]')) st.checked = Boolean(el.checked)
        else if (el.hasAttribute?.('aria-checked')) st.checked = el.getAttribute('aria-checked') === 'true'
        if (el.hasAttribute?.('aria-selected')) st.selected = el.getAttribute('aria-selected') === 'true'
        if (el.hasAttribute?.('aria-expanded')) st.expanded = el.getAttribute('aria-expanded') === 'true'
        if (el.readOnly) st.readOnly = true
        if (el.required) st.required = true
        if (el instanceof HTMLInputElement && el.type) st.type = text(el.type, 32)
        if (sensitive) {
          st.sensitive = true
        } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
          const val = el instanceof HTMLSelectElement
            ? (el.selectedOptions?.[0]?.textContent ?? el.value ?? '')
            : (el.value ?? '')
          if (val) st.value = tidy(val, 256)
        }
        const entry = {
          index: idx,
          ref,
          tag: text(el.localName, 64),
          role: text(role(el), 64),
          ariaLabel: sensitive ? '' : tidy(el.getAttribute('aria-label') || '', 256),
          text: sensitive ? '' : label(el),
          selector: item.css,
          anchors: sensitive ? { css: item.css, role: text(role(el), 64) } : anchor(el),
          state: st,
          rect: {
            x: Math.round(item.rect.x || 0),
            y: Math.round(item.rect.y || 0),
            w: Math.round(item.rect.width || 0),
            h: Math.round(item.rect.height || 0),
          },
          inViewport: item.inViewport,
          nearViewport: item.nearViewport,
          inModal: item.inModal,
        }
        const href = sanitizeHref(el)
        if (href) entry.href = href
        elements.push(entry)
      }
      const modalInfos = modals.map((m) => {
        const heading = m.querySelector('h1,h2,h3,h4,[role="heading"]')
        const closeBtn = findModalCloseButton(m)
        const closeSel = closeBtn ? selector(closeBtn) : ''
        const closeRef = closeBtn ? elRefMap.get(closeBtn) : undefined
        const modalText = hasSensitiveDescendant(m) ? '' : tidy(shown(m), 400)
        return {
          selector: selector(m),
          title: heading ? tidy(shown(heading), 120) : '',
          text: modalText,
          closeSelector: closeSel || undefined,
          closeRef: closeRef || undefined,
        }
      })
      const alertSet = new Set()
      const alerts = []
      for (const node of document.querySelectorAll('[role="alert"],[role="status"],[aria-live="assertive"],[aria-live="polite"],.alert,.error,.toast,.banner,.notice,[class*="error" i],[class*="alert" i]')) {
        if (alerts.length >= 8) break
        if (!strictVisible(node) || hasSensitiveDescendant(node)) continue
        const msg = tidy(shown(node), 300)
        if (msg && !alertSet.has(msg)) {
          alertSet.add(msg)
          alerts.push(msg)
        }
      }
      const inVp = (el) => {
        const r = el.getBoundingClientRect()
        const rects = el.getClientRects()
        const hasGeom = typeof rects[0]?.width === 'number' || r.width > 0 || r.height > 0 || r.top !== 0 || r.left !== 0
        if (!hasGeom) return true
        if (r.width <= 0 || r.height <= 0) return false
        return r.bottom > 0 && r.top < vpH && r.right > 0 && r.left < vpW
      }
      const countRows = (el) => {
        if (!el) return undefined
        if (el.localName === 'table') return el.rows?.length ?? el.querySelectorAll('tr').length
        if (el.getAttribute?.('role') === 'table') return el.querySelectorAll('[role="row"]').length
        if (el.localName === 'ul' || el.localName === 'ol') return el.children?.length ?? 0
        return undefined
      }
      const landmarks = []
      const seenLandmarks = new Set()
      for (const el of document.querySelectorAll('table[id],table[data-testid],[role="table"],ul[id],ol[id],[data-testid]')) {
        if (landmarks.length >= 12) break
        if (seenLandmarks.has(el) || elRefMap.has(el) || !strictVisible(el)) continue
        if (isSensitiveField(el) || el.closest?.('[data-sensitive]') || hasSensitiveDescendant(el)) continue
        const css = selector(el)
        if (!css) continue
        seenLandmarks.add(el)
        const lm = {
          selector: css,
          tag: text(el.localName, 64),
          id: text(el.id || '', 128),
          role: text(role(el), 64),
          inViewport: inVp(el),
        }
        const rc = countRows(el)
        if (rc !== undefined) lm.rowCount = rc
        landmarks.push(lm)
      }
      const probeRe = /password|passwd|passphrase|passcode|pwd|비밀번호|암호|패스워드|보안카드|인증번호/i
      const matchedTargets = []
      if (Array.isArray(request.probe_selectors)) {
        const seenProbes = new Set()
        for (const rawSel of request.probe_selectors) {
          if (matchedTargets.length >= 8) break
          if (typeof rawSel !== 'string') continue
          const sel = rawSel.trim()
          if (!sel || sel.length > 1024 || seenProbes.has(sel) || probeRe.test(sel)) continue
          seenProbes.add(sel)
          let el = null
          try { el = document.querySelector(sel) } catch { continue }
          if (el && (isSensitiveField(el) || el.closest?.('[data-sensitive]') || hasSensitiveDescendant(el))) continue
          const vis = Boolean(el && strictVisible(el))
          const inV = Boolean(vis && inVp(el))
          const entry = {
            selector: text(sel, 1024),
            present: Boolean(el),
            visible: vis,
            inViewport: inV,
          }
          const rc = countRows(el)
          if (rc !== undefined) entry.rowCount = rc
          matchedTargets.push(entry)
        }
      }
      const bodySummary = collectBodySummary(2500)
      const hasPasswordField = Array.from(document.querySelectorAll('input,textarea,[contenteditable],[data-sensitive]')).some((el) => strictVisible(el) && isSensitiveField(el))
      const fpSource = [
        location.href,
        String(Math.round((window.scrollY || 0) / 100)),
        String(modalInfos.length),
        alerts.join('|'),
        elements.slice(0, 25).map((e) => e.selector + ':' + e.text + ':' + (e.state.value || '') + ':' + (e.inViewport ? 1 : 0)).join('|'),
        matchedTargets.map((t) => t.selector + ':' + (t.present ? 1 : 0) + ':' + (t.visible ? 1 : 0) + ':' + (t.rowCount ?? '')).join('|'),
        bodySummary.slice(0, 400),
      ].join('||')
      const domFingerprint = fnv1a(fpSource)
      return reply({
        viewport: { width: vpW, height: vpH },
        scroll: {
          x: Math.round(window.scrollX || 0),
          y: Math.round(window.scrollY || 0),
          maxX: Math.max(0, Math.round((document.documentElement?.scrollWidth || 0) - vpW)),
          maxY: Math.max(0, Math.round((document.documentElement?.scrollHeight || 0) - vpH)),
          viewportW: vpW,
          viewportH: vpH,
        },
        elements,
        modals: modalInfos,
        alerts,
        landmarks,
        matchedTargets,
        bodySummary,
        hasPasswordField,
        domFingerprint,
        truncated: isTrunc,
      })
    }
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
    if (request.action === 'landed') {
      const detail = {}
      document.dispatchEvent(new CustomEvent(LANDED, { detail }))
      // Nobody there to answer: the input has opened another page.
      return reply({ landed: detail.landed !== false })
    }
    if (request.action === 'snapshot') {
      const { items: ranked, truncated: isTrunc } = rankInteractive(request.max_elements)
      const elements = ranked.map((item, i) => ({
        ref: '@e' + (i + 1),
        selector: item.css,
        tag: text(item.el.localName, 64),
        role: text(role(item.el), 64),
        text: label(item.el),
        rect: rect(item.el),
      }))
      return reply({ elements, truncated: isTrunc })
    }
    const el = request.target ? document.querySelector(request.target) : window
    if (!el) return reply({ ok: false })
    if (request.record && request.target) {
      if (secret(el)) recorded(request.record, { kind: 'password_detected' })
      else if (request.action === 'click') recorded(request.record, { kind: 'click', anchor: anchor(el) })
    }
    if (request.action === 'click') {
      if (native('click', el, { ok: true })) return
      el.click()
    }
    if (request.action === 'scroll') {
      el.scrollBy(request.dx, request.dy)
      if (request.record && (Math.abs(request.dx || 0) >= 40 || Math.abs(request.dy || 0) >= 40)) {
        const ev = { kind: 'scroll', dx: Math.round(request.dx || 0), dy: Math.round(request.dy || 0) }
        if (request.target && el !== window && !secret(el)) ev.anchor = anchor(el)
        recorded(request.record, ev)
      }
    }
    if (request.action === 'type') {
      if (!el.matches(':disabled') && !el.readOnly && typeNatively(el, request.text, request.clear, { ok: true })) return
      if (!fill(el, request.text, request.clear)) return reply({ ok: false })
      if (request.record && !secret(el)) recorded(request.record, { kind: 'type', anchor: anchor(el), text: text(el.value ?? shown(el), 16384) })
    }
    reply({ ok: true })
  } catch {
    reply({ ok: false })
  }
})
