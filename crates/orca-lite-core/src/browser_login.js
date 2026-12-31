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
    const otp = /(?:^|[^a-z])(?:t?otp|2fa|mfa)|two[\s-]*factor|verification[\s_-]*code|authenticator|인증\s*번호|2\s*단계\s*인증/i
    const detectChallenge = () => {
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
      const pws = all('input[type="password" i]')
      const challenge = all('input').some(el => {
        const hint = [el.name, el.id, el.placeholder, el.getAttribute('aria-label'), ...Array.from(el.labels || [], l => l.textContent)].join(' ')
        return el.autocomplete === 'one-time-code' ||
          (otp.test(hint) && (!pws.length || el.required || el === document.activeElement || (!el.disabled && !el.readOnly)))
      })
      if (challenge || (!pws.length && all('h1,h2,h3,h4,h5,h6,[role="heading"]').some(el => otp.test(el.textContent)))) return 'two_factor_detected'
      return null
    }
    const initialChallenge = detectChallenge()
    if (initialChallenge) return initialChallenge
    const passwords = all('input[type="password" i]')
    if (!passwords.length && all('iframe[src]').some(frame => new URL(frame.src, document.baseURI).origin !== entry.origin)) return mismatch
    const writable = el => el instanceof HTMLInputElement && el.isConnected && visible(el) && !el.matches(':disabled') && !el.readOnly
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    const change = el => {
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    }
    // Some pages encrypt what was typed only after the click; on any other end nothing stays behind.
    const wipe = (el, status = 'submitted') => {
      if (status === 'submitted') setTimeout(() => { try { set.call(el, '') } catch {} }, 2000)
      else set.call(el, '')
    }
    const isRoleButton = el => Boolean(el && el.getAttribute?.('role') === 'button')
    const isButtonDisabled = el => Boolean(el && (el.matches?.(':disabled') || el.getAttribute?.('aria-disabled') === 'true'))
    const destinationSafe = (form, submit) => !form || ([new URL(submit?.getAttribute('formaction') ?? form.getAttribute('action') ?? '', document.baseURI)].some(to => to.origin === entry.origin || to.origin === entry.action_origin) &&
      !(submit?.getAttribute('formtarget') || form.getAttribute('target') || '').match(/^(?!_self$).+/i))
    // A link that only runs a script, as many older pages have for a button.
    const isLink = el => el.matches('a') && /^(?:#.*|javascript:.*)?$/i.test(el.getAttribute('href') ?? '') &&
      /^(?:log\s*-?in|sign\s*-?in|로그인|확인)$/i.test((el.innerText || el.textContent || el.title || el.querySelector('img')?.alt || '').trim())
    const resolveSubmit = (form, fallbackPattern) => {
      if (entry.submit_selector) {
        const chosen = single(entry.submit_selector)
        if (!chosen) return { error: ambiguous }
        const okTag = chosen.matches('a,button,input[type=submit],input[type=button],input[type=image],[role="button"]')
        if (!okTag || (form && chosen.form && chosen.form !== form)) return { error: ambiguous }
        return { submit: chosen }
      }
      if (form) {
        const buttons = all('button,input[type="submit" i]').filter(el => el.form === form && el.type === 'submit')
        if (buttons.length > 1) return { error: ambiguous }
        if (buttons.length === 1) return { submit: buttons[0] }
        const softBtns = Array.from(form.querySelectorAll('button,input[type="button" i],[role="button"]')).filter(visible)
        if (softBtns.length === 1) return { submit: softBtns[0] }
        const matched = softBtns.filter(el => {
          const txt = (el.innerText || el.textContent || el.value || el.getAttribute('aria-label') || '').trim()
          return fallbackPattern.test(txt)
        })
        if (matched.length === 1) return { submit: matched[0] }
        const links = Array.from(form.querySelectorAll('a')).filter(el => visible(el) && isLink(el))
        if (!softBtns.length && links.length === 1) return { submit: links[0] }
        return { submit: null }
      }
      const actionBtns = all('button,input[type="submit" i],[role="button"]').filter(el => {
        const txt = (el.innerText || el.textContent || el.value || el.getAttribute('aria-label') || '').trim()
        return fallbackPattern.test(txt)
      })
      if (actionBtns.length === 1) return { submit: actionBtns[0] }
      const links = all('a').filter(isLink)
      if (!actionBtns.length && links.length === 1) return { submit: links[0] }
      return { submit: null }
    }
    const enterKeySubmit = el => {
      el.focus()
      const init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }
      el.dispatchEvent(new KeyboardEvent('keydown', init))
      el.dispatchEvent(new KeyboardEvent('keypress', init))
      el.dispatchEvent(new KeyboardEvent('keyup', init))
    }

    const userHintRe = /email|e-mail|user|login|account|identifier|(?:^|[^a-z])id(?:$|[^a-z])|phone|아이디|이메일|계정|휴대폰/i
    // 2-step (multi-step) login support: Screen 1 has only username/email input (no visible password yet).
    if (!passwords.length) {
      const nextBtnRe = /next|continue|proceed|sign\s*in|log\s*in|다음|계속|로그인/i
      const allTextInputs = all('input').filter(el => writable(el) && ['text', 'email', 'tel'].includes(el.type))
      const step1User = entry.username_selector
        ? single(entry.username_selector)
        : allTextInputs.length === 1 && (
            allTextInputs[0].type === 'email' ||
            /username|email/i.test(allTextInputs[0].autocomplete || '') ||
            userHintRe.test([
              allTextInputs[0].name,
              allTextInputs[0].id,
              allTextInputs[0].placeholder,
              allTextInputs[0].getAttribute('aria-label'),
              ...Array.from(allTextInputs[0].labels || [], l => l.textContent)
            ].join(' '))
          ) ? allTextInputs[0] : null
      if (step1User && writable(step1User)) {
        const step1Form = step1User.form
        const resolvedNext = resolveSubmit(step1Form, nextBtnRe)
        const nextTrigger = resolvedNext.submit
        const hasStep1Action = !resolvedNext.error && (Boolean(nextTrigger) || Boolean(step1Form))
        if (hasStep1Action && destinationSafe(step1Form, nextTrigger)) {
          if (!secret) return 'ready'
          if (!doneToken || !window.ipc?.postMessage) return ambiguous
          if (!topOrigin() || !destinationSafe(step1Form, nextTrigger)) return mismatch
          set.call(step1User, entry.username)
          change(step1User)
          if (nextTrigger && !isButtonDisabled(nextTrigger)) {
            nextTrigger.click()
          } else if (step1Form) {
            try { HTMLFormElement.prototype.requestSubmit.call(step1Form) } catch { enterKeySubmit(step1User) }
          } else {
            enterKeySubmit(step1User)
          }
          const deadline = Date.now() + 10000
          let finished = false
          let filledPw = null
          const replyAsync = status => {
            if (finished) return
            finished = true
            clearInterval(timer)
            if (filledPw) { try { wipe(filledPw, status) } catch {} }
            try { window.ipc.postMessage(JSON.stringify({ type: 'rpc_reply', reqId: doneToken, result: { status } })) } catch {}
          }
          const submitStep2 = (pwEl, pwForm, pwSubmit) => {
            let status = ambiguous
            let submitted = false
            let sawSubmit = false
            const guard = event => {
              if (event.target !== pwForm) return
              sawSubmit = true
              const method = event.submitter?.getAttribute('formmethod') ?? pwForm.getAttribute('method') ?? 'get'
              submitted = topOrigin() && destinationSafe(pwForm, pwSubmit) && (event.defaultPrevented || method.toLowerCase() === 'post')
              if (!submitted) event.preventDefault()
            }
            if (pwForm) window.addEventListener('submit', guard)
            try {
              if (!topOrigin() || !destinationSafe(pwForm, pwSubmit) || !pwEl.isConnected || pwEl.type !== 'password' || pwEl.form !== pwForm) return (status = mismatch)
              if (pwSubmit) {
                if (!pwSubmit.isConnected || (pwForm && pwSubmit.form && pwSubmit.form !== pwForm) || isButtonDisabled(pwSubmit)) return (status = ambiguous)
                pwSubmit.click()
                if (sawSubmit) return (status = submitted ? 'submitted' : ambiguous)
                if (pwSubmit.matches('a') || (isRoleButton(pwSubmit) && pwSubmit.type !== 'submit') || pwSubmit.type === 'button') return (status = 'submitted')
              } else if (pwForm) {
                HTMLFormElement.prototype.requestSubmit.call(pwForm)
              } else {
                enterKeySubmit(pwEl)
                return (status = 'submitted')
              }
              return (status = submitted ? 'submitted' : ambiguous)
            } finally {
              if (pwForm) window.removeEventListener('submit', guard)
              if (status === 'submitted') wipe(pwEl)
              else set.call(pwEl, '')
            }
          }
          const timer = setInterval(() => {
            if (finished) return
            if (!topOrigin()) return replyAsync(mismatch)
            if (filledPw && (filledPw.type !== 'password' || !filledPw.isConnected)) {
              try { set.call(filledPw, '') } catch {}
              filledPw = null
              return replyAsync(mismatch)
            }
            const ch = detectChallenge()
            if (ch) return replyAsync(ch)
            const pwsNow = all('input[type="password" i]')
            const pwEl = entry.password_selector ? single(entry.password_selector) : (pwsNow.length === 1 ? pwsNow[0] : null)
            if (pwEl && writable(pwEl) && pwEl.autocomplete !== 'new-password') {
              const pwForm = pwEl.form
              const res2 = resolveSubmit(pwForm, /sign\s*in|log\s*in|submit|확인|로그인/i)
              if (res2.error) return replyAsync(ambiguous)
              const pwSubmit = res2.submit
              if (!destinationSafe(pwForm, pwSubmit)) return replyAsync(mismatch)
              if (filledPw !== pwEl) {
                filledPw = pwEl
                set.call(pwEl, secret())
                change(pwEl)
              }
              if (!topOrigin() || !destinationSafe(pwForm, pwSubmit) || pwEl.type !== 'password' || pwEl.form !== pwForm) {
                return replyAsync(mismatch)
              }
              if (!pwSubmit || !isButtonDisabled(pwSubmit)) {
                return replyAsync(submitStep2(pwEl, pwForm, pwSubmit))
              }
            }
            if (Date.now() >= deadline) {
              return replyAsync(ambiguous)
            }
          }, 60)
          return 'waiting_submit'
        }
      }
    }

    const password = entry.password_selector ? single(entry.password_selector) : passwords.length === 1 && passwords[0]
    if (!writable(password) || password.type !== 'password' || password.autocomplete === 'new-password') return ambiguous
    const form = password.form
    const resolved = resolveSubmit(form, /sign\s*in|log\s*in|submit|확인|로그인/i)
    if (resolved.error) return resolved.error
    const submit = resolved.submit
    if ((entry.submit_selector && !submit) || (!form && !submit && !entry.password_selector)) return ambiguous
    const safeDestination = () => !form || ([new URL(submit?.getAttribute('formaction') ?? form.getAttribute('action') ?? '', document.baseURI)].some(to => to.origin === entry.origin || to.origin === entry.action_origin) &&
      !(submit?.getAttribute('formtarget') || form.getAttribute('target') || '').match(/^(?!_self$).+/i))
    if (!safeDestination()) return mismatch
    const candidates = all('input').filter(el => el.form === form && writable(el) && ['text', 'email', 'tel'].includes(el.type))
    const only = list => list.length === 1 ? list[0] : null
    const user = entry.username_selector ? single(entry.username_selector) : only(candidates) ??
      only(candidates.filter(el => /username|email/i.test(el.autocomplete || ''))) ??
      only(candidates.filter(el => userHintRe.test([el.name, el.id, el.placeholder, el.getAttribute('aria-label'), ...Array.from(el.labels || [], l => l.textContent)].join(' '))))
    if ((entry.username_selector && !user) || (user && !candidates.includes(user)) || (!user && candidates.length > 1)) return ambiguous
    if (!secret) return 'ready'
    if (user) {
      set.call(user, entry.username)
      change(user)
    }
    if (!topOrigin() || !safeDestination() || !writable(password) || password.type !== 'password' || password.form !== form) return mismatch
    // React 17+ delegates submit at the root container; observe at window bubble phase so
    // defaultPrevented reflects SPA handlers while still blocking native GET secret leaks.
    const submitNow = () => {
      let status = ambiguous
      let submitted = false
      let sawSubmit = false
      const guard = event => {
        if (event.target !== form) return
        sawSubmit = true
        const method = event.submitter?.getAttribute('formmethod') ?? form.getAttribute('method') ?? 'get'
        submitted = topOrigin() && safeDestination() && (event.defaultPrevented || method.toLowerCase() === 'post')
        if (!submitted) event.preventDefault()
      }
      if (form) window.addEventListener('submit', guard)
      try {
        if (!topOrigin() || !safeDestination() || !password.isConnected || password.type !== 'password' || password.form !== form) return (status = mismatch)
        if (submit) {
          if (!submit.isConnected || (form && submit.form && submit.form !== form) || isButtonDisabled(submit)) return (status = ambiguous)
          submit.click()
          if (sawSubmit) return (status = submitted ? 'submitted' : ambiguous)
          if (submit.matches('a') || (isRoleButton(submit) && submit.type !== 'submit') || submit.type === 'button') return (status = 'submitted')
        } else if (form) {
          HTMLFormElement.prototype.requestSubmit.call(form)
        } else {
          enterKeySubmit(password)
          return (status = 'submitted')
        }
        return (status = submitted ? 'submitted' : ambiguous)
      } finally {
        if (form) window.removeEventListener('submit', guard)
        if (status === 'submitted') wipe(password)
        else set.call(password, '')
      }
    }
    set.call(password, secret())
    change(password)
    if (!topOrigin() || !safeDestination() || password.type !== 'password' || password.form !== form) {
      set.call(password, '')
      return mismatch
    }
    if (!submit || !isButtonDisabled(submit)) {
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
      try { wipe(password, status) } catch {}
      try { window.ipc.postMessage(JSON.stringify({ type: 'rpc_reply', reqId: doneToken, result: { status } })) } catch {}
    }
    const timer = setInterval(() => {
      if (finished) return
      if (!topOrigin() || !safeDestination() || !password.isConnected || password.type !== 'password' || password.form !== form) {
        return replyAsync(mismatch)
      }
      if (!submit.isConnected || (form && submit.form && submit.form !== form)) {
        return replyAsync(ambiguous)
      }
      if (!isButtonDisabled(submit)) {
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
