// Only navigate real controls on the hidden fixture profile. No DOM replacement.
async (scene) => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
  const wait = async (label, read = () => document.body.innerText.includes(label), ms = 12000) => {
    const deadline = Date.now() + ms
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
    if (scene === 24) {
      // scripts/qa-wave-a-e2e.py coordinates Wave A (Track A1 Phase 10B + Track A2 Automation Visual Schedule Builder).
      const record = (event, data) => invoke('log_event', { level: 'info', event, data })
      const name = el => (
        el.getAttribute('aria-label') ||
        [...(el.labels ?? [])].map(l => l.querySelector('span')?.textContent?.trim()).find(Boolean) ||
        el.textContent || ''
      ).trim()
      const get = (label, within = () => document) => wait(label, () =>
        [...within()?.querySelectorAll('button, [role=tab], textarea, select, input') ?? []].find(el => name(el) === label && !el.disabled))
      const click = async (label, within) => (await get(label, within)).click()
      const set = async (label, value, within) => {
        const node = await get(label, within)
        await wait(label + ' offers ' + value, () => node.tagName !== 'SELECT' || [...node.options].some(o => o.value === value))
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value)
        if (node.tagName !== 'SELECT' && node.type !== 'number' && typeof node.setSelectionRange === 'function') {
          try { node.setSelectionRange(value.length, value.length) } catch {}
        }
        node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
        return node
      }
      const key = (node, value) => node.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }))
      const main = () => document.querySelector('main') ?? document
      const dialog = () => document.querySelector('[role=dialog]')
      const waitTitle = (expected, ms = 120000) => new Promise((resolve, reject) => {
        const deadline = Date.now() + ms
        const tick = async () => {
          if (document.querySelector('section[aria-label="Browser"] [title="' + expected + '"]')) return resolve()
          if (Date.now() > deadline) return reject(Error('Timed out waiting for page title ' + expected))
          await delay(100)
          void tick()
        }
        void tick()
      })

      // A new session starts with the browser closed; signal readiness before Python opens it.
      await record('qa_wave_a_ready', { scene })

      // Stage 2: Python finished live recording + deterministic replay and navigated to /stage2.
      await waitTitle('QA Stage2')
      const liveStatus = await invoke('browser_status')
      const origin = new URL(liveStatus.url).origin
      await invoke('browser_action_save', {
        input: {
          name: 'wave-a-heal',
          displayName: 'WaveA 자가복구',
          description: 'Tests hybrid self-healing on mutated selector',
          allowedOrigins: [origin],
          mode: 'hybrid',
          agentId: 'claude',
          steps: [
            { kind: 'navigate', url: origin + '/mutated' },
            { kind: 'click', anchor: { css: '#old-missing-btn', testId: 'old-btn', ariaLabel: 'Old Button', text: 'Old' } },
            { kind: 'extract', key: 'total', anchor: { css: '#summary-total' }, mode: 'regex', regex: 'Total:\\s*\\$([0-9.]+)' },
            { kind: 'extract', key: 'orders', anchor: { css: '#orders-table' }, mode: 'table' }
          ]
        }
      })
      await invoke('browser_action_save', {
        input: {
          name: 'wave-a-loop',
          displayName: 'WaveA 루프가드',
          description: 'Verifies loop guard retry cap',
          allowedOrigins: [origin],
          mode: 'hybrid',
          agentId: 'claude',
          steps: [
            { kind: 'navigate', url: origin + '/broken' },
            { kind: 'click', anchor: { css: '#never-exists', ariaLabel: 'Missing Target' } }
          ]
        }
      })
      await invoke('browser_action_save', {
        input: {
          name: 'wave-a-otp',
          displayName: 'WaveA 2FA',
          description: 'Verifies 2FA takeover stop',
          allowedOrigins: [origin],
          mode: 'hybrid',
          steps: [
            { kind: 'navigate', url: origin + '/otp' },
            { kind: 'click', anchor: { css: '#login-btn' } }
          ]
        }
      })
      await invoke('browser_action_save', {
        input: {
          name: 'wave-a-captcha',
          displayName: 'WaveA CAPTCHA',
          description: 'Verifies CAPTCHA takeover stop',
          allowedOrigins: [origin],
          mode: 'hybrid',
          steps: [
            { kind: 'navigate', url: origin + '/captcha' },
            { kind: 'click', anchor: { css: '#login-btn' } }
          ]
        }
      })
      await invoke('browser_action_save', {
        input: {
          name: 'wave-a-redirect',
          displayName: 'WaveA 교차출처',
          description: 'Verifies cross-origin redirect block',
          allowedOrigins: [origin],
          mode: 'hybrid',
          steps: [
            { kind: 'navigate', url: origin + '/evil-redirect' }
          ]
        }
      })
      await record('qa_wave_a_stage2_ready', { origin })

      // Stage 3: Python finished hybrid/loop/takeover/redirect checks and navigated to /stage3.
      await waitTitle('QA Stage3')

      // 3a. Settings -> Browser & Vault Action List UI
      await click('Settings & Diagnostics')
      await click('Browser & Vault')
      await wait('action list section', () => document.body.innerText.includes('브라우저 자동화 (Action List)'))
      await wait('recorded action row', () => document.body.innerText.includes('WaveA 리포트'))

      const beforeActions = await invoke('browser_actions_list')
      const beforeAction = beforeActions.find(a => a.name === 'wave-a-report')
      if (!beforeAction) throw Error('Missing recorded wave-a-report action')

      await set('브라우저 액션 검색', 'WaveA 리포트')
      await wait('filtered action', () =>
        document.body.innerText.includes('@wave-a-report') && !document.body.innerText.includes('@wave-a-heal'))
      await set('브라우저 액션 검색', '')
      await wait('restored action list', () => document.body.innerText.includes('@wave-a-heal'))

      // Rename from Settings Action List UI
      await click('이름 변경 WaveA 리포트')
      await set('변경할 표시 이름', '일일 매출 리포트')
      await set('변경할 슬러그', 'daily-sales-report')
      await click('이름 변경 저장', dialog)
      await wait('renamed action visible', () =>
        !dialog() &&
        document.body.innerText.includes('일일 매출 리포트') &&
        document.body.innerText.includes('@daily-sales-report'))

      const afterActions = await invoke('browser_actions_list')
      const afterAction = afterActions.find(a => a.name === 'daily-sales-report')
      const syncedSkills = await invoke('skill_registry_list', { workspace: null, bot: null })
      const syncedSkill = syncedSkills.find(s => s.name === 'daily-sales-report')
      if (!afterAction || afterAction.id !== beforeAction.id || !syncedSkill || syncedSkill.id !== beforeAction.skillId) {
        throw Error('Rename did not preserve immutable id or sync to skill registry')
      }

      // Edit description + inspect step editor
      await click('편집 일일 매출 리포트')
      await wait('step editor vault ref', () =>
        document.querySelector('[aria-label="액션 편집기 일일 매출 리포트"]')?.textContent.includes('vault://'))
      await set('편집 설명', 'Updated WaveA report description')
      await click('변경 사항 저장')
      await wait('updated description visible', () =>
        !document.querySelector('[aria-label="액션 편집기 일일 매출 리포트"]') &&
        document.body.innerText.includes('Updated WaveA report description'))

      // Test Run + outputs JSON preview
      await click('테스트 실행 일일 매출 리포트')
      const previewJson = await wait('outputs json preview', () => {
        const pre = document.querySelector('[aria-label="추출 결과 JSON"]')
        return pre && pre.textContent.includes('142.50') ? pre.textContent : null
      }, 30000)

      // Export JSON
      await click('내보내기 일일 매출 리포트')
      const exportedJson = await wait('exported json textarea', () => {
        const area = document.querySelector('textarea[aria-label="내보낸 액션 JSON"]')
        return area && area.value.includes('orca-lite-browser-action') ? area.value : null
      })
      await click('닫기', dialog)
      await wait('export dialog closed', () => !dialog())

      // Import tampered JSON -> rejected; then import clean exported JSON -> succeeds
      await click('JSON 가져오기')
      const tampered = JSON.stringify({
        format: 'orca-lite-browser-action',
        version: 1,
        action: {
          name: 'tampered-action',
          allowedOrigins: [origin],
          steps: [{ kind: 'navigate', url: origin + '/login' }],
          password: 'leaked-password'
        }
      })
      await set('가져올 액션 JSON', tampered)
      await click('가져오기', dialog)
      const tamperRejected = await wait('tamper rejection alert', () =>
        document.querySelector('[role=dialog] [role=alert]')?.textContent)
      await set('가져올 액션 JSON', exportedJson)
      await click('가져오기', dialog)
      await wait('imported duplicate action', () =>
        !dialog() && document.body.innerText.includes('@daily-sales-report-2'))

      // 3b. Skills page real-time Browser group check
      await click('Skills & MCP')
      await wait('browser skill on skills page', () =>
        main().querySelector('section[aria-label="Browser"]')?.textContent.includes('일일 매출 리포트'))

      // 3c. Chat @브라우저스킬 selection + automatic run + untrusted_web_content agent turn
      await click('Workspaces')
      const box = await set('Message', 'scenario=chat_browser_skill @daily-sales', main)
      await wait('skill option in popover', () => {
        const opt = document.querySelector('[aria-label="Skill list"] [role=option]')
        return opt && opt.textContent.includes('일일 매출 리포트') && opt.textContent.includes('Browser')
      })
      key(box, 'Enter')
      await wait('skill chip picked', () => main().querySelector('[aria-label="Picked skills"]')?.textContent.includes('일일 매출 리포트'))
      if (!box.value.includes('@daily-sales-report ')) throw Error('Not inserted: ' + box.value)
      await click('Send', main)
      await wait('browser skill chat answer', () =>
        main().querySelector('[role=log]')?.textContent.includes('answered_browser_skill wrapped_ok') &&
        ![...document.querySelectorAll('button')].some(el => name(el) === 'Stop'), 30000)

      // 4. Track A2 Automation Visual Schedule Builder UI
      await click('Local Bots')
      await wait('qa-bot loaded', () => document.body.innerText.includes('qa-bot'))
      await click('Automations')
      await set('Schedule', 'cron')
      await wait('default visual summary', () => document.body.innerText.includes('매주 월~금 오전 9:00 실행 (로컬 시간)'))

      await click('간격 반복')
      await click('15분')
      await wait('interval summary', () => document.body.innerText.includes('15분마다 실행 (로컬 시간)'))

      await click('매일')
      await set('실행 시', '9')
      await set('실행 분', '30')
      await wait('daily summary', () => document.body.innerText.includes('매일 오전 9:30 실행 (로컬 시간)'))

      await click('매주')
      await click('평일(월~금)')
      await wait('weekly summary', () => document.body.innerText.includes('매주 월~금 오전 9:30 실행 (로컬 시간)'))

      await click('매월')
      await set('실행 일', '31')
      await wait('monthly summary', () => document.body.innerText.includes('매월 31일 오전 9:30 실행 (로컬 시간)'))

      await click('고급 (직접 Cron)')
      const advancedValue = await wait('synced advanced cron', () => {
        const input = document.querySelector('input[aria-label="Cron expression"]')
        return input && input.value === '30 9 31 * *' ? input.value : null
      })

      // Impossible Cron blocked before save
      await set('Cron expression', '0 0 30 2 *')
      const impossibleError = await wait('impossible cron alert', () =>
        [...document.querySelectorAll('[role=alert]')].map(el => el.textContent).find(t => t?.includes('불가능한 스케줄')))
      const saveBtn = [...document.querySelectorAll('button')].find(el => name(el) === 'Create automation')
      if (!saveBtn || !saveBtn.disabled) throw Error('Impossible cron did not disable Create automation button')

      // Bidirectional sync back to Easy mode + capture next 3 local runs
      await set('Cron expression', '0 9 * * 1-5')
      await click('쉬운 설정')
      const weekdayPressed = await wait('weekday shortcut synced', () =>
        [...document.querySelectorAll('button')].find(el => name(el) === '평일(월~금)')?.getAttribute('aria-pressed') === 'true')
      const schedulePreviewRuns = [...document.querySelectorAll('[aria-label="스케줄 미리보기"] ol li')]
        .map(li => li.textContent.replace(/^\d+\.\s*/, '').trim())
      if (schedulePreviewRuns.length !== 3) throw Error('Expected 3 next-run previews')

      // Save automation and verify list card display
      await set('Name', 'WaveA 평일 리포트')
      await set('Prompt', 'Run weekday check')
      await click('Create automation')
      await wait('saved schedule card', () =>
        document.body.innerText.includes('WaveA 평일 리포트') &&
        document.body.innerText.includes('다음 실행:') &&
        !!document.querySelector('[title="0 9 * * 1-5"]'))

      await record('qa_wave_a_complete', {
        renameBeforeId: beforeAction.id,
        renameAfterId: afterAction.id,
        skillId: syncedSkill.id,
        previewJson,
        exportedJson,
        tamperRejected,
        advancedValue,
        impossibleError,
        weekdayPressed,
        schedulePreviewRuns
      })
      return
    }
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
