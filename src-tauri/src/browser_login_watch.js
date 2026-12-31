((bridge, token) => {
  if (window !== window.top) return
  // Taken before the page's own scripts run, so none of them sees the token.
  const send = bridge.postMessage.bind(bridge)
  const { stringify } = JSON
  const GO = /log\s*-?in|sign\s*-?(?:in|up)|join|register|submit|continue|next|로그인|접속|입장|가입|확인|다음|계속|변경|저장/i
  const OTHER = /show|hide|reveal|toggle|forgot|reset|표시|보기|숨기|찾기|분실|재설정/i
  const USER = /user|login|email|e-mail|account|member|phone|(?:^|[^a-z])id(?:$|[^a-z])|아이디|이메일|계정|사번|휴대폰/i
  // A password shown as plain text is still one.
  const secrets = new WeakSet()
  const isSecret = (el) => el.type === 'password' || secrets.has(el)
  const visible = (el) => el.getClientRects().length > 0
  const hint = (el) => [el.name, el.id, el.placeholder, el.getAttribute('aria-label'), ...Array.from(el.labels ?? [], (l) => l.textContent)].join(' ')
  const hook = (el) => {
    const id = el.id && !/^:|\d{4,}/.test(el.id) ? '#' + CSS.escape(el.id) : ''
    const name = el.name ? el.tagName.toLowerCase() + '[name="' + CSS.escape(el.name) + '"]' : ''
    return [id, name].find((css) => css && document.querySelectorAll(css).length === 1) ?? null
  }
  const look = (from, button) => {
    const form = from.form ?? from.closest('form')
    const fields = Array.from(form ? form.elements : document.querySelectorAll('input'))
      .filter((el) => el instanceof HTMLInputElement && (form || !el.form) && visible(el))
    const texts = fields.filter((el) => ['text', 'email', 'tel'].includes(el.type) && !isSecret(el))
    const typed = fields.filter((el) => isSecret(el) && el.value)
    const filled = texts.filter((el) => el.value.trim())
    const user = filled.find((el) => /username|email/i.test(el.autocomplete)) ??
      filled.find((el) => USER.test(hint(el))) ??
      filled.filter((el) => !typed[0] || el.compareDocumentPosition(typed[0]) & Node.DOCUMENT_POSITION_FOLLOWING).at(-1)
    const say = (more) => send(token + stringify({ origin: location.origin, username: user?.value.trim() ?? '', ...more }))
    if (!typed.length) return user && say({})
    // Old, new and new again: the one typed twice is what counts from now on.
    const password = typed.length === 1 ? typed[0]
      : typed.find((el, i) => typed.some((other, j) => i !== j && other.value === el.value))
    if (!password) return
    const target = new URL(button?.getAttribute('formaction') ?? form?.getAttribute('action') ?? '', document.baseURI)
    const submits = form ? Array.from(form.elements).filter((el) => el.type === 'submit' && visible(el)) : []
    say({
      password: password.value,
      username_selector: user && texts.length > 1 ? hook(user) : null,
      password_selector: typed.length === 1 && Array.from(document.querySelectorAll('input[type="password" i]')).filter(visible).length > 1 ? hook(password) : null,
      submit_selector: button && submits.length !== 1 && button.matches('a,button,input,[role="button"]') ? hook(button) : null,
      action_origin: target.origin !== location.origin && target.protocol === 'https:' ? target.origin : null
    })
  }
  const on = (type, run) => window.addEventListener(type, (event) => {
    if (!event.isTrusted || !(event.target instanceof Element)) return
    try { run(event.target, event) } catch { /* the page goes on without the offer */ }
  }, { capture: true, passive: true })
  on('input', (el) => { if (el.type === 'password') secrets.add(el) })
  on('keydown', (el, event) => {
    if (event.key === 'Enter' && !event.isComposing && el instanceof HTMLInputElement) look(el, null)
  })
  on('click', (target) => {
    const el = target.closest('button,input,a,[role="button"],[onclick]')
    if (!el || el instanceof HTMLInputElement && !['submit', 'button', 'image'].includes(el.type)) return
    const name = [el.innerText ?? el.textContent, el.value, el.id, el.title, el.getAttribute('aria-label'), el.querySelector('img')?.alt, el.alt].join(' ')
    if (OTHER.test(name) || !(el.form && el.type === 'submit') && !GO.test(name)) return
    look(el, el)
  })
})
