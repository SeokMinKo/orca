((entry, secret, doneToken) => {
  const mismatch = 'frame_or_origin_mismatch'
  const ambiguous = 'login_form_ambiguous_or_missing'
  const topOrigin = () => window === window.top && window.location.origin === entry.origin
  try {
    if (!topOrigin()) return mismatch
    const visible = el => {
      if (!el || !el.getClientRects().length || el.closest('[hidden],[inert]')) return false
      const style = getComputedStyle(el)
      return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0'
    }
    const all = selector => Array.from(document.querySelectorAll(selector)).filter(visible)
    const single = selector => {
      const matches = all(selector)
      return matches.length === 1 ? matches[0] : null
    }
    const isPassiveRecaptchaV3 = el => {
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
    const captchaSelector = '.g-recaptcha,.h-captcha,.cf-turnstile,[data-sitekey],iframe[src*="recaptcha" i],iframe[src*="hcaptcha" i],iframe[src*="turnstile" i],iframe[src*="challenges.cloudflare" i],[id*="captcha" i],[class*="captcha" i],[name*="captcha" i]'
    const captchaNodes = all(captchaSelector).filter(el => !isPassiveRecaptchaV3(el))
    const bodyCopy = (() => {
      const raw = document.body?.innerText ?? document.body?.textContent ?? ''
      const badges = Array.from(document.querySelectorAll('.grecaptcha-badge'))
      if (!badges.length) return raw
      let text = raw
      for (const b of badges) {
        const bt = (b.innerText ?? b.textContent ?? '').trim()
        if (bt) text = text.replace(bt, '')
      }
      return text
    })()
    if (captchaNodes.length || /verify (?:that )?you are human|i'?m not a robot|보안\s*문자|사람인지 확인/i.test(bodyCopy)) return 'captcha_detected'
    const otp = /(?:^|[^a-z])(?:t?otp|2fa|mfa)|two[\s-]*factor|verification[\s_-]*code|authenticator|인증\s*번호|2\s*단계\s*인증/i
    const passwords = all('input[type="password" i]')
    const challenge = all('input').some(el => {
      const hint = [el.name, el.id, el.placeholder, el.getAttribute('aria-label'), ...Array.from(el.labels || [], l => l.textContent)].join(' ')
      return el.autocomplete === 'one-time-code' ||
        (otp.test(hint) && (!passwords.length || el.required || el === document.activeElement || !el.disabled && !el.readOnly))
    })
    if (challenge || (!passwords.length && all('h1,h2,h3,h4,h5,h6,[role="heading"]').some(el => otp.test(el.textContent)))) return 'two_factor_detected'
    if (!passwords.length && all('iframe[src]').some(frame => new URL(frame.src, document.baseURI).origin !== entry.origin)) return mismatch
    const password = entry.password_selector ? single(entry.password_selector) : passwords.length === 1 && passwords[0]
    const writable = el => el instanceof HTMLInputElement && el.isConnected && visible(el) && !el.matches(':disabled') && !el.readOnly
    if (!writable(password) || password.type !== 'password' || password.autocomplete === 'new-password') return ambiguous
    const form = password.form
    const buttons = form ? all('button,input[type="submit" i]').filter(el => el.form === form && el.type === 'submit') : []
    if (!entry.submit_selector && buttons.length > 1) return ambiguous
    const submit = entry.submit_selector ? single(entry.submit_selector) : buttons[0]
    if ((entry.submit_selector && !submit) || (!form && !submit) || (submit && (submit.form !== form || !submit.matches('button,input[type=submit]')))) return ambiguous
    const safeDestination = () => !form || (new URL(submit?.getAttribute('formaction') ?? form.getAttribute('action') ?? '', document.baseURI).origin === entry.origin &&
      !(submit?.getAttribute('formtarget') || form.getAttribute('target') || '').match(/^(?!_self$).+/i))
    if (!safeDestination()) return mismatch
    const candidates = all('input').filter(el => el.form === form && writable(el) && ['text', 'email', 'tel'].includes(el.type))
    const user = entry.username_selector ? single(entry.username_selector) : candidates.length === 1 ? candidates[0] : null
    if ((entry.username_selector && !user) || (user && !candidates.includes(user)) || (!entry.username_selector && candidates.length > 1)) return ambiguous
    if (!secret) return 'ready'
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    const change = el => {
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    }
    if (user) {
      set.call(user, entry.username)
      change(user)
    }
    if (!topOrigin() || !safeDestination() || !writable(password) || password.type !== 'password' || password.form !== form) return mismatch
    // React 17+ delegates submit at the root container; observe at window bubble phase so
    // defaultPrevented reflects SPA handlers while still blocking native GET secret leaks.
    const submitNow = () => {
      let submitted = false
      const guard = event => {
        if (event.target !== form) return
        const method = event.submitter?.getAttribute('formmethod') ?? form.getAttribute('method') ?? 'get'
        submitted = topOrigin() && safeDestination() && (event.defaultPrevented || method.toLowerCase() === 'post')
        if (!submitted) event.preventDefault()
      }
      if (form) window.addEventListener('submit', guard)
      try {
        if (!topOrigin() || !safeDestination() || !password.isConnected || password.type !== 'password' || password.form !== form) return mismatch
        if (submit) {
          if (!submit.isConnected || submit.form !== form || submit.matches(':disabled')) return ambiguous
          submit.click()
        } else {
          HTMLFormElement.prototype.requestSubmit.call(form)
        }
        return submitted || submit?.type === 'button' ? 'submitted' : ambiguous
      } finally {
        if (form) window.removeEventListener('submit', guard)
        set.call(password, '')
      }
    }
    set.call(password, secret())
    change(password)
    if (!topOrigin() || !safeDestination() || password.type !== 'password' || password.form !== form) {
      set.call(password, '')
      return mismatch
    }
    if (!submit || !submit.matches(':disabled')) {
      return submitNow()
    }
    if (!doneToken || !window.ipc?.postMessage) {
      set.call(password, '')
      return ambiguous
    }
    const deadline = Date.now() + 2000
    let finished = false
    const replyAsync = status => {
      if (finished) return
      finished = true
      clearInterval(timer)
      try { set.call(password, '') } catch {}
      try { window.ipc.postMessage(JSON.stringify({ type: 'rpc_reply', reqId: doneToken, result: { status } })) } catch {}
    }
    const timer = setInterval(() => {
      if (finished) return
      if (!topOrigin() || !safeDestination() || !password.isConnected || password.type !== 'password' || password.form !== form) {
        return replyAsync(mismatch)
      }
      if (!submit.isConnected || submit.form !== form) {
        return replyAsync(ambiguous)
      }
      if (!submit.matches(':disabled')) {
        return replyAsync(submitNow())
      }
      if (Date.now() >= deadline) {
        return replyAsync(ambiguous)
      }
    }, 50)
    return 'waiting_submit'
  } catch {
    return ambiguous
  }
})
