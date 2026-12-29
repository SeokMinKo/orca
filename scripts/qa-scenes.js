// Only navigate real controls on the hidden fixture profile. No DOM replacement.
async (scene) => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
  const wait = async (label, read = () => document.body.innerText.includes(label)) => {
    const deadline = Date.now() + 12000
    while (Date.now() < deadline) {
      const value = await read()
      if (value) return value
      await delay(60)
    }
    throw Error('Missing ' + label)
  }
  const press = async label => {
    const node = await wait(label, () => [...document.querySelectorAll('button, [role=tab], summary')]
      .find(el => (el.getAttribute('aria-label') || el.textContent).trim().startsWith(label)))
    node.click()
  }
  const invoke = window.__TAURI_INTERNALS__.invoke
  if (scene === 20) {
    // scripts/test-phase3.py pushes the cards. One titled "Press main: Stop" presses that button in that window, once.
    const here = location.search.includes('window=sidecar') ? 'sidecar' : 'main'
    const pressed = new Set()
    let last = ''
    setInterval(() => {
      const cards = [...document.querySelectorAll('section li')]
      const titles = cards.map(card => card.querySelector('span')?.textContent ?? '')
      const frame = document.querySelector('iframe[srcdoc]')
      const seen = JSON.stringify({
        window: here,
        titles,
        sample: document.body.innerText.includes('Sample Data'),
        fallback: [...document.querySelectorAll('article summary')].map(el => el.textContent).filter(text => text.startsWith('Fallback')),
        frame: frame && { sandbox: frame.getAttribute('sandbox'), height: frame.offsetHeight,
          sealed: frame.getAttribute('srcdoc').includes("connect-src 'none'"), hostile: /<script|https:|onclick/i.test(frame.getAttribute('srcdoc')) }
      })
      if (seen !== last) {
        last = seen
        invoke('log_event', { level: 'info', event: 'qa_live', data: JSON.parse(seen) })
      }
      for (const title of titles) {
        const [, target, label] = /^Press (\w+): (.+?)(?: #\d+)?$/.exec(title) ?? []
        const button = target === here && !pressed.has(title) && [...document.querySelectorAll('button')]
          .find(el => (el.getAttribute('aria-label') || el.textContent).trim() === label && !el.disabled)
        if (button) {
          pressed.add(title)
          button.click()
          invoke('log_event', { level: 'info', event: 'qa_pressed', data: { window: here, title } })
        }
      }
    }, 100)
    return
  }
  try {
    if (scene === 23) {
      // scripts/qa-item520-e2e.py reads what reached the agents; this only does what a user would.
      const record = (event, data) => invoke('log_event', { level: 'info', event, data })
      const name = el => (el.getAttribute('aria-label') || el.textContent).trim()
      const get = (label, within = () => document) => wait(label, () =>
        [...within()?.querySelectorAll('button, [role=tab], textarea, select, input') ?? []].find(el => name(el) === label && !el.disabled))
      const click = async (label, within) => (await get(label, within)).click()
      const set = async (label, value, within) => {
        const node = await get(label, within)
        await wait(label + ' offers ' + value, () => node.tagName !== 'SELECT' || [...node.options].some(o => o.value === value))
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value)
        if (node.tagName !== 'SELECT') node.setSelectionRange(value.length, value.length)
        node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
        return node
      }
      const key = (node, value) => node.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }))
      const main = () => document.querySelector('main') ?? document
      const dock = () => document.querySelector('aside[aria-label="Sidecar"]')
      const page = () => document.querySelector('section[aria-label="Page chat"]')
      const inWindow = location.search.includes('window=sidecar')
      const answered = (scenario, within = () => document) => wait('answer to ' + scenario, () =>
        within()?.querySelector('[role=log]')?.textContent.includes('answered ' + scenario) &&
        ![...document.querySelectorAll('button')].some(el => name(el) === 'Stop'))
      // Nothing may cut off or cover a list, wherever the pane around it ends.
      const onTop = label => wait(label + ' in full view', () => {
        const panel = document.querySelector('[role=dialog][aria-label="' + label + '"]')
        const { left, top, right, bottom } = panel?.getBoundingClientRect() ?? {}
        return right > left && bottom > top && left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight &&
          [[left + 9, top + 9], [right - 9, bottom - 9], [(left + right) / 2, (top + bottom) / 2]]
            .every(([x, y]) => panel.contains(document.elementFromPoint(x, y))) && { left, top, right, bottom }
      })
      const compose = async (where, field, within, model, effort, scenario, send) => {
        const enabled = await wait(where + ' choices', () => {
          const all = ['Access', 'Model and effort', 'Skills'].map(label => within()?.querySelector('[aria-label="' + label + '"]'))
          return all.every(el => el && !el.disabled) && all.length
        })
        await click('Model and effort', within)
        const modelPanel = await onTop('Model and effort')
        await record('qa_list', { where, open: true })
        await set('Chat model', ' custom')
        await set('Chat custom model', '--evil')
        await click('Apply')
        const refused = await wait('refusal', () => document.querySelector('[role=dialog] [role=alert]')?.textContent)
        await set('Chat custom model', model)
        await click('Apply')
        await wait('model', () => within().querySelector('[aria-label="Model and effort"]').textContent.includes(model))
        await set('Chat effort', effort)
        await wait('effort', () => within().querySelector('[aria-label="Model and effort"]').textContent.includes(effort))
        const effortField = await get('Chat effort')
        // No page can see the native browser over it, so the log has to show that it went away.
        await delay(500)
        await record('qa_list', { where, open: false })
        key(effortField, 'Escape')
        await click('Skills', within)
        const skillPanel = await onTop('Skills')
        await record('qa_list', { where, open: true })
        await delay(500)
        await record('qa_list', { where, open: false })
        key(await get('Search skills'), 'Escape')
        await set(field, 'me@qa', within)
        await delay(200)
        if (document.querySelector('[aria-label="Skill list"]')) throw Error('An address opened the skill list')
        const box = await set(field, 'scenario=' + scenario + ' @qa-lo', within)
        await wait('skill', () => document.querySelector('[aria-label="Skill list"] [role=option]')?.textContent.includes('QA 로그인'))
        key(box, 'Enter')
        await wait('chip', () => within().querySelector('[aria-label="Picked skills"]')?.textContent.includes('QA 로그인'))
        if (!box.value.includes('@qa-login ')) throw Error('Not inserted: ' + box.value)
        await click(send, within)
        await answered(scenario, field === 'Question' ? within : undefined)
        await record('qa_composed', { where, enabled, refused, modelPanel, skillPanel })
      }
      const ask = async (scenario, label, within, to = ':chat') => {
        const chip = await wait('chip ' + label, () => [...within()?.querySelectorAll('button') ?? []].find(el => name(el).startsWith('첨부 컨텍스트: ' + label)))
        chip.click()
        const preview = await wait('preview', () => within()?.querySelector('[aria-label="첨부 컨텍스트 미리보기"] pre')?.textContent)
        await set('Send to', to, within)
        await set('Question', 'scenario=' + scenario, within)
        await click(to === ':chat' ? 'Send to Chat' : 'Ask Bot', within)
        // The answer shows in the main window only.
        if (!inWindow) await answered(scenario)
        await record('qa_asked', { scenario, chip: name(chip), preview })
      }
      if (inWindow) return await ask('ask_window', 'Cards', () => document)
      const bot = await wait('the bot', async () => (await invoke('bots_list')).find(b => b.slug === 'asker'))
      await record('qa_restored', { settings: await invoke('agent_settings_list'), skills: await invoke('skill_registry_list', { workspace: null, bot: bot.slug }) })

      await compose('worktree', 'Message', main, 'chat-model', 'low', 'composed', 'Send')
      await click('Cards', dock)
      await ask('ask_cards', 'Cards', dock)
      await click('컨텍스트 첨부', dock)
      await set('Question', 'scenario=ask_without', dock)
      await click('Send to Chat', dock)
      await answered('ask_without')
      await click('Diff', dock)
      await ask('ask_diff', 'Diff', dock)
      await click('Files', dock)
      await click('notes.ts', dock)
      await ask('ask_file', 'notes.ts', dock)

      await click('Terminal', main)
      await click('New terminal')
      const [terminal] = await wait('terminal', async () => (list => list.length && list)(await invoke('pty_list')))
      await wait('shell', () => document.querySelector('.xterm-rows')?.textContent.trim())
      await invoke('pty_write', { id: terminal.id, data: btoa('cat secret.txt\r') })
      await wait('terminal output', () => document.querySelector('.xterm-rows')?.textContent.includes('END-OF-FILE'))
      await click('Ask about what you see here')
      await ask('ask_terminal', terminal.title, () => [...document.querySelectorAll('form')]
        .find(form => form.querySelector('[aria-label="Question"]') && !dock()?.contains(form)))

      // The harness opens the page now.
      await record('qa_page_wanted', {})
      const deadline = Date.now() + 30000
      while (!document.querySelector('section[aria-label="Browser"] [title="QA dock"]')) {
        if (Date.now() > deadline) throw Error('Missing dock page')
        await delay(100)
      }
      await click('Page chat', dock)
      await set('Page agent', 'cli:claude', page)
      await compose('page', 'Question', page, 'page-model', 'max', 'page_composed', 'Send question')
      await ask('ask_browser', 'QA dock', () => [...dock()?.querySelectorAll('form') ?? []].find(form => form.querySelector('[aria-label="Send to"]')))

      await click('Bot Items', dock)
      await ask('ask_bot', 'Bot Items', dock, bot.slug)
      await compose('bot', 'Message', main, 'bot-chat-model', 'medium', 'bot_composed', 'Send')
      // This script runs a second time in that window.
      await invoke('sidecar_window_set', { change: { visible: true, tab: 'cards' } })
      await answered('ask_window')
      await record('qa_composer_complete', { scene })
      return
    }
    if (scene === 22) {
      const record = (event, data) => invoke('log_event', { level: 'info', event, data })
      const agentId = await invoke('custom_agent_add', { name: 'QA Echo', command: '/bin/cat', args: [] })
      const bot = await invoke('bot_create', { meta: { name: 'QA Local', agentId, mode: 'read' } })
      await record('qa_tools_ready', { scene })
      const host = () => document.querySelector('section[aria-label="Browser"]')
      const field = label => host()?.querySelector('[aria-label="' + label + '"]')
      const click = async label => (await wait(label, () => {
        const target = field(label) ?? [...host().querySelectorAll('button')].find(el => el.textContent.trim() === label)
        return target && !target.disabled && target
      })).click()
      const set = (label, value) => {
        const node = field(label)
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value)
        node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
      }
      // The harness runs the navigation and login cases before triggering this page.
      const deadline = Date.now() + 180000
      while (!host()?.querySelector('[title="QA dock"]')) {
        if (Date.now() > deadline) throw Error('Missing dock fixture')
        await delay(100)
      }
      const [item] = await invoke('browser_bookmarks_list')
      if (item.title !== 'Original') throw Error('Missing bookmark')
      await invoke('browser_bookmark_save', { id: item.id, title: 'Edited', url: item.url, folder: 'Local', position: 0 })
      await click('Bookmarks bar')
      await wait('updated bookmark', () => field('Bookmarks')?.textContent.includes('Edited'))
      await click('Zoom in')
      await wait('toolbar zoom', () => field('Reset zoom').textContent === '110%')
      await wait('native toolbar zoom', async () => (await invoke('browser_status')).zoomFactor === 1.1)
      for (const [key, value] of [['=', '125%'], ['-', '110%'], ['0', '100%']]) {
        const event = new KeyboardEvent('keydown', { key, metaKey: true, cancelable: true })
        window.dispatchEvent(event)
        if (!event.defaultPrevented) throw Error('Missed browser zoom shortcut')
        await wait('zoom ' + value, () => field('Reset zoom').textContent === value)
        await wait('persisted zoom ' + value, async () => (await invoke('browser_status')).zoomFactor === parseInt(value) / 100)
      }
      await click('Page chat')
      const handle = await wait('chat resize handle', () => field('Resize page chat'))
      const measure = () => {
        const rect = el => {
          const { x, y, width, height } = el.getBoundingClientRect()
          return { x, y, width, height }
        }
        const slot = rect(field('Browser viewport'))
        const chat = rect(host().querySelector('section[aria-label="Page chat"]'))
        if (!slot.width || !slot.height || !chat.width || slot.x + slot.width > chat.x) throw Error('Dock overlap')
        return { slot, chat }
      }
      const before = measure()
      handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
      await wait('resize', () => handle.getAttribute('aria-valuenow') === '336')
      const after = measure()
      if (after.slot.width >= before.slot.width || after.chat.width <= before.chat.width) throw Error('Dock did not resize')
      await wait('registered providers', () => {
        const ids = Array.from(field('Page agent').options, o => o.value)
        return ids.includes('cli:' + agentId) && ids.includes('bot:' + bot.slug)
      })
      for (const choice of ['cli:' + agentId, 'bot:' + bot.slug, 'cli:' + agentId]) {
        set('Page agent', choice)
        await wait('agent selection', () => field('Page agent').value === choice)
      }
      await wait('selected CLI', () => field('Page agent').value === 'cli:' + agentId)
      await click('Set default')
      await wait('default agent', () => [...host().querySelectorAll('button')].some(el => el.textContent === 'Default'))
      set('Question', 'QA context check')
      await click('Include page context')
      await wait('context enabled', () => field('Include page context').getAttribute('aria-checked') === 'true')
      await click('Send question')
      await wait('local response', () => host().querySelector('[role=log]')?.textContent.includes('untrusted_web_content'))
      await wait('chat width saved', async () => (await invoke('browser_preferences')).chat_panel_width === 336)
      await record('qa_tools_complete', { before, after, agentId, bot: bot.slug, shortcuts: true })
      return
    }
    if (scene === 21) {
      await invoke('log_event', { level: 'info', event: 'qa_browser_ready', data: { scene } })
      const title = '[aria-label="Browser"] [title="Browser QA pins"]'
      await new Promise((resolve) => {
        const detect = () => {
          if (!document.querySelector(title)) return
          observer.disconnect()
          resolve()
        }
        const observer = new MutationObserver(detect)
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['title'] })
        detect()
      })
      const viewport = document.querySelector('[aria-label="Browser viewport"]')
      const initial = viewport.getBoundingClientRect()
      if (!initial.width || !initial.height) throw Error('Empty browser viewport')
      await press('Pick element')
      const field = await wait('browser comment', () => document.querySelector('textarea[aria-label="Comment"]'))
      const reduced = viewport.getBoundingClientRect()
      if (!reduced.height || reduced.height >= initial.height || reduced.bottom > field.getBoundingClientRect().top) {
        throw Error('Comment bar must shrink the browser viewport without overlap')
      }
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, 'Check the button')
      field.dispatchEvent(new Event('input', { bubbles: true }))
      await press('Attach screenshot')
      const save = await wait('browser save', () => {
        const bar = field.closest('section')
        return bar.querySelector('[aria-label="Attach screenshot"][data-state="checked"]') &&
          [...bar.querySelectorAll('button')].find(el => el.textContent.trim() === 'Save' && !el.disabled)
      })
      save.click()
      return
    }
    // WebKit freezes ::details-content transitions in a hidden window.
    // Use the same disclosure rule as the app's reduced-motion stylesheet.
    if ([2, 13, 18].includes(scene)) {
      const sheet = new CSSStyleSheet()
      sheet.replaceSync('details::details-content { transition: none !important }')
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
    }
    switch (scene) {
      case 13:
        await press('Last setup')
        await wait('hook output', () => document.querySelector('details[open] pre')?.textContent.includes('Workspace ready'))
        break
      case 14:
      case 1:
        await wait('Reconnected')
        await wait('terminal', () => document.querySelector('.xterm-rows')?.textContent.includes('Ready'))
        if (scene === 14) break
        document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, metaKey: true, key: 'q' }))
        await wait('Keep sessions running')
        break
      case 2:
        await wait('Approve & Apply')
        await wait('Manage MCP Permissions')
        await press('Read file')
        await wait('tool output', () => document.querySelector('details[open] pre')?.textContent.includes('reduce'))
        break
      case 3:
        await press('Review hooks')
        await wait('Trust Repo Hooks')
        break
      case 4:
        await wait('Send open comments to Agent Chat')
        await wait('total.ts')
        await press('1 open')
        break
      case 5:
        await press('Items')
        await wait('Review first')
        break
      case 6:
      case 10: {
        const select = await wait('bot skills', () => document.querySelector('option[value="bot:atlas"]')?.parentElement)
        select.value = 'bot:atlas'
        select.dispatchEvent(new Event('change', { bubbles: true }))
        await wait('triage')
        if (scene === 10) {
          await press('triage')
          const viewer = await wait('Skill file', () => document.querySelector('select[aria-label="Skill file"]'))
          viewer.selectedIndex = 1
          viewer.dispatchEvent(new Event('change', { bubbles: true }))
          await wait('reference', () => document.querySelector('textarea')?.value.includes('Release checklist'))
        }
        break
      }
      case 7:
        await press('MCP servers')
        await wait('Trust Project MCP')
        await press('Test / Inspect Tools')
        await wait('connected')
        break
      case 8:
        await press('Computer Use')
        await wait('permissions', () => /Granted|Not granted/.test(document.body.innerText))
        break
      case 9:
        await press('Orchestration')
        await wait('Approve release')
        break
      case 11:
        await press('Automations')
        await wait('Daily review')
        break
      case 12:
        await wait('Send open comments to Agent Chat')
        await press('1 open')
        await press('open ·')
        await wait('Resolve')
        break
      case 15:
        await wait('Sample Data')
        await wait('Confluence')
        break
      case 16:
        // The snapshot is of the sidecar window, where this script runs a second time.
        if (!location.search.includes('window=sidecar')) {
          return await window.__TAURI_INTERNALS__.invoke('sidecar_window_set', { change: { visible: true, tab: 'briefing-sample' } })
        }
        await wait('Sample Data')
        await wait('bots to ask', () => document.querySelector('select[aria-label="Send to"] option[value=atlas]'))
        break
      case 17:
        await press('Details')
        await wait('fallback editor', () => document.querySelector('input[aria-label="Fallback 2 model"]')?.value)
        break
      case 18:
        await press('Fallback: claude')
        await wait('usage limit')
        break
      case 19:
        // Its sandbox hides the frame's content from this page; the pixels tell whether it was drawn.
        await wait('frame', () => document.querySelector('iframe[srcdoc]')?.offsetHeight > 200)
        await delay(500)
        break
    }
    // Hidden WebKit can suspend CSS at the first transparent frame.
    // Complete only finite entrance animations and check the mounted dialog.
    await delay(300)
    for (let i = 0; i < 3; i++) {
      document.body.getBoundingClientRect()
      for (const animation of document.getAnimations()) {
        if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish()
      }
      await delay(40)
    }
    if ([1, 3, 10, 12].includes(scene)) {
      await wait('visible dialog', () => {
        const dialog = document.querySelector('[role=dialog]')
        return dialog && dialog.offsetWidth && getComputedStyle(dialog).opacity === '1'
      })
    }
    await delay(150)
    if ([2, 13].includes(scene)) {
      await wait('visible details', () => {
        const content = document.querySelector('details[open] pre')
        const parent = content?.closest('details')
        return content?.offsetHeight && parent &&
          content.getBoundingClientRect().bottom <= parent.getBoundingClientRect().bottom + 1 &&
          getComputedStyle(parent, '::details-content').opacity !== '0'
      })
    }
    if (scene === 3) {
      const dialog = document.querySelector('[role=dialog]')
      const action = [...dialog.querySelectorAll('button')].find(button => button.textContent.trim() === 'Trust Repo Hooks')
      const preview = dialog.querySelector('pre')
      const { top, right, bottom, left, width, height } = action.getBoundingClientRect()
      const viewport = { width: window.innerWidth, height: window.innerHeight }
      if (!width || !height || left < 0 || top < 0 || right > viewport.width || bottom > viewport.height ||
          !action.closest('[data-slot=dialog-footer]') || preview.scrollHeight <= preview.clientHeight) {
        throw Error('Hook trust button is not fully visible beside a scrollable script')
      }
      await invoke('log_event', { level: 'info', event: 'qa_layout',
        data: { scene, top, right, bottom, left, width, height, viewport, previewHeight: preview.clientHeight, scriptHeight: preview.scrollHeight } })
    }
    if (scene === 6) {
      const section = document.querySelector('section[aria-label="Bot"]')
      const card = [...section.querySelectorAll('li')].find(row => row.textContent.includes('triage'))
      const dimensions = [section, card, section.closest('.overflow-y-auto')].map(node => ({
        clientWidth: node.clientWidth, scrollWidth: node.scrollWidth
      }))
      if (dimensions.some(({ clientWidth, scrollWidth }) => !clientWidth || scrollWidth > clientWidth)) {
        throw Error('Long skill description causes horizontal overflow')
      }
      await invoke('log_event', { level: 'info', event: 'qa_layout', data: { scene, dimensions } })
    }
    await window.__TAURI_INTERNALS__.invoke('ui_ready', { painted: true })
  } catch (error) {
    await window.__TAURI_INTERNALS__.invoke('log_event', {
      level: 'error', event: 'qa_missing', data: { scene, error: String(error), rows: document.querySelectorAll('.xterm-rows').length }
    })
  }
}
