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
  let stopChatProbe
  try {
    if (scene === 30) {
      const button = (label, within = document) => [...within.querySelectorAll('button')]
        .find(el => (el.getAttribute('aria-label') || el.textContent).trim() === label && !el.disabled)
      const form = () => document.querySelector('textarea[aria-label="Message"]')
      const rows = () => [...document.querySelectorAll('ol[aria-label="Waiting requests"] > li')]
      const row = text => rows().find(el => el.querySelector('p')?.textContent === text)
      const fixtureLabels = new Map(['Item577-A', 'Item577-B 한글', 'Item577-C', 'Item577-D', 'Item577-E']
        .map((prompt, index) => [prompt, 'ABCDE'[index]]))
      const inputs = []
      let dispatch
      const ownUuid = Object.getOwnPropertyDescriptor(crypto, 'randomUUID')
      const randomUuid = crypto.randomUUID
      // Read the ID the real composer creates during the observed event.
      crypto.randomUUID = function () {
        const id = randomUuid.call(this)
        dispatch?.generatedIds.push(id)
        return id
      }
      const observe = event => {
        let label, target, requestId = null
        if (event.type === 'keydown' && event.target === form()) {
          label = fixtureLabels.get(event.target.value)
          target = 'composer'
        } else if (event.type === 'submit' && event.target === form()?.form &&
                   event.submitter?.getAttribute('aria-label') === 'Add to waiting requests') {
          label = fixtureLabels.get(form()?.value)
          target = 'queue-form'
        } else if (event.type === 'click') {
          const clicked = event.target.closest('button')
          if (clicked?.getAttribute('aria-label') === 'Add to waiting requests' && clicked.form === form()?.form) {
            label = fixtureLabels.get(form()?.value)
            target = 'queue-send'
          } else {
            const item = clicked?.closest('li[data-waiting-request]')
            if (item?.parentElement?.getAttribute('aria-label') === 'Waiting requests' && clicked.textContent.trim() === 'Steer') {
              label = fixtureLabels.get(item.querySelector('p')?.textContent)
              target = 'waiting-steer'
              requestId = item.dataset.waitingRequest
            }
          }
        }
        if (!target) return
        const input = {
          sequence: inputs.length + 1, time: event.timeStamp, label: label ?? null, type: event.type, target, requestId,
          key: event.type === 'keydown' ? (event.key === 'Enter' ? 'Enter' : 'Other') : null,
          ctrl: event.ctrlKey ?? false, shift: event.shiftKey ?? false, alt: event.altKey ?? false, meta: event.metaKey ?? false,
          composing: event.isComposing ?? false, repeat: event.repeat ?? false, trusted: event.isTrusted,
          generatedIds: []
        }
        inputs.push(input)
        dispatch = input
        queueMicrotask(() => { if (dispatch === input) dispatch = undefined })
      }
      const watched = ['keydown', 'click', 'submit']
      for (const type of watched) document.addEventListener(type, observe, true)
      stopChatProbe = () => {
        for (const type of watched) document.removeEventListener(type, observe, true)
        if (ownUuid) Object.defineProperty(crypto, 'randomUUID', ownUuid)
        else delete crypto.randomUUID
        try {
          localStorage.removeItem('orca-lite:chat-drafts')
          localStorage.removeItem('orca-lite:chat-open')
        } catch {}
      }
      const fill = async text => {
        const node = await wait('chat composer', form)
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(node, text)
        node.dispatchEvent(new Event('input', { bubbles: true }))
        return node
      }
      const enter = (node, mods = {}) => node.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', bubbles: true, cancelable: true, ...mods
      }))
      const readyToSend = (text, label) => wait(`Codex composer ready for ${text}`, () => {
        const node = form()
        return node?.value === text && node.form?.querySelector('[aria-label="Agent"]')?.textContent.trim() === 'Codex'
          && button(label, node.form) ? node : null
      })
      const compose = async (text, label) => {
        await fill(text)
        return readyToSend(text, label)
      }
      let sidebar
      let checkOtherDrafts
      let focusSidebarRow
      let finishSidebar
      const bots = await invoke('bots_list', {})
      if (['steer-qa-a', 'steer-qa-b'].every(slug => bots?.some(bot => bot.slug === slug))) {
        const chatGroupName = suffix => 'Steer QA ' + suffix + ' chats'
        const group = suffix => document.querySelector('[role="group"][aria-label="' + chatGroupName(suffix) + '"]')
        for (const suffix of ['A', 'B']) {
          const name = chatGroupName(suffix)
          await wait('group or collapsed disclosure for ' + name, () => {
            if (group(suffix)) return true
            const show = button('Show ' + name)
            if (show?.getAttribute('aria-expanded') !== 'false') return false
            show.click()
            return true
          })
        }
        const cards = suffix => [...(group(suffix)?.querySelectorAll('button[data-bot-chat-id]') ?? [])]
        const ids = suffix => cards(suffix).map(el => Number(el.dataset.botChatId))
        await wait('three chats in each of Steer QA A chats and Steer QA B chats', () => cards('A').length === 3 && cards('B').length === 3)
        const [sameBotRow, activeRow] = cards('A')
        const [otherBotRow] = cards('B')
        const [sameBot, active] = ids('A')
        const [otherBot] = ids('B')
        for (const [node, id] of [[sameBotRow, sameBot], [activeRow, active], [otherBotRow, otherBot]]) {
          if (!node.textContent.includes('#' + id) || !node.getAttribute('aria-label')?.includes('(chat ' + id + ')')) {
            throw Error('Missing distinguishable chat identity: ' + id)
          }
        }
        sidebar = { active, sameBot, otherBot, before: ids('A'), otherOrder: ids('B') }
        const open = async (node, draft) => {
          node.click()
          await wait('sidebar selection ' + node.dataset.botChatId, () =>
            node.getAttribute('aria-current') === 'true' && form()?.value === draft)
        }
        const sameBotDraft = 'Draft in the other same-name chat'
        const otherBotDraft = 'Draft in the other bot'
        await open(sameBotRow, '')
        await fill(sameBotDraft)
        await open(otherBotRow, '')
        await fill(otherBotDraft)
        await open(activeRow, '')
        checkOtherDrafts = async () => {
          await open(sameBotRow, sameBotDraft)
          if (rows().length) throw Error('Waiting list shown in the other same-name chat')
          await open(otherBotRow, otherBotDraft)
          if (rows().length) throw Error('Waiting list shown in the other bot')
          await open(activeRow, '')
        }
        focusSidebarRow = () => activeRow.focus()
        finishSidebar = async () => {
          await wait('reply moved its chat to the top', () => ids('A')[0] === active)
          if (ids('B').join() !== sidebar.otherOrder.join() || activeRow.getAttribute('aria-current') !== 'true'
              || document.activeElement !== activeRow) {
            throw Error('The sidebar lost its active chat, focus or another bot order')
          }
          sidebar.after = ids('A')
          await checkOtherDrafts()
          await invoke('log_event', { level: 'info', event: 'qa_chat_sidebar', data: sidebar })
        }
      }
      enter(await compose('Item577-A', 'Send'), { ctrlKey: true })
      await wait('first reply active', () => document.body.innerText.includes('Item577 fixture active'))
      const composing = await compose('Item577-B 한글', 'Add to waiting requests')
      if (!enter(composing, { shiftKey: true })) throw Error('Shift+Enter was captured')
      composing.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '한' }))
      if (!enter(composing, { ctrlKey: true, isComposing: true })) throw Error('IME Enter was captured')
      composing.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '한글' }))
      const waiting = await wait('queue button after IME', () => button('Add to waiting requests'))
      waiting.click()
      await wait('first waiting input', () => row('Item577-B 한글'))
      enter(await compose('Item577-C', 'Add to waiting requests'))
      await wait('second waiting input', () => row('Item577-C'))
      enter(await compose('Item577-D', 'Add to waiting requests'))
      await wait('third waiting input', () => row('Item577-D'))
      if (rows().map(el => el.querySelector('p').textContent).join('|') !== 'Item577-B 한글|Item577-C|Item577-D') {
        throw Error('The visible queue is out of order')
      }
      if (checkOtherDrafts) await checkOtherDrafts()
      await wait('original waiting list restored', () => rows().length === 3)
      const snapshot = await wait('three visible waiting requests with enabled Steer buttons', () => {
        const entries = rows()
        const list = entries[0]?.parentElement
        if (entries.length !== 3 || !list) return null
        const box = node => {
          const { x, y, width, height } = node.getBoundingClientRect()
          return [x, y, width, height]
        }
        const inside = ([x, y, w, h], [left, top, width, height]) =>
          w > 0 && h > 0 && x >= left && y >= top && x + w <= left + width && y + h <= top + height
        const viewport = [0, 0, innerWidth, innerHeight]
        const visible = entries.map(item => {
          const control = button('Steer', item)
          if (!control || !item.dataset.waitingRequest) return null
          const bounds = box(item), steerBounds = box(control)
          return inside(bounds, viewport) && inside(bounds, box(list)) && inside(steerBounds, bounds)
            ? { label: fixtureLabels.get(item.querySelector('p')?.textContent), requestId: item.dataset.waitingRequest, bounds, steerBounds }
            : null
        })
        return visible.every(Boolean) ? { viewport: [innerWidth, innerHeight], entries: visible } : null
      })
      await invoke('log_event', { level: 'info', event: 'qa_chat_waiting_visible', data: snapshot })
      await wait('native waiting snapshot', () => window.__qaShotDone === 30)
      const steer = await wait('waiting steer action', () => row('Item577-C') && button('Steer', row('Item577-C')))
      steer.click()
      await wait('selected request acknowledged', () => !row('Item577-C') && row('Item577-B 한글') && row('Item577-D'))
      const steering = await compose('Item577-E', 'Add to waiting requests')
      if (focusSidebarRow) focusSidebarRow()
      enter(steering, { ctrlKey: true })
      await wait('FIFO complete', () => document.body.innerText.includes('Item577 fixture answer D') && rows().length === 0)
      if (finishSidebar) await finishSidebar()
      await invoke('log_event', { level: 'info', event: 'qa_chat_observed_input', data: { inputs } })
      await invoke('log_event', { level: 'info', event: 'qa_chat_steer_done', data: {
        viewport: [innerWidth, innerHeight], firstSubmitReady: true, shiftEnterReleased: true, compositionEnterReleased: true, fifoDrained: true
      } })
      await invoke('ui_ready', { painted: true })
      return
    }
    if (scene === 29) {
      // scripts/qa-phase12-e2e.py coordinates Phase 12 live E2E across all 5 features in the real signed app.
      const record = (event, data) => invoke('log_event', { level: 'info', event, data })
      const detailsSheet = new CSSStyleSheet()
      detailsSheet.replaceSync('details::details-content { transition: none !important } [data-slot="dialog-overlay"][data-state="closed"], [data-slot="dialog-content"][data-state="closed"], [data-slot="popover-content"][data-state="closed"], [data-slot="dropdown-menu-content"][data-state="closed"] { animation: none !important; transition: none !important }')
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, detailsSheet]

      const CHROME_EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}✓✔✗✘✕✖★☆●○◆◇▲△▼▽]/gu
      const name = el => (
        el.getAttribute('aria-label') ||
        [...(el.labels ?? [])].map(l => l.querySelector('span')?.textContent?.trim()).find(Boolean) ||
        el.textContent || ''
      ).trim()
      const findEl = (label, within = () => document, prefix = false) =>
        [...within()?.querySelectorAll('button, [role=tab], [role=menuitem], [role=checkbox], [role=switch], textarea, select, input') ?? []]
          .find(el => {
            const n = name(el)
            return (prefix ? n.startsWith(label) : n === label) && !el.disabled
          })
      const get = (label, within = () => document, prefix = false, ms = 20000) =>
        wait(label, () => findEl(label, within, prefix), ms)
      const click = async (label, within, prefix = false) => (await get(label, within, prefix)).click()
      const setTextarea = async (label, value, within = () => document) => {
        const node = await get(label, within)
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value)
        if (typeof node.setSelectionRange === 'function') {
          try { node.setSelectionRange(value.length, value.length) } catch {}
        }
        node.dispatchEvent(new Event('input', { bubbles: true }))
        return node
      }
      const key = (node, value, extra = {}) =>
        node.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...extra }))
      const main = () => document.querySelector('main[data-workspace-shell-content]') ?? document.querySelector('main') ?? document
      const logBox = () => main().querySelector('[role="log"][aria-label="Conversation"]')
      const dock = () => document.querySelector('aside[aria-label="Sidecar"]')
      const sideChat = () => dock()?.querySelector('section[aria-label="사이드 챗"]')
      const cmdPane = () => dock()?.querySelector('section[aria-label="CMD"]')
      const statusBar = () => document.querySelector('footer[aria-label="Status bar"]')
      const quoteBar = () => document.querySelector('[data-slot="popover-content"][role="menu"][aria-label="선택 텍스트 인용"]')
      const chatMenu = () => document.querySelector('[data-slot="popover-content"][role="menu"][aria-label="채팅 메뉴"]')

      const requestResize = async (width, height) => {
        await record('qa_p12_resize_req', { width, height })
        await wait('window width ' + width, () => Math.abs(window.innerWidth - width) <= 4, 15000)
        await delay(180)
      }
      const measureOverflow = (label) => {
        const rootEl = document.documentElement
        const mainEl = main()
        const headerEl = mainEl.querySelector('header')
        const bodyEl = logBox()
        const barEl = statusBar()
        const diff = (el) => el ? Math.max(0, el.scrollWidth - el.clientWidth) : 0
        return {
          label,
          innerWidth: window.innerWidth,
          root: diff(rootEl),
          main: diff(mainEl),
          header: diff(headerEl),
          chatBody: diff(bodyEl),
          statusBar: diff(barEl)
        }
      }

      const selectSnippet = async (needle) => {
        const box = await wait('conversation log', () => logBox(), 15000)
        const found = await wait('text node ' + needle, () => {
          const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT)
          while (walker.nextNode()) {
            const node = walker.currentNode
            if (node.parentElement?.closest('[data-message-id]') && node.textContent.includes(needle)) {
              return node
            }
          }
          return null
        }, 15000)
        const parentEl = found.parentElement
        parentEl.scrollIntoView({ block: 'center' })
        await delay(40)
        const idx = found.textContent.indexOf(needle)
        const range = document.createRange()
        range.setStart(found, idx)
        range.setEnd(found, idx + needle.length)
        box.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
        const sel = window.getSelection()
        sel.removeAllRanges()
        sel.addRange(range)
        document.dispatchEvent(new Event('selectionchange'))
        box.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }))
        box.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }))
        return parentEl
      }

      const selectCodeBlock = async (needle) => {
        const box = await wait('conversation log', () => logBox(), 15000)
        const codeEl = await wait('code block ' + needle, () =>
          [...box.querySelectorAll('pre code')].find(el => el.textContent.includes(needle)), 15000)
        codeEl.scrollIntoView({ block: 'center' })
        await delay(40)
        const range = document.createRange()
        range.selectNodeContents(codeEl)
        box.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
        const sel = window.getSelection()
        sel.removeAllRanges()
        sel.addRange(range)
        document.dispatchEvent(new Event('selectionchange'))
        box.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }))
        box.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }))
        return codeEl
      }

      const openContextMenu = async (targetEl, clientX = 320, clientY = 260) => {
        await wait('quote bar before contextmenu', () => !!quoteBar(), 10000)
        targetEl.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true, cancelable: true, button: 2, clientX, clientY
        }))
        const menu = await wait('chat context menu', () => chatMenu(), 10000)
        await wait('quote bar closed by menu', () => !quoteBar(), 5000)
        return menu
      }

      const menuLabels = (menu) =>
        [...menu.querySelectorAll('[role="menuitem"]')].map(el => el.textContent.trim())

      const clickMenuItem = async (menu, label) => {
        const item = [...menu.querySelectorAll('[role="menuitem"]')].find(el => el.textContent.trim() === label)
        if (!item) throw Error('Menu item missing: ' + label + ' in ' + JSON.stringify(menuLabels(menu)))
        item.click()
        await wait('chat menu closed after ' + label, () => !chatMenu(), 10000)
      }

      const repos = await invoke('repos_list')
      const workspace = repos[0]?.worktrees?.[0]?.path
      if (!workspace) throw Error('Missing workspace in Scene 29')
      const allThreads = await invoke('threads_list', { kind: 'worktree', scope: workspace })
      const byTitle = (t) => allThreads.find(row => row.title === t)
      const readTid = byTitle('P12_MODE_READ')?.id
      const askTid = byTitle('P12_MODE_ASK')?.id
      const editTid = byTitle('P12_MODE_EDIT')?.id
      const fullTid = byTitle('P12_MODE_FULL')?.id
      if (!readTid || !askTid || !editTid || !fullTid) {
        throw Error('Missing seeded mode threads: ' + JSON.stringify({ readTid, askTid, editTid, fullTid }))
      }

      await wait('P12 Main Chat rendered', () => logBox()?.textContent.includes('P12_QUOTE_MAIN_ALPHA'), 20000)
      await record('qa_p12_ready', { scene, workspace, readTid, askTid, editTid, fullTid })

      // =========================================================================
      // SCENARIO 1 & 2 (MAIN CHAT): Drag Quote Floating Bar & Right-Click Menu
      // =========================================================================
      const composer = () => main().querySelector('textarea[aria-label="Message"]')
      await setTextarea('Message', '기존 메인 초안', main)
      await selectSnippet('P12_QUOTE_MAIN_ALPHA')
      const mainBar = await wait('main floating quote bar', () => quoteBar(), 10000)
      const mainBarSlot = mainBar.getAttribute('data-slot')
      const mainBarRole = mainBar.getAttribute('role')
      const mainBarItems = menuLabels(mainBar)
      await clickMenuItem(mainBar, '인용')
      await wait('main quote inserted', () => {
        const val = composer()?.value ?? ''
        return val.includes('기존 메인 초안') && val.includes('> P12_QUOTE_MAIN_ALPHA')
      }, 10000)
      const mainQuoteValue = composer().value
      const mainQuoteFocused = document.activeElement === composer()

      // Negative checks: empty selection & composer selection must NOT show floating bar
      window.getSelection().removeAllRanges()
      logBox().dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      await delay(140)
      const noBarOnEmpty = !quoteBar()
      await setTextarea('Message', 'composer input selection test', main)
      composer().focus()
      composer().setSelectionRange(0, 14)
      composer().dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      document.dispatchEvent(new Event('selectionchange'))
      await delay(140)
      const noBarOnComposer = !quoteBar()
      await setTextarea('Message', '', main)

      // Context menu: viewport clamping + floating bar closed + keyboard ArrowDown/ArrowUp/Escape + Enter
      const targetAlpha = await selectSnippet('P12_QUOTE_MAIN_ALPHA')
      const clampedMenu = await openContextMenu(targetAlpha, window.innerWidth - 10, window.innerHeight - 10)
      const mRect = clampedMenu.getBoundingClientRect()
      const menuClamped = mRect.left >= 7 && mRect.top >= 7 && mRect.right <= window.innerWidth - 7 && mRect.bottom <= window.innerHeight - 7
      const menuSlot = clampedMenu.getAttribute('data-slot')
      const menuRole = clampedMenu.getAttribute('role')
      const initialFocusLabel = document.activeElement?.textContent?.trim() ?? ''
      key(clampedMenu, 'ArrowDown')
      const afterDownLabel = document.activeElement?.textContent?.trim() ?? ''
      key(clampedMenu, 'ArrowUp')
      const afterUpLabel = document.activeElement?.textContent?.trim() ?? ''
      key(clampedMenu, 'Escape')
      await wait('menu closed on Escape', () => !chatMenu(), 5000)

      // Action 1: ArrowDown + Enter -> "사이드 챗에서 물어보기"
      const targetAlpha2 = await selectSnippet('P12_QUOTE_MAIN_ALPHA')
      const menuForSide = await openContextMenu(targetAlpha2, 360, 260)
      key(menuForSide, 'ArrowDown')
      key(menuForSide, 'Enter')
      await wait('side chat opened via Enter', () =>
        sideChat()?.querySelector('[aria-label="첨부 인용"]')?.textContent.includes('P12_QUOTE_MAIN_ALPHA'), 15000)

      // Action 2: "사이드 챗에 쉽게 설명 요청 (Explain)"
      const targetBeta = await selectSnippet('P12_FIND_NEEDLE_BETA')
      const menuForExplain = await openContextMenu(targetBeta, 360, 260)
      await clickMenuItem(menuForExplain, '사이드 챗에 쉽게 설명 요청 (Explain)')
      await wait('side chat explain reply', () =>
        sideChat()?.querySelector('[aria-label="사이드 챗 대화"]')?.textContent.includes('P12_EXPLAIN_OK'), 25000)

      // Action 3: "현재 대화에서 찾기" -> opens FindBar prefilled with selection
      const targetBeta2 = await selectSnippet('P12_FIND_NEEDLE_BETA')
      const menuForFind = await openContextMenu(targetBeta2, 360, 260)
      await clickMenuItem(menuForFind, '현재 대화에서 찾기')
      const findInput = await wait('find bar prefilled', () => {
        const inp = main().querySelector('[data-find-bar] input')
        return inp && inp.value === 'P12_FIND_NEEDLE_BETA' ? inp : null
      }, 10000)
      const findMarks = await wait('find bar highlight marks', () => {
        const n = main().querySelectorAll('mark[data-match="start"]').length
        return n >= 1 ? n : null
      }, 10000)
      await click('검색 닫기', main)
      await wait('find bar closed', () => !main().querySelector('[data-find-bar]'), 5000)

      // Action 4: "폴더 열기" — valid local file + malicious injection payloads blocked
      const targetFile = await selectSnippet('src/hello.txt:3')
      const menuForValidReveal = await openContextMenu(targetFile, 360, 260)
      const revealLabel = menuLabels(menuForValidReveal).find(l => l.startsWith('폴더 열기'))
      await clickMenuItem(menuForValidReveal, revealLabel)
      await wait('reveal success toast', () => document.body.innerText.includes('폴더를 열었습니다'), 10000)
      const revealValidRpc = await invoke('reveal_path_in_file_manager', { candidateText: 'src/hello.txt:3', fallbackDir: workspace })
      const revealProseRpc = await invoke('reveal_path_in_file_manager', { candidateText: 'ordinary prose text', fallbackDir: workspace })

      const targetMal = await selectSnippet('$(whoami)')
      const menuForMalReveal = await openContextMenu(targetMal, 360, 260)
      await clickMenuItem(menuForMalReveal, revealLabel)
      await wait('reveal blocked toast', () => document.body.innerText.includes('안전하지 않은 경로라 차단했습니다'), 10000)
      const revealBlockedPayloads = []
      for (const bad of ['$(whoami)', '; rm -rf /', '../escape']) {
        revealBlockedPayloads.push({
          payload: bad,
          result: await invoke('reveal_path_in_file_manager', { candidateText: bad, fallbackDir: workspace })
        })
      }

      // Action 5: Conditional URL — javascript:alert(1) NOT offered, https:// offered, http://127.0.0.1 opens :browser!
      const targetJs = await selectSnippet('javascript:alert(1)')
      const menuForJs = await openContextMenu(targetJs, 360, 260)
      const jsHasBrowserOpen = menuLabels(menuForJs).includes('내장 브라우저로 열기')
      key(menuForJs, 'Escape')
      await wait('js menu closed', () => !chatMenu(), 5000)

      const targetHttps = await selectSnippet('https://example.com/p12-ref')
      const menuForHttps = await openContextMenu(targetHttps, 360, 260)
      const httpsHasBrowserOpen = menuLabels(menuForHttps).includes('내장 브라우저로 열기')
      key(menuForHttps, 'Escape')
      await wait('https menu closed', () => !chatMenu(), 5000)

      const localUrlEl = await wait('local url text', () => {
        const walker = document.createTreeWalker(logBox(), NodeFilter.SHOW_TEXT)
        while (walker.nextNode()) {
          if (walker.currentNode.textContent.includes('/p12-link')) return walker.currentNode
        }
        return null
      }, 10000)
      const localUrlText = localUrlEl.textContent.match(/http:\/\/127\.0\.0\.1:\d+\/p12-link/)?.[0]
      if (!localUrlText) throw Error('Local fixture URL missing in main chat')
      const targetLocalUrl = await selectSnippet(localUrlText)
      const menuForLocalUrl = await openContextMenu(targetLocalUrl, 360, 260)
      await clickMenuItem(menuForLocalUrl, '내장 브라우저로 열기')
      await wait('sidecar browser opened local link', async () => {
        const st = await invoke('browser_status')
        return !!dock()?.querySelector('section[aria-label="Browser"]') && st.open && !st.loading && st.title === 'P12 Browser Target'
      }, 25000)
      await click('Close browser', dock)
      await wait('sidecar browser closed cleanly', async () =>
        !dock()?.querySelector('section[aria-label="Browser"]') && !(await invoke('browser_status')).open, 10000)

      // Action 6: Conditional code/command -> "Sidecar CMD 창에 붙여넣기" (strips newline/control chars, NO auto-exec!)
      const codeTarget = await selectCodeBlock('P12_CMD_PASTE_LINE1')
      const menuForCmd = await openContextMenu(codeTarget, 360, 260)
      const codeHasCmdPaste = menuLabels(menuForCmd).includes('Sidecar CMD 창에 붙여넣기')
      await clickMenuItem(menuForCmd, 'Sidecar CMD 창에 붙여넣기')
      await wait('sidecar cmd opened and pasted text visible', () => {
        const rows = cmdPane()?.querySelector('.xterm-rows')?.textContent ?? ''
        return rows.includes('P12_CMD_PASTE_LINE1') && rows.includes('P12_CMD_PASTE_LINE2')
      }, 20000)
      const directPaste = await invoke('sidecar_cmd_paste', {
        text: '\x1b[200~echo P12_NOEXEC\r\ntouch p12-paste-must-not-exist\n\x1b[201~',
        cwd: workspace
      })
      await delay(350)
      // Close :cmd cleanly and close sidecar before switching pages so BotsPage does not respawn :cmd
      await click('세션 닫기', cmdPane)
      await wait('cmd closed after paste test', async () => !(await invoke('sidecar_cmd_status')).open, 15000)
      if (dock()) {
        await click('사이드카 닫기', main)
        await wait('sidecar closed after paste test', () => !dock(), 10000)
      }

      // Action 7: "선택 내용으로 새 대화 시작"
      const targetGamma = await selectSnippet('P12_NEW_THREAD_GAMMA')
      const menuForNewChat = await openContextMenu(targetGamma, 360, 260)
      await clickMenuItem(menuForNewChat, '선택 내용으로 새 대화 시작')
      await wait('new chat started with quoted selection', () =>
        !logBox() && (composer()?.value ?? '').includes('> P12_NEW_THREAD_GAMMA'), 10000)
      const newChatQuoteValue = composer().value
      await setTextarea('Message', '', main)

      await record('qa_p12_s12_main_done', {
        mainBarSlot,
        mainBarRole,
        mainBarItems,
        mainQuoteValue,
        mainQuoteFocused,
        noBarOnEmpty,
        noBarOnComposer,
        menuSlot,
        menuRole,
        menuClamped,
        initialFocusLabel,
        afterDownLabel,
        afterUpLabel,
        findPrefilled: findInput.value,
        findMarks,
        revealValidRpc,
        revealProseRpc,
        revealBlockedPayloads,
        jsHasBrowserOpen,
        httpsHasBrowserOpen,
        codeHasCmdPaste,
        directPaste,
        newChatQuoteValue
      })

      // =========================================================================
      // SCENARIO 1 & 2 (BOT CHAT): Drag Quote Floating Bar & Right-Click Menu
      // =========================================================================
      await click('Local Bots')
      await wait('bot chat rendered', () => logBox()?.textContent.includes('P12_QUOTE_BOT_DELTA'), 20000)
      await setTextarea('Message', '기존 봇 초안', main)
      await selectSnippet('P12_QUOTE_BOT_DELTA')
      const botBar = await wait('bot floating quote bar', () => quoteBar(), 10000)
      const botBarSlot = botBar.getAttribute('data-slot')
      const botBarRole = botBar.getAttribute('role')
      await clickMenuItem(botBar, '인용')
      await wait('bot quote inserted', () => {
        const val = composer()?.value ?? ''
        return val.includes('기존 봇 초안') && val.includes('> P12_QUOTE_BOT_DELTA')
      }, 10000)
      const botQuoteValue = composer().value
      const botQuoteFocused = document.activeElement === composer()

      window.getSelection().removeAllRanges()
      logBox().dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      await delay(120)
      const botNoBarEmpty = !quoteBar()
      await setTextarea('Message', 'bot composer selection test', main)
      composer().focus()
      composer().setSelectionRange(0, 10)
      composer().dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      document.dispatchEvent(new Event('selectionchange'))
      await delay(120)
      const botNoBarComposer = !quoteBar()
      await setTextarea('Message', '', main)

      const botTargetDelta = await selectSnippet('P12_QUOTE_BOT_DELTA')
      const botMenu = await openContextMenu(botTargetDelta, 360, 260)
      await clickMenuItem(botMenu, '사이드 챗에서 물어보기')
      await wait('bot side chat received quote', () =>
        sideChat()?.querySelector('[aria-label="첨부 인용"]')?.textContent.includes('P12_QUOTE_BOT_DELTA'), 15000)

      const botTargetReadme = await selectSnippet('README.md')
      const botMenuReveal = await openContextMenu(botTargetReadme, 360, 260)
      await clickMenuItem(botMenuReveal, revealLabel)
      await wait('bot reveal toast', () => document.body.innerText.includes('폴더를 열었습니다'), 10000)

      await record('qa_p12_s12_bot_done', {
        botBarSlot,
        botBarRole,
        botQuoteValue,
        botQuoteFocused,
        botNoBarEmpty,
        botNoBarComposer
      })

      // =========================================================================
      // SCENARIO 3: Statusline Prefill TPS · Decode TPS · Cache Hit
      // =========================================================================
      await click('Workspaces')
      await wait('back on workspaces', () => !!composer(), 15000)
      // Close sidecar if open to start clean, ensure New chat
      if (dock()) {
        await click('사이드카 닫기', main)
        await wait('sidecar closed', () => !dock(), 10000)
      }
      const newBtn = findEl('New chat', main)
      if (newBtn) {
        newBtn.click()
        await delay(120)
      }

      const sendPrompt = async (promptText) => {
        await setTextarea('Message', promptText, main)
        await click('Send', main)
      }
      const perfEl = () => statusBar()?.querySelector('[data-testid="perf-metrics"]')
      const noBadNumbers = () => {
        const text = (statusBar()?.textContent ?? '') + '\n' + (perfEl()?.getAttribute('title') ?? '')
        return !/\b(?:NaN|Infinity)\b/.test(text)
      }

      // Turn 1: TTFT estimate + decode TPS + cache hit
      await sendPrompt('P12_TURN_TTFT')
      await wait('turn 1 ttft perf displayed', () => {
        const el = perfEl()
        const t = el?.textContent ?? ''
        return t.includes('Pre ~') && /Dec \d/.test(t) && t.includes('Cache 14.2k (84%)')
      }, 25000)
      const ttftText = perfEl().textContent.trim()
      const ttftTitle = perfEl().getAttribute('title') ?? ''
      const ttftNoBad = noBadNumbers()

      // Turn 2: Exact server prefill_ms (NO `~`)
      await sendPrompt('P12_TURN_EXACT')
      await wait('turn 2 exact perf displayed', () => {
        const t = perfEl()?.textContent ?? ''
        return t.includes('Pre 9k t/s') && !t.includes('Pre ~') && t.includes('Dec 90.0 t/s') && t.includes('Cache 3k (67%)')
      }, 25000)
      const exactText = perfEl().textContent.trim()
      const exactTitle = perfEl().getAttribute('title') ?? ''
      const exactNoBad = noBadNumbers()

      // Turn 3: Missing usage -> honest `—`, ZERO NaN/Infinity
      await sendPrompt('P12_TURN_EMPTY')
      await wait('turn 3 empty reply done', () => logBox()?.textContent.includes('No usage reply'), 25000)
      await wait('turn 3 dashes shown', () => {
        const t = perfEl()?.textContent ?? ''
        return t.includes('Pre —') && t.includes('Dec —') && t.includes('Cache —')
      }, 15000)
      const emptyText = perfEl().textContent.trim()
      const emptyNoBad = noBadNumbers()

      // Turn 4: Error turn -> honest `—`, ZERO NaN/Infinity
      await sendPrompt('P12_TURN_ERROR')
      await wait('turn 4 failed status', () => logBox()?.textContent.includes('Failed'), 25000)
      await delay(200)
      const errorText = perfEl()?.textContent?.trim() ?? ''
      const errorNoBad = noBadNumbers()

      // Re-run Turn 2 so live numbers are visible for 900px overflow & settings toggle verification
      await sendPrompt('P12_TURN_EXACT')
      await wait('exact metrics restored', () => (perfEl()?.textContent ?? '').includes('Pre 9k t/s'), 25000)

      // 900px narrow overflow check
      await requestResize(900, 760)
      const statusNarrow900 = measureOverflow('statusline_900')
      await requestResize(1280, 860)

      // Settings toggles (showPrefillTps / showDecodeTps / showCacheHit)
      await click('Settings & Diagnostics')
      await click('Status bar')
      await wait('status bar settings loaded', () => !!findEl('Prefill TPS'), 15000)
      await click('Prefill TPS')
      await wait('prefill hidden', () => {
        const t = perfEl()?.textContent ?? ''
        return !t.includes('Pre ') && t.includes('Dec ') && t.includes('Cache ')
      }, 10000)
      const afterHidePrefill = perfEl().textContent.trim()
      await click('Decode TPS')
      await wait('decode hidden', () => {
        const t = perfEl()?.textContent ?? ''
        return !t.includes('Pre ') && !t.includes('Dec ') && t.includes('Cache ')
      }, 10000)
      const afterHideDecode = perfEl().textContent.trim()
      await click('Cache Hit')
      await wait('all perf metrics hidden', () => !perfEl(), 10000)
      const allHidden = !perfEl()
      await click('Prefill TPS')
      await click('Decode TPS')
      await click('Cache Hit')
      await wait('all perf metrics restored', () => {
        const t = perfEl()?.textContent ?? ''
        return t.includes('Pre 9k t/s') && t.includes('Dec 90.0 t/s') && t.includes('Cache 3k (67%)')
      }, 10000)
      const afterRestoreAll = perfEl().textContent.trim()
      await click('Workspaces')
      await wait('returned to workspaces after settings', () => !!main().querySelector('[data-testid="header-sidecar-toggle"]'), 15000)

      await record('qa_p12_s3_done', {
        ttftText,
        ttftTitle,
        ttftNoBad,
        exactText,
        exactTitle,
        exactNoBad,
        emptyText,
        emptyNoBad,
        errorText,
        errorNoBad,
        statusNarrow900,
        afterHidePrefill,
        afterHideDecode,
        allHidden,
        afterRestoreAll
      })

      // =========================================================================
      // SCENARIO 4: Sidecar :cmd Tab & AI Direct Execution Bridge (Real CLI RPC)
      // =========================================================================
      if (dock()) {
        await click('사이드카 닫기', main)
        await wait('sidecar closed before stage 4', () => !dock(), 10000)
      }
      await invoke('sidecar_cmd_close')
      await record('qa_p12_stage4_ready', { readTid, askTid, editTid, fullTid })

      // 4a. Wait for Python's `ask` reject request -> approval banner appears in :cmd -> click 거절
      const rejectBanner = await wait('ask reject approval banner', () => {
        const sec = cmdPane()?.querySelector('section[aria-label="AI 명령 실행 승인"]')
        return sec && sec.textContent.includes('P12_ASK_REJECTED') ? sec : null
      }, 45000)
      const rejectPreview = rejectBanner.querySelector('pre[aria-label="실행할 명령"]')?.textContent?.trim() ?? ''
      await click('거절', () => rejectBanner)
      await wait('ask reject banner cleared', () => !cmdPane()?.querySelector('section[aria-label="AI 명령 실행 승인"]'), 15000)
      await delay(150)
      const scrollbackAfterReject = atob((await invoke('sidecar_cmd_scrollback')).data || '')
      await record('qa_p12_s4_ask_rejected_ui', {
        rejectPreview,
        ptyContainsRejectedCmd: scrollbackAfterReject.includes('P12_ASK_REJECTED')
      })

      // 4b. Wait for Python's `ask` approve request -> click 실행 승인 -> verify visible output + tab-switch persistence
      const approveBanner = await wait('ask approve approval banner', () => {
        const sec = cmdPane()?.querySelector('section[aria-label="AI 명령 실행 승인"]')
        return sec && sec.textContent.includes('P12_ASK_APPROVED_77') ? sec : null
      }, 45000)
      await click('실행 승인', () => approveBanner)
      await wait('ask approved output visible in xterm', () =>
        (cmdPane()?.querySelector('.xterm-rows')?.textContent ?? '').includes('P12_ASK_APPROVED_77'), 30000)
      const statusBeforeSwitch = await invoke('sidecar_cmd_status')
      await click('Files', dock)
      await wait('cmd unmounted on Files tab', () => !cmdPane(), 10000)
      const statusWhileAway = await invoke('sidecar_cmd_status')
      await click('CMD', dock)
      await wait('cmd remounted with scrollback preserved', () =>
        (cmdPane()?.querySelector('.xterm-rows')?.textContent ?? '').includes('P12_ASK_APPROVED_77'), 20000)
      const statusAfterSwitch = await invoke('sidecar_cmd_status')
      await record('qa_p12_s4_ask_approved_and_persisted', {
        statusBeforeSwitch,
        statusWhileAway,
        statusAfterSwitch
      })

      // 4c. Wait for Python's dangerous `edit` command -> approval banner with 위험 명령 warning -> click 거절
      const dangerBanner = await wait('edit danger approval banner', () => {
        const sec = cmdPane()?.querySelector('section[aria-label="AI 명령 실행 승인"]')
        return sec && sec.textContent.includes('p12-nonexistent-danger') ? sec : null
      }, 45000)
      const dangerWarnings = dangerBanner.querySelector('ul[aria-label="경고"]')?.textContent?.trim() ?? ''
      await click('거절', () => dangerBanner)
      await wait('danger banner cleared', () => !cmdPane()?.querySelector('section[aria-label="AI 명령 실행 승인"]'), 15000)
      await record('qa_p12_s4_edit_danger_rejected_ui', { dangerWarnings })

      // 4d. Wait for Python's safe edit + full + bg-sleep + ready-to-close marker -> verify visible in PTY -> click 세션 닫기
      await wait('ready to close marker in xterm', () =>
        (cmdPane()?.querySelector('.xterm-rows')?.textContent ?? '').includes('P12_READY_TO_CLOSE'), 45000)
      const xtermBeforeClose = cmdPane()?.querySelector('.xterm-rows')?.textContent ?? ''
      const scrollbackBeforeClose = atob((await invoke('sidecar_cmd_scrollback')).data || '')
      const statusBeforeClose = await invoke('sidecar_cmd_status')
      await click('세션 닫기', cmdPane)
      await wait('cmd session closed cleanly', async () => {
        const st = await invoke('sidecar_cmd_status')
        return !st.open && !st.alive
      }, 15000)
      await record('qa_p12_s4_closed_ui', {
        shellPid: statusBeforeClose.pid,
        sawEditOkInScrollback: scrollbackBeforeClose.includes('P12_EDIT_OK'),
        sawExit7InScrollback: scrollbackBeforeClose.includes('P12_EXIT7'),
        sawFullOkInPty: xtermBeforeClose.includes('FULL_OK'),
        sawReadyToCloseInPty: xtermBeforeClose.includes('P12_READY_TO_CLOSE')
      })

      // =========================================================================
      // SCENARIO 5: Main Window & Bot Chat Header Sidecar Toggle Icon Button
      // =========================================================================
      if (dock()) {
        await click('사이드카 닫기', main)
        await wait('sidecar closed before stage 5', () => !dock(), 10000)
      }
      const toggleChecks = []
      const runToggleSweep = async (surfaceName) => {
        for (const width of [900, 1280, 1440]) {
          await requestResize(width, 780)
          const btn = await wait('header sidecar toggle ' + surfaceName, () =>
            main().querySelector('[data-testid="header-sidecar-toggle"]'), 10000)
          const count = main().querySelectorAll('[data-testid="header-sidecar-toggle"]').length
          const closedLabel = btn.getAttribute('aria-label')
          const closedPressed = btn.getAttribute('aria-pressed')
          const closedTitle = btn.getAttribute('title') ?? ''
          const closedSvg = btn.querySelector('svg')?.className?.baseVal ?? ''
          const closedEmojis = (btn.textContent ?? '').match(CHROME_EMOJI_RE) ?? []
          const closedOverflow = measureOverflow(`${surfaceName}_${width}_closed`)

          btn.click()
          await wait('sidecar opened via header toggle', () => !!dock(), 10000)
          await delay(140)
          const openLabel = btn.getAttribute('aria-label')
          const openPressed = btn.getAttribute('aria-pressed')
          const openSvg = btn.querySelector('svg')?.className?.baseVal ?? ''
          const openOverflow = measureOverflow(`${surfaceName}_${width}_open`)

          btn.click()
          await wait('sidecar closed via header toggle', () => !dock(), 10000)
          await delay(120)
          const reopenedClosedPressed = btn.getAttribute('aria-pressed')
          toggleChecks.push({
            surface: surfaceName,
            width,
            count,
            closedLabel,
            closedPressed,
            closedTitle,
            closedSvg,
            closedEmojiCount: closedEmojis.length,
            closedOverflow,
            openLabel,
            openPressed,
            openSvg,
            openOverflow,
            reopenedClosedPressed
          })
        }
      }

      await runToggleSweep('workspace_chat')
      await click('Local Bots')
      await wait('bot header rendered for stage 5', () => !!main().querySelector('[data-testid="header-sidecar-toggle"]'), 15000)
      await runToggleSweep('bot_chat')
      await requestResize(1280, 860)

      await record('qa_p12_done', { toggleChecks })
      return
    }
    if (scene === 28) {
      // scripts/qa-phase11b-e2e.py coordinates Phase 11B live E2E across all 5 axes (mock) & Axis 1 (real provider).
      const record = (event, data) => invoke('log_event', { level: 'info', event, data })
      const detailsSheet = new CSSStyleSheet()
      detailsSheet.replaceSync('details::details-content { transition: none !important } [data-slot="dialog-overlay"][data-state="closed"], [data-slot="dialog-content"][data-state="closed"], [data-slot="popover-content"][data-state="closed"], [data-slot="dropdown-menu-content"][data-state="closed"] { animation: none !important; transition: none !important }')
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, detailsSheet]

      const name = el => (
        el.getAttribute('aria-label') ||
        [...(el.labels ?? [])].map(l => l.querySelector('span')?.textContent?.trim()).find(Boolean) ||
        el.textContent || ''
      ).trim()
      const findEl = (label, within = () => document, prefix = false) =>
        [...within()?.querySelectorAll('button, [role=tab], [role=menuitem], [role=checkbox], textarea, select, input') ?? []]
          .find(el => {
            const n = name(el)
            return (prefix ? n.startsWith(label) : n === label) && !el.disabled
          })
      const get = (label, within = () => document, prefix = false, ms = 20000) =>
        wait(label, () => findEl(label, within, prefix), ms)
      const click = async (label, within, prefix = false) => (await get(label, within, prefix)).click()
      const set = async (label, value, within) => {
        const node = await get(label, within)
        await wait(label + ' offers ' + value, () => node.tagName !== 'SELECT' || [...node.options].some(o => o.value === value))
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value)
        if (node.tagName !== 'SELECT' && typeof node.setSelectionRange === 'function') {
          try { node.setSelectionRange(value.length, value.length) } catch {}
        }
        node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
        return node
      }
      const key = (node, value, extra = {}) =>
        node.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...extra }))
      const main = () => document.querySelector('main[data-workspace-shell-content]') ?? document.querySelector('main') ?? document
      const dock = () => document.querySelector('aside[aria-label="Sidecar"]')
      const browserSection = () => document.querySelector('section[aria-label="Browser"]')
      const playbackBar = () => browserSection()?.querySelector('section[aria-label="액션 재생 상태"]')
      const recordBar = () => browserSection()?.querySelector('section[aria-label="녹화 상태"]')
      const dialog = () => document.querySelector('[role="dialog"]')
      const waitTitle = (expected, ms = 120000) => wait('page title ' + expected, async () => {
        const st = await invoke('browser_status')
        return st.open && st.title === expected && !st.loading ? st : null
      }, ms)
      const ensureToolsVisible = async () => {
        const more = browserSection()?.querySelector('button[aria-label="More browser tools"]')
        if (more && getComputedStyle(more).display !== 'none' && more.getAttribute('aria-expanded') !== 'true') {
          more.click()
          await delay(80)
        }
      }

      await record('qa_p11b_ready', { scene })

      // Stage 1 (Axis 1): Wait for Python to finish Run 1 (autonomous AI recovery) and verify recovery badge in UI.
      await waitTitle('P11B Stage1 Badge', 180000)
      const badgeBtn = await wait('recovery applied badge', () =>
        [...playbackBar()?.querySelectorAll('button') ?? []].find(b => b.textContent.includes('회귀 보강 완료 (v2')), 20000)
      const rollbackBtn = [...playbackBar()?.querySelectorAll('button') ?? []].find(b => b.textContent.trim() === '1클릭 되돌리기')
      await record('qa_p11b_axis1_badge', {
        badgeText: badgeBtn.textContent.trim(),
        hasRollbackBtn: !!rollbackBtn
      })

      // Stage 2 (Axis 2): Verify hard-blocked PendingPatch in Settings -> Browser & Vault disables apply button.
      await waitTitle('P11B Stage2 UI', 120000)
      await click('Settings & Diagnostics')
      await click('Browser & Vault')
      await wait('action list loaded', () => document.body.innerText.includes('브라우저 자동화 (Action List)'), 20000)
      const patchBox = await wait('hard blocked pending patch', () =>
        [...document.querySelectorAll('section[aria-label="보강 제안"]')].find(el => el.textContent.includes('origin_expansion_blocked')), 20000)
      const applyBtn = [...patchBox.querySelectorAll('button')].find(b => b.textContent.trim() === '변경 적용')
      const hardTitle = patchBox.querySelector('strong')?.textContent?.trim() ?? ''
      await click('Workspaces')
      await click('Browser', dock)
      await wait('browser returned after stage 2', () => !!browserSection(), 20000)
      await record('qa_p11b_axis2_ui_done', {
        hardTitle,
        applyDisabled: !!applyBtn?.disabled,
        hasOriginReason: patchBox.textContent.includes('origin_expansion_blocked')
      })

      // Stage 3a (Axis 3): Verify all 4 failed-resume controls, click Retry, then click Skip to complete!
      await waitTitle('P11B Stage3 Fail', 60000)
      const fourButtons = await wait('failed bar with all 4 resume buttons', () => {
        const bar = playbackBar()
        if (!bar || !bar.textContent.includes('실행 실패')) return null
        const labels = ['재시도', 'AI로 여기서부터 이어가기', '이 스텝 건너뛰기', '중단']
        const btns = labels.map(l => [...bar.querySelectorAll('button')].find(b => b.textContent.trim() === l && !b.disabled))
        return btns.every(Boolean) ? { labels, count: btns.length } : null
      }, 20000)
      await click('재시도', playbackBar)
      await wait('still failed after retry', () => {
        const bar = playbackBar()
        return bar && bar.textContent.includes('실행 실패') && [...bar.querySelectorAll('button')].some(b => b.textContent.trim() === '이 스텝 건너뛰기' && !b.disabled)
      }, 20000)
      await click('이 스텝 건너뛰기', playbackBar)
      await wait('completed after skip', () => playbackBar()?.textContent.includes('실행 완료'), 20000)
      await record('qa_p11b_axis3_skip_done', { fourButtons, completedAfterSkip: true })

      // Stage 3b (Axis 3): HTTP 500 failed resumable run -> click Abort -> cancelled & not resumable!
      await waitTitle('P11B Stage3 Abort', 60000)
      await wait('http_error failed bar', () => {
        const bar = playbackBar()
        return bar && bar.textContent.includes('실행 실패') && bar.textContent.includes('http_error')
      }, 20000)
      await click('중단', playbackBar)
      await wait('cancelled after abort', () => playbackBar()?.textContent.includes('실행 중단'), 20000)
      const afterAbort = await invoke('browser_action_status')
      await record('qa_p11b_axis3_abort_done', {
        status: afterAbort.status,
        resumable: afterAbort.resumable
      })

      // Stage 4 (Axis 4): Click Back/Forward/Reload toolbar buttons while recording, then inspect viewport, Undo, Delete, and Korean save!
      await waitTitle('P11B Stage4 Nav', 60000)
      await wait('recording bar active', () => !!recordBar(), 20000)
      await click('Back', browserSection)
      await delay(300)
      await click('Forward', browserSection)
      await delay(300)
      await click('Reload', browserSection)
      await wait('reload settled', async () => {
        const st = await invoke('browser_status')
        return st.open && !st.loading && st.title === 'P11B RecordLab'
      }, 15000)
      await delay(200)
      const beforeRec = await invoke('browser_record_state')
      const vpBadge = recordBar()?.querySelector('[title="녹화 화면 크기"]')?.textContent?.trim() ?? ''
      await click('녹화 스텝 미리보기', recordBar)
      await wait('recorded steps list shown', () => !!recordBar()?.querySelector('ol[aria-label="기록된 스텝 목록"]'), 10000)
      await click('마지막 스텝 되돌리기', recordBar)
      await wait('step count decreased after undo', async () => (await invoke('browser_record_state')).stepCount === beforeRec.stepCount - 1, 10000)
      const afterUndo = await invoke('browser_record_state')
      await click('스텝 2 삭제', recordBar)
      await wait('step count decreased after delete', async () => (await invoke('browser_record_state')).stepCount === afterUndo.stepCount - 1, 10000)
      const afterDelete = await invoke('browser_record_state')

      await click('중지·저장', recordBar)
      await wait('save recording dialog', () => !!dialog(), 10000)
      await set('액션 표시 이름', '네이버 메일 확인', dialog)
      const slugInput = await get('액션 슬러그', dialog)
      const slugBeforeSave = slugInput.value
      await click('저장 및 스킬 등록', dialog)
      await wait('save dialog closed', () => !dialog(), 15000)
      await record('qa_p11b_axis4_saved', {
        vpBadge,
        preSteps: beforeRec.steps,
        stepsBeforeUndo: beforeRec.stepCount,
        stepsAfterUndo: afterUndo.stepCount,
        stepsAfterDelete: afterDelete.stepCount,
        slugBeforeSave
      })

      // Stage 5a (Axis 5): Narrow & normal 0px overflow check + Quick Run dropdown menu (Airspace-safe)
      await waitTitle('P11B Stage5 Narrow', 60000)
      await delay(150)
      const narrowMetrics = {
        windowWidth: window.innerWidth,
        docOverflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
        browserOverflow: browserSection() ? Math.max(0, browserSection().scrollWidth - browserSection().clientWidth) : -1
      }
      await record('qa_p11b_axis5_narrow', narrowMetrics)

      await waitTitle('P11B Stage5 Quick', 60000)
      await delay(150)
      const normalMetrics = {
        windowWidth: window.innerWidth,
        docOverflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
        browserOverflow: browserSection() ? Math.max(0, browserSection().scrollWidth - browserSection().clientWidth) : -1
      }
      await ensureToolsVisible()
      const quickTrigger = await get('저장된 액션 실행', browserSection)
      quickTrigger.focus()
      key(quickTrigger, 'Enter')
      const quickItem = await wait('Quick Demo in menu', () =>
        [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent.includes('Quick Demo')), 15000)
      await delay(250)
      quickItem.click()
      await wait('Quick Demo completed', () => playbackBar()?.textContent.includes('실행 완료') && playbackBar()?.textContent.includes('p11b-quick-demo'), 20000)
      await record('qa_p11b_axis5_quick_done', { normalMetrics, quickCompleted: true })

      // Stage 5b (Axis 5): Chat @브라우저스킬 Takeover pause -> manual resume -> delivered ONCE to Chat, XSS-escaped!
      await waitTitle('P11B Stage5 Chat', 60000)
      const box = await set('Message', 'Run takeover @p11b-chat-take', main)
      await wait('chat takeover skill option', () => {
        const opt = document.querySelector('[aria-label="Skill list"] [role=option]')
        return opt && opt.textContent.includes('Chat Takeover')
      }, 15000)
      key(box, 'Enter')
      await wait('chat takeover skill chip', () => main().querySelector('[aria-label="Picked skills"]')?.textContent.includes('Chat Takeover'), 10000)
      await click('Send', main)
      await wait('takeover banner shown in browser', () =>
        playbackBar()?.textContent.includes('수동 개입 필요') && !!playbackBar()?.querySelector('button[aria-label="액션 재개"]'), 30000)
      await record('qa_p11b_axis5_takeover_paused', { paused: true })

      // Wait for Python to simulate manual takeover login -> /after-takeover-chat -> click Resume in UI!
      await waitTitle('P11B AfterChatTakeover', 30000)
      await click('액션 재개', playbackBar)
      const card = await wait('action result card delivered to chat', () => {
        const cards = [...main().querySelectorAll('aside[aria-label^="브라우저 액션 결과"]')]
        return cards.find(c => c.textContent.includes('CHAT_DELIVERED_<b>XSS_SAFE</b>'))
      }, 30000)
      await delay(300)
      const allCards = [...main().querySelectorAll('aside[aria-label^="브라우저 액션 결과"]')]
      await record('qa_p11b_axis5_chat_done', {
        cardCount: allCards.length,
        hasDeliveredText: card.textContent.includes('CHAT_DELIVERED_<b>XSS_SAFE</b>'),
        injectedBoldNodes: card.querySelectorAll('b').length,
        hasUntrustedNotice: card.textContent.includes('신뢰할 수 없는 외부 콘텐츠로 다루세요')
      })
      return
    }
    if (scene === 27) {
      // scripts/qa-phase11a-e2e.py coordinates Phase 11A live E2E across Sessions 1 & 2 (App Restart).
      const record = (event, data) => invoke('log_event', { level: 'info', event, data })
      const detailsSheet = new CSSStyleSheet()
      detailsSheet.replaceSync('details::details-content { transition: none !important } [data-slot="dialog-overlay"][data-state="closed"], [data-slot="dialog-content"][data-state="closed"], [data-slot="popover-content"][data-state="closed"] { animation: none !important; transition: none !important }')
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, detailsSheet]

      const name = el => (
        el.getAttribute('aria-label') ||
        [...(el.labels ?? [])].map(l => l.querySelector('span')?.textContent?.trim()).find(Boolean) ||
        el.textContent || ''
      ).trim()
      const findEl = (label, within = () => document, prefix = false) =>
        [...within()?.querySelectorAll('button, [role=tab], [role=checkbox], textarea, select, input') ?? []]
          .find(el => {
            const n = name(el)
            return (prefix ? n.startsWith(label) : n === label) && !el.disabled
          })
      const get = (label, within = () => document, prefix = false, ms = 15000) =>
        wait(label, () => findEl(label, within, prefix), ms)
      const click = async (label, within, prefix = false) => (await get(label, within, prefix)).click()
      const set = async (label, value, within) => {
        const node = await get(label, within)
        await wait(label + ' offers ' + value, () => node.tagName !== 'SELECT' || [...node.options].some(o => o.value === value))
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value)
        if (node.tagName !== 'SELECT' && typeof node.setSelectionRange === 'function') {
          try { node.setSelectionRange(value.length, value.length) } catch {}
        }
        node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
        return node
      }
      const browserSection = () => document.querySelector('section[aria-label="Browser"]')
      const dock = () => document.querySelector('aside[aria-label="Sidecar"]')
      const alertDialog = () => document.querySelector('[role="alertdialog"]')
      const waitTitle = (expected, ms = 60000) => wait('page title ' + expected, async () => {
        const st = await invoke('browser_status')
        return st.open && st.title === expected && !st.loading ? st : null
      }, ms)
      const rectOf = el => {
        if (!el) return null
        const { x, y, width, height, top, left, right, bottom } = el.getBoundingClientRect()
        return { x, y, width, height, top, left, right, bottom }
      }
      const ensureToolsVisible = async () => {
        const more = browserSection()?.querySelector('button[aria-label="More browser tools"]')
        if (more && getComputedStyle(more).display !== 'none' && more.getAttribute('aria-expanded') !== 'true') {
          more.click()
          await delay(80)
        }
      }

      // Detect Session 2 (App Restart): last_url already points to /persist from Session 1.
      const initialPrefs = await invoke('browser_preferences')
      if (initialPrefs?.last_url && initialPrefs.last_url.endsWith('/persist')) {
        const restored = await wait('restored /persist on restart', async () => {
          const st = await invoke('browser_status')
          return st.open && st.url.endsWith('/persist') && st.title === 'P11A Persist' && !st.loading ? st : null
        }, 30000)
        await record('qa_p11a_restart_restored', { url: restored.url, title: restored.title, lastUrl: restored.lastUrl })

        // Wait for Python to verify persistent cookies + localStorage + replay auth cookie, then navigate to /persist?stage=reveal
        await wait('reveal test signal', async () => {
          const st = await invoke('browser_status')
          return st.title === 'P11A RevealReady'
        }, 45000)

        // Switch to Files tab -> browser hides; Python will call `browser open /revealed` -> must switch back to :browser!
        await click('Files', dock)
        await wait('on files tab', () => !browserSection())
        await record('qa_p11a_on_files_for_open', { tab: ':files' })
        await wait('browser revealed by CLI open', async () =>
          !!browserSection() && (await invoke('browser_status')).title === 'P11A Revealed', 30000)

        // Switch to Files tab again; Python will call `browser run p11a-auth-check` -> must switch back to :browser!
        await click('Files', dock)
        await wait('on files tab 2', () => !browserSection())
        await record('qa_p11a_on_files_for_run', { tab: ':files' })
        await wait('browser revealed by CLI run', () => !!browserSection(), 30000)
        await record('qa_p11a_session2_complete', { revealedByOpen: true, revealedByRun: true })
        return
      }

      // --- Session 1 ---
      const echoAgentId = await invoke('custom_agent_add', { name: 'P11A Echo', command: '/bin/cat', args: [] })
      await record('qa_p11a_ready', { scene, echoAgentId })

      // Stage 1 (Axis 1): Wait until Python opens /axis1, types draft, scrolls, starts recording, and marks title Ready.
      await waitTitle('P11A Axis1 Ready')
      await wait('browser mounted', () => !!browserSection())

      // 1a. Verify >560px browser dock resize (distinct from 560px cap on other tabs).
      const dockHandle = await wait('browser dock resize handle', () =>
        dock()?.querySelector('[role="separator"][aria-label="Resize sidecar"]'))
      const initialDockWidth = rectOf(dock()).width
      for (let i = 0; i < 8; i++) {
        dockHandle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
        await delay(40)
      }
      const grownDockWidth = await wait('dock > 680px', () => {
        const w = rectOf(dock()).width
        return w > 680 ? w : null
      })

      // 1b. Maximize via button -> verify full window width, 0px horizontal scroll, macOS traffic-light clearance.
      await click('Maximize or restore browser', browserSection, true)
      await wait('maximized layout', () => {
        const mainEl = document.querySelector('main[data-workspace-shell-content]')
        const vp = browserSection()?.querySelector('[aria-label="Browser viewport"]')
        // All but the column of the built-in panels.
        const rail = dock().querySelector('[role="tablist"][aria-orientation="vertical"]')
        return mainEl?.hidden && vp && vp.getBoundingClientRect().width >= window.innerWidth - rail.getBoundingClientRect().width - 4
      })
      await delay(150)
      const maxMetrics = {
        windowWidth: window.innerWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        browserScrollWidth: browserSection().scrollWidth,
        browserClientWidth: browserSection().clientWidth,
        viewport: rectOf(browserSection().querySelector('[aria-label="Browser viewport"]')),
        trafficPad: rectOf(dock().querySelector('.titlebar-traffic-light-pad')),
        firstTab: rectOf(dock().querySelector('[role="tablist"][aria-orientation="vertical"] button')),
        toolbar: rectOf(browserSection().querySelector('[role="toolbar"][aria-label="Browser controls"]')),
        sidebarHidden: !!document.querySelector('.app-shell-frame > div')?.hidden,
        mainHidden: !!document.querySelector('main[data-workspace-shell-content]')?.hidden
      }

      // 1c. Restore via Cmd+Shift+M shortcut, then verify layout restored.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', code: 'KeyM', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }))
      await wait('restored layout', () => {
        const mainEl = document.querySelector('main[data-workspace-shell-content]')
        return mainEl && !mainEl.hidden
      })
      await delay(150)
      const restoredDockWidth = rectOf(dock()).width
      await record('qa_p11a_axis1_done', { initialDockWidth, grownDockWidth, restoredDockWidth, maxMetrics })

      // Stage 2 (Axis 2): Tab switch + Settings/Bots switch + Close confirm cancel -> verify 0 destruction!
      await waitTitle('P11A Axis2 Switch')
      await click('Files', dock)
      await wait('files tab shown', () => !browserSection())
      const filesHandleMax = dock()?.querySelector('[role="separator"][aria-label="Resize sidecar"]')?.getAttribute('aria-valuemax')
      const hiddenStatus = await wait('browser hidden not closed', async () => {
        const st = await invoke('browser_status')
        return st.open && st.visible === false ? st : null
      })

      // Navigate to Settings -> Local Bots -> Workspaces -> Browser
      await click('Settings & Diagnostics')
      await wait('settings mounted', () => !!document.querySelector('aside[aria-label="Settings & Diagnostics"]'))
      await click('Local Bots')
      await wait('bots mounted', () => !!document.querySelector('aside[aria-label="Local Bots"]'))
      await click('Workspaces')
      await wait('workspaces mounted', () => !!document.querySelector('main[data-workspace-shell-content]'))
      await click('Browser', dock)
      await wait('browser returned', () => !!browserSection())
      await delay(150)

      // Attempt explicit Close while recording is active -> Airspace-safe confirmation warning -> Cancel keeps recording alive!
      await click('Close browser', browserSection)
      const confirmTitle = await wait('close confirm dialog', () => alertDialog()?.textContent)
      await delay(100)
      await click('계속 사용', alertDialog)
      await wait('close confirm dismissed', () => !alertDialog())
      const afterCancel = await invoke('browser_status')
      await record('qa_p11a_axis2_hide_done', {
        filesHandleMax,
        hiddenOpen: hiddenStatus.open,
        hiddenVisible: hiddenStatus.visible,
        confirmTitle: confirmTitle.slice(0, 120),
        afterCancelOpen: afterCancel.open,
        afterCancelRecording: afterCancel.activeRecording
      })

      // Stage 2b: Explicit close (confirm) -> reopen restores last_url (not about:blank)
      await waitTitle('P11A Axis2 Close')
      await click('Close browser', browserSection)
      await wait('close confirm 2', () => alertDialog())
      await click('중단하고 닫기', alertDialog)
      await wait('browser closed after confirm', async () => !(await invoke('browser_status')).open)
      // Re-open Browser tab (calls browser.open() with NO URL!)
      await click('Toggle sidecar', () => document, true)
      await wait('sidecar reopened', () => !!dock())
      await click('Browser', dock)
      const reopened = await wait('reopened last_url', async () => {
        const st = await invoke('browser_status')
        return st.open && st.url.endsWith('/axis1') && st.title === 'P11A Axis1' && !st.loading ? st : null
      }, 20000)
      await record('qa_p11a_axis2_reopen_done', { url: reopened.url, title: reopened.title, lastUrl: reopened.lastUrl })

      // Stage 3 (Axis 3): Scheme normalization, dangerous scheme block, Find, Zoom, Stop, Load Error, Dialogs, Downloads
      await waitTitle('P11A Axis3 Ready')
      const origin = new URL((await invoke('browser_status')).url).origin
      const hostPort = origin.replace(/^http:\/\//, '')

      // 3a. Scheme-less loopback address normalization via address bar
      const addrInput = await set('Browser address', hostPort + '/axis1?norm=1', browserSection)
      addrInput.closest('form').requestSubmit()
      await wait('normalized navigation', async () => {
        const st = await invoke('browser_status')
        return st.url === origin + '/axis1?norm=1' && !st.loading
      })

      // 3b. Dangerous schemes rejected with explicit notice
      const blockedSchemes = []
      for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi', 'tauri://localhost', 'ipc://localhost']) {
        const f = await set('Browser address', bad, browserSection)
        f.closest('form').requestSubmit()
        const alertText = await wait('blocked notice for ' + bad, () =>
          [...browserSection().querySelectorAll('[role="alert"]')].map(n => n.textContent).find(t => t && t.trim().length > 0))
        blockedSchemes.push({ bad, alertText: alertText.slice(0, 80) })
        const closeBtn = browserSection().querySelector('button[aria-label="오류 안내 닫기"], button[aria-label="차단 안내 닫기"]')
        if (closeBtn) closeBtn.click()
        await delay(50)
      }

      // 3c. In-page Find via button / keyboard + Next/Prev + Esc + 0 conflict with Chat FindBar
      await ensureToolsVisible()
      await click('Find in page', browserSection, true)
      await set('페이지에서 찾기', 'OrcaFindToken', browserSection)
      const find1 = await wait('find 1/3', () => {
        const st = browserSection()?.querySelector('[aria-label="찾은 결과"]')?.textContent?.trim()
        return st === '1 / 3' ? st : null
      })
      await click('다음 찾기 결과', browserSection)
      const find2 = await wait('find 2/3', () => {
        const st = browserSection()?.querySelector('[aria-label="찾은 결과"]')?.textContent?.trim()
        return st === '2 / 3' ? st : null
      })
      await click('다음 찾기 결과', browserSection)
      const find3 = await wait('find 3/3', () => {
        const st = browserSection()?.querySelector('[aria-label="찾은 결과"]')?.textContent?.trim()
        return st === '3 / 3' ? st : null
      })
      await click('이전 찾기 결과', browserSection)
      const findPrev = await wait('find prev 2/3', () => {
        const st = browserSection()?.querySelector('[aria-label="찾은 결과"]')?.textContent?.trim()
        return st === '2 / 3' ? st : null
      })
      const chatFindConflict = !!document.querySelector('main [role="search"]')
      const findInput = browserSection().querySelector('input[aria-label="페이지에서 찾기"]')
      findInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      await wait('find bar closed', () => !browserSection()?.querySelector('[role="search"][aria-label="페이지 내 찾기"]'))

      await record('qa_p11a_axis3_ui_part1', {
        normalizedUrl: (await invoke('browser_status')).url,
        blockedCount: blockedSchemes.length,
        find: { find1, find2, find3, findPrev, chatFindConflict }
      })

      // 3d. Wait for Python to drive native zoom/magnify + target="_blank" + slow/stop + connection-refused!
      await wait('stop loading active on /slow', async () => {
        const st = await invoke('browser_status')
        return st.loading && st.url.endsWith('/slow') && !!browserSection()?.querySelector('button[aria-label="Stop loading"]')
      }, 45000)
      const stopStart = Date.now()
      await click('Stop loading', browserSection)
      await wait('spinner cleared after stop', async () => !(await invoke('browser_status')).loading, 5000)
      const stopElapsedMs = Date.now() - stopStart
      await record('qa_p11a_axis3_stopped', { stopElapsedMs })

      // 3e. Load failure UI on connection refused
      const loadErrText = await wait('load error overlay', () => {
        const box = [...browserSection()?.querySelectorAll('[role="alert"]') ?? []]
          .find(el => el.textContent.includes('페이지를 열지 못했습니다'))
        const retry = box && [...box.querySelectorAll('button')].find(b => b.textContent.trim() === '다시 시도')
        return box && retry ? box.textContent.trim().slice(0, 140) : null
      }, 30000)
      const loadErrStatus = await invoke('browser_status')
      await record('qa_p11a_axis3_load_error', {
        loadErrText,
        loading: loadErrStatus.loading,
        hasLoadError: !!loadErrStatus.loadError
      })

      // 3f. Dialogs & Confirmed Downloads on /dialogs
      await waitTitle('P11A Dialogs')
      // Alert
      await wait('alert dialog', () => alertDialog()?.textContent.includes('P11A Alert Msg'), 30000)
      await click('확인', alertDialog)
      await wait('alert dialog closed', () => !alertDialog())
      // Confirm (accept)
      await wait('confirm dialog', () => alertDialog()?.textContent.includes('P11A Confirm Msg'), 30000)
      await click('확인', alertDialog)
      await wait('confirm dialog closed', () => !alertDialog())
      // Safe download confirmation
      await wait('download dialog', () => alertDialog()?.textContent.includes('sample-report.txt'), 30000)
      await click('저장', alertDialog)
      await wait('download dialog closed', () => !alertDialog())
      const dlCompletedText = await wait('download completed notice', () =>
        [...browserSection()?.querySelectorAll('[role="status"], [role="alert"]') ?? []]
          .map(el => el.textContent)
          .find(t => t && t.includes('sample-report.txt') && t.includes('저장됨')), 20000)
      await record('qa_p11a_axis3_dialogs_dl_done', { dlCompletedText: dlCompletedText.slice(0, 140) })

      // Stage 4 (Axis 4): Takeover UI Resume button click (omits skip -> skips completed login step!)
      await wait('takeover resume button', () => browserSection()?.querySelector('button[aria-label="액션 재개"]'), 45000)
      // Wait for Python to finish simulated manual login (/axis4-after-takeover)
      await waitTitle('P11A AfterTakeover')
      await click('액션 재개', browserSection)
      await record('qa_p11a_axis4_resumed_clicked', { clicked: true })

      // Stage 5 (Axis 5): Page Chat default-ON, persistent across consecutive sends, summary badge, empty canvas warning
      await waitTitle('P11A PageChat Ready')
      // Selection is already active; turn picker ON so Python can click #pin-target to create an unsaved activePin!
      await ensureToolsVisible()
      await click('Pick element', browserSection)
      await record('qa_p11a_axis5_picker_on', { ready: true })
      await wait('active pin draft shown', () => browserSection()?.querySelector('textarea[aria-label="Comment"]'), 20000)

      // Open Page chat
      await click('Page chat', browserSection)
      const pageChat = () => browserSection()?.querySelector('section[aria-label="Page chat"]')
      await wait('page chat open', () => !!pageChat())
      await wait('echo agent listed', () => {
        const sel = pageChat()?.querySelector('select[aria-label="Page agent"]')
        return sel && [...sel.options].some(o => o.value === 'cli:' + echoAgentId)
      })
      await set('Page agent', 'cli:' + echoAgentId, pageChat)

      // Default ON check
      const includeBox = () => pageChat()?.querySelector('[role="checkbox"][aria-label="Include page context"]')
      const defaultOn = includeBox()?.getAttribute('aria-checked') === 'true'

      // Focus Question to refresh summary with selection + active pin
      const qField = await get('Question', pageChat)
      qField.focus()
      const summaryText = await wait('pre-send summary with selection & active pin', () => {
        const box = pageChat()?.querySelector('[aria-label="첨부될 페이지"]')
        return box && box.textContent.includes('P11A PageChat') && box.textContent.includes('선택 텍스트') && box.textContent.includes('활성 핀')
          ? box.textContent.trim()
          : null
      }, 15000)

      // Send Message 1 -> wait for echo reply -> assert Include page context STAYS ON!
      await set('Question', 'P11A_MSG_1', pageChat)
      await click('Send question', pageChat)
      await wait('msg 1 assistant reply', () => {
        const replies = [...pageChat()?.querySelectorAll('article[data-role="assistant"]') ?? []]
        return replies.length >= 1 && replies[0].textContent.includes('P11A_MSG_1')
      }, 20000)
      const afterMsg1On = includeBox()?.getAttribute('aria-checked') === 'true'

      // Send Message 2 -> wait for echo reply -> assert Include page context STAYS ON!
      await set('Question', 'P11A_MSG_2', pageChat)
      await click('Send question', pageChat)
      await wait('msg 2 assistant reply', () => {
        const replies = [...pageChat()?.querySelectorAll('article[data-role="assistant"]') ?? []]
        return replies.length >= 2 && replies[1].textContent.includes('P11A_MSG_2')
      }, 20000)
      const afterMsg2On = includeBox()?.getAttribute('aria-checked') === 'true'
      await record('qa_p11a_axis5_sent', { defaultOn, afterMsg1On, afterMsg2On, summaryText, echoAgentId })

      // Navigate to empty canvas page (Python navigates) -> assert empty-context warning!
      await waitTitle('P11A CanvasEmpty')
      const emptyWarning = await wait('empty body warning', () => {
        const box = pageChat()?.querySelector('[aria-label="첨부될 페이지"]')
        return box && box.textContent.includes('페이지 본문이 비어 있습니다') ? box.textContent.trim() : null
      }, 15000)
      await record('qa_p11a_axis5_empty_done', { emptyWarning })

      // Wait until Python navigates to /persist before exiting Session 1 cleanly
      await waitTitle('P11A Persist')
      await delay(1200)
      await record('qa_p11a_session1_complete', { ok: true })
      return
    }
    if (scene === 26) {
      // scripts/qa-impeccable-e2e.py coordinates Impeccable v4.13.22 live visual & DOM audit
      // across Light/Dark themes and 900px/1280px/1440px widths for all 4 surface groups.
      const record = (event, data) => invoke('log_event', { level: 'info', event, data })
      const theme = document.documentElement.classList.contains('dark') ? 'dark' : 'light'
      const isMac = navigator.userAgent.includes('Mac')
      const mod = isMac ? { metaKey: true } : { ctrlKey: true }
      const consoleErrors = []
      const origErr = console.error.bind(console)
      console.error = (...args) => {
        consoleErrors.push(args.map(a => String(a)).join(' ').slice(0, 240))
        origErr(...args)
      }
      window.addEventListener('error', (ev) => consoleErrors.push(String(ev.message || ev.error || 'window error').slice(0, 240)))
      window.addEventListener('unhandledrejection', (ev) => consoleErrors.push(String(ev.reason || 'unhandled rejection').slice(0, 240)))

      // Hidden WebKit freezes CSS exit transitions/animations; disable on disclosures and closed overlays so Radix Presence unmounts synchronously.
      const detailsSheet = new CSSStyleSheet()
      detailsSheet.replaceSync('details::details-content { transition: none !important } [data-slot="select-content"][data-state="closed"], [data-slot="popover-content"][data-state="closed"], [data-slot="dropdown-menu-content"][data-state="closed"] { animation: none !important; transition: none !important }')
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, detailsSheet]

      const name = el => (
        el.getAttribute('aria-label') ||
        [...(el.labels ?? [])].map(l => l.querySelector('span')?.textContent?.trim()).find(Boolean) ||
        el.textContent || ''
      ).trim()
      const get = (label, within = () => document) => wait(label, () =>
        [...within()?.querySelectorAll('button, [role=tab], textarea, select, input, [role=combobox]') ?? []]
          .find(el => name(el) === label && !el.disabled))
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
      const key = (node, value, extra = {}) =>
        node.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...extra }))
      const pickSelect = async (label, optionPrefix, within = () => document) => {
        const trigger = await wait('select ' + label, () => {
          const el = within()?.querySelector('[role="combobox"][aria-label="' + label + '"]')
          return el && !el.disabled ? el : null
        })
        trigger.focus()
        key(trigger, 'Enter')
        const opt = await wait('option ' + optionPrefix, () =>
          [...document.querySelectorAll('[role="listbox"]:not([data-state="closed"]) [role="option"]')]
            .find(el => el.textContent.trim().startsWith(optionPrefix))
        )
        opt.focus()
        key(opt, 'Enter')
        await wait('select closed ' + label + ' -> ' + optionPrefix, () => {
          for (const anim of document.getAnimations()) {
            if (Number.isFinite(anim.effect?.getComputedTiming().endTime)) anim.finish()
          }
          const cur = within()?.querySelector('[role="combobox"][aria-label="' + label + '"]')
          return !document.querySelector('[role="listbox"]') && !document.querySelector('[data-slot="select-content"]') && cur?.textContent.includes(optionPrefix)
        })
      }

      const main = () => document.querySelector('main[data-workspace-shell-content]') ?? document.querySelector('main') ?? document
      const dock = () => document.querySelector('aside[aria-label="Sidecar"]')
      const side = () => document.querySelector('section[aria-label="사이드 챗"]')
      const nav = () => document.querySelector('section[aria-label="대화 네비게이터"]')
      const logBox = () => document.querySelector('[role="log"][aria-label="Conversation"]')

      // --- Exact CSS Color 4 -> RGBA parser (rgb/rgba/color(srgb)/oklab/canvas fallback) ---
      const colorCanvas = document.createElement('canvas')
      colorCanvas.width = 1
      colorCanvas.height = 1
      const colorCtx = colorCanvas.getContext('2d', { willReadFrequently: true })
      const parseColor = (raw) => {
        if (!raw || raw === 'transparent') return [0, 0, 0, 0]
        let m = /^rgba?\(\s*([0-9.]+)[,\s]+([0-9.]+)[,\s]+([0-9.]+)(?:[\s,/]+([0-9.]+%?))?\s*\)$/i.exec(raw)
        if (m) {
          let a = 1
          if (m[4] !== undefined) a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4])
          return [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]), Math.max(0, Math.min(1, a))]
        }
        m = /^color\(\s*srgb\s+([0-9.eE+-]+)\s+([0-9.eE+-]+)\s+([0-9.eE+-]+)(?:\s*\/\s*([0-9.]+%?))?\s*\)$/i.exec(raw)
        if (m) {
          let a = 1
          if (m[4] !== undefined) a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4])
          return [
            Math.max(0, Math.min(255, parseFloat(m[1]) * 255)),
            Math.max(0, Math.min(255, parseFloat(m[2]) * 255)),
            Math.max(0, Math.min(255, parseFloat(m[3]) * 255)),
            Math.max(0, Math.min(1, a))
          ]
        }
        if (colorCtx) {
          colorCtx.clearRect(0, 0, 1, 1)
          colorCtx.fillStyle = 'rgba(0,0,0,0)'
          colorCtx.fillStyle = raw
          colorCtx.fillRect(0, 0, 1, 1)
          const d = colorCtx.getImageData(0, 0, 1, 1).data
          return [d[0], d[1], d[2], d[3] / 255]
        }
        return [0, 0, 0, 0]
      }
      const blendOver = (fg, bg) => {
        const a = fg[3]
        if (a >= 0.999) return [fg[0], fg[1], fg[2], 1]
        if (a <= 0.001) return bg
        return [
          fg[0] * a + bg[0] * (1 - a),
          fg[1] * a + bg[1] * (1 - a),
          fg[2] * a + bg[2] * (1 - a),
          1
        ]
      }
      const relLum = ([r, g, b]) => {
        const ch = (v) => {
          const n = v / 255
          return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b)
      }
      const contrastRatio = (fg, bg) => {
        let l1 = relLum(fg)
        let l2 = relLum(bg)
        if (l1 < l2) [l1, l2] = [l2, l1]
        return (l1 + 0.05) / (l2 + 0.05)
      }
      const shortSelector = (el) => {
        const tag = el.tagName.toLowerCase()
        const aria = el.getAttribute('aria-label')
        if (aria) return tag + '[aria-label="' + aria.slice(0, 32) + '"]'
        const slot = el.getAttribute('data-slot')
        if (slot) return tag + '[data-slot="' + slot + '"]'
        const role = el.getAttribute('role')
        if (role) return tag + '[role="' + role + '"]'
        return tag
      }
      const effectiveBg = (el) => {
        const rootBase = theme === 'dark' ? [10, 10, 10, 1] : [255, 255, 255, 1]
        const stack = []
        let cur = el
        while (cur && cur.nodeType === 1) {
          const cs = getComputedStyle(cur)
          const bg = parseColor(cs.backgroundColor)
          const op = parseFloat(cs.opacity || '1')
          if (bg[3] > 0.001) stack.push([bg[0], bg[1], bg[2], bg[3] * op])
          cur = cur.parentElement
        }
        let acc = rootBase
        for (let i = stack.length - 1; i >= 0; i--) acc = blendOver(stack[i], acc)
        return acc
      }
      const isVisibleEl = (el) => {
        if (!el || !el.isConnected) return false
        const rect = el.getBoundingClientRect()
        if (rect.width < 1 || rect.height < 1) return false
        if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= window.innerWidth || rect.top >= window.innerHeight) return false
        let cur = el
        while (cur && cur.nodeType === 1) {
          const cs = getComputedStyle(cur)
          if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') < 0.05) return false
          cur = cur.parentElement
        }
        return true
      }

      const CHROME_EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}✓✔✗✘✕✖★☆●○◆◇▲△▼▽]/gu

      const auditDOM = (shotName) => {
        const rootEl = document.documentElement
        const mainEl = document.querySelector('main[data-workspace-shell-content]') ?? document.querySelector('main')
        const dockEl = dock()
        const primaryEl = logBox() ?? mainEl
        const sidebarEl = document.querySelector('.app-shell-frame > div')
        const headerEl = mainEl?.querySelector('[data-tauri-drag-region]')
        const headerRect = headerEl?.getBoundingClientRect() ?? null
        const mainRect = mainEl?.getBoundingClientRect() ?? null
        const dockRect = dockEl?.getBoundingClientRect() ?? null
        const sidebarRect = sidebarEl?.getBoundingClientRect() ?? null

        // 1. Overflow & layout geometry
        const overflow = {
          root: Math.max(0, rootEl.scrollWidth - rootEl.clientWidth),
          main: mainEl ? Math.max(0, mainEl.scrollWidth - mainEl.clientWidth) : 0,
          primary: primaryEl ? Math.max(0, primaryEl.scrollWidth - primaryEl.clientWidth) : 0,
          dock: dockEl ? Math.max(0, dockEl.scrollWidth - dockEl.clientWidth) : 0,
          dockOverflowXStyle: dockEl ? getComputedStyle(dockEl).overflowX : null
        }
        const headerClipped = headerEl && mainRect ? [...headerEl.querySelectorAll('button, [role=tab], [role=combobox]')].filter(el => {
          if (!isVisibleEl(el)) return false
          const r = el.getBoundingClientRect()
          return r.right > mainRect.right + 1 || r.left < mainRect.left - 1
        }).length : 0

        // 2. Live WCAG contrast across visible text & empty placeholders
        let contrastChecked = 0
        let minRatio = 99
        const contrastFailures = []
        const seenContrast = new Set()
        const allEls = document.querySelectorAll('*')
        for (const el of allEls) {
          const tag = el.tagName
          if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'SVG' || tag === 'PATH' || tag === 'OPTION' || tag === 'OPTGROUP' || tag === 'NOSCRIPT') continue
          if (el.closest('svg') || el.closest('[aria-hidden="true"]') || el.closest('[data-state="closed"]')) continue
          if (el.disabled || el.getAttribute('aria-disabled') === 'true' || el.closest(':disabled, [aria-disabled="true"]')) continue
          if (!isVisibleEl(el)) continue
          const cs = getComputedStyle(el)
          const bg = effectiveBg(el)
          // Check empty input/textarea placeholders
          if ((tag === 'INPUT' || tag === 'TEXTAREA') && !el.value && el.placeholder) {
            const phColor = parseColor(getComputedStyle(el, '::placeholder').color)
            if (phColor[3] > 0.01) {
              const effFg = blendOver([phColor[0], phColor[1], phColor[2], phColor[3] * parseFloat(cs.opacity || '1')], bg)
              const ratio = contrastRatio(effFg, bg)
              contrastChecked++
              if (ratio < minRatio) minRatio = ratio
              if (ratio < 4.5) {
                const sig = 'ph:' + shortSelector(el) + ':' + el.placeholder.slice(0, 24)
                if (!seenContrast.has(sig)) {
                  seenContrast.add(sig)
                  contrastFailures.push({
                    shot: shotName,
                    selector: shortSelector(el) + '::placeholder',
                    text: el.placeholder.slice(0, 48),
                    fg: effFg.slice(0, 3).map(Math.round),
                    bg: bg.slice(0, 3).map(Math.round),
                    ratio: Math.round(ratio * 100) / 100,
                    threshold: 4.5,
                    isPlaceholder: true
                  })
                }
              }
            }
          }
          // Check direct non-whitespace text nodes
          let directText = ''
          for (const child of el.childNodes) {
            if (child.nodeType === Node.TEXT_NODE && child.textContent.trim()) {
              directText += child.textContent.trim() + ' '
            }
          }
          directText = directText.trim()
          if (!directText) continue
          if (el.classList.contains('sr-only')) continue
          const rawFg = parseColor(cs.color)
          const effFg = blendOver([rawFg[0], rawFg[1], rawFg[2], rawFg[3] * parseFloat(cs.opacity || '1')], bg)
          const ratio = contrastRatio(effFg, bg)
          const fontSize = parseFloat(cs.fontSize || '14')
          const fontWeight = parseInt(cs.fontWeight || '400', 10)
          const isLarge = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700)
          const threshold = isLarge ? 3.0 : 4.5
          contrastChecked++
          if (ratio < minRatio) minRatio = ratio
          if (ratio < threshold) {
            const sig = shortSelector(el) + ':' + directText.slice(0, 24)
            if (!seenContrast.has(sig)) {
              seenContrast.add(sig)
              contrastFailures.push({
                shot: shotName,
                selector: shortSelector(el),
                text: directText.slice(0, 48),
                fg: effFg.slice(0, 3).map(Math.round),
                bg: bg.slice(0, 3).map(Math.round),
                ratio: Math.round(ratio * 100) / 100,
                threshold,
                isPlaceholder: false
              })
            }
          }
        }
        contrastFailures.sort((a, b) => a.ratio - b.ratio)

        // 3. Raw Unicode emoji/pictograph icons in UI chrome (excluding message prose/code/inputs)
        const chromeSelectors = 'button, nav, header, aside, [role="tab"], [role="tablist"], [role="toolbar"], label, h1, h2, h3, h4, [data-slot="badge"], [data-slot="select-trigger"], summary'
        const emojiOffenders = []
        for (const el of document.querySelectorAll(chromeSelectors)) {
          if (!isVisibleEl(el)) continue
          if (el.closest('.markdown-body, [role="log"], pre, code, textarea, input, [data-message-id], [data-side-message-id]')) continue
          let txt = ''
          for (const child of el.childNodes) {
            if (child.nodeType === Node.TEXT_NODE) txt += child.textContent
          }
          const matches = txt.match(CHROME_EMOJI_RE)
          if (matches && matches.length > 0) {
            emojiOffenders.push({
              shot: shotName,
              selector: shortSelector(el),
              text: txt.trim().slice(0, 60),
              glyphs: [...new Set(matches)]
            })
          }
        }

        // 4. Focus-visible ring check (sample visible enabled controls, prioritizing native <select>, buttons, inputs, tabs)
        const focusCandidates = [
          ...document.querySelectorAll('select:not(:disabled)'),
          ...document.querySelectorAll('[role="tab"]:not(:disabled)'),
          ...document.querySelectorAll('button:not(:disabled), [role="combobox"]:not(:disabled), input:not(:disabled):not([type="hidden"])')
        ].filter(el => isVisibleEl(el) && !el.closest('[data-state="closed"]')).slice(0, 14)
        const focusFailures = []
        let focusChecked = 0
        const prevActive = document.activeElement
        // Inspect stylesheets once for global `select:focus-visible` rule
        let hasGlobalSelectFocusRule = false
        for (const sheet of document.styleSheets) {
          try {
            for (const rule of sheet.cssRules || []) {
              const txt = rule.cssText || ''
              if (/select:focus-visible/.test(txt) && /(box-shadow|outline|ring)/.test(txt)) {
                hasGlobalSelectFocusRule = true
              }
            }
          } catch {}
        }
        for (const el of focusCandidates) {
          focusChecked++
          const cls = typeof el.className === 'string' ? el.className : ''
          const beforeBox = getComputedStyle(el).boxShadow
          const beforeOut = getComputedStyle(el).outlineStyle + ':' + getComputedStyle(el).outlineWidth
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
          el.focus({ preventScroll: true })
          const afterCs = getComputedStyle(el)
          const liveCue = afterCs.boxShadow !== beforeBox || (afterCs.outlineStyle !== 'none' && parseFloat(afterCs.outlineWidth) >= 1 && (afterCs.outlineStyle + ':' + afterCs.outlineWidth) !== beforeOut)
          const classRing = /\bfocus-visible:(?:ring|outline-)/.test(cls) || /\bfocus-within:(?:border-ring|ring)/.test(el.parentElement?.className || '')
          const hasFocusCue = el.tagName === 'SELECT'
            ? (liveCue || classRing || hasGlobalSelectFocusRule)
            : (liveCue || classRing)
          if (!hasFocusCue) {
            focusFailures.push({
              shot: shotName,
              tag: el.tagName.toLowerCase(),
              selector: shortSelector(el),
              reason: 'missing focus-visible ring/outline'
            })
          }
          el.blur()
        }
        if (prevActive instanceof HTMLElement && prevActive.isConnected) {
          prevActive.focus({ preventScroll: true })
        }

        // 5. tabular-nums check on visible numeric counters, zoom, times, usage, status bar
        const tabularTargets = document.querySelectorAll(
          'button[aria-label="Reset zoom"], [role="status"], time, footer[aria-label="Status bar"] span, table tbody td, [data-slot="badge"]'
        )
        let tabularChecked = 0
        const tabularMissing = []
        for (const el of tabularTargets) {
          if (!isVisibleEl(el) || el.closest('.markdown-body')) continue
          const txt = (el.textContent || '').trim()
          if (!/\d/.test(txt) || txt.length > 64) continue
          // Skip non-numeric status prose like "Step" descriptions or long sentences
          if (el.getAttribute('role') === 'status' && el.children.length > 1) continue
          tabularChecked++
          const fvn = getComputedStyle(el).fontVariantNumeric || ''
          if (!fvn.includes('tabular-nums')) {
            tabularMissing.push({
              shot: shotName,
              selector: shortSelector(el),
              text: txt.slice(0, 48),
              fontVariantNumeric: fvn
            })
          }
        }

        // 6. Airspace non-overlap check when :browser is open
        let airspace = null
        const browserSection = document.querySelector('section[aria-label="Browser"]')
        if (browserSection && isVisibleEl(browserSection)) {
          const vp = browserSection.querySelector('[aria-label="Browser viewport"]')
          const vpRect = vp?.getBoundingClientRect() ?? null
          const railHeader = browserSection.querySelector('[aria-label="Beside the page"]')
          const railBox = railHeader?.parentElement?.getBoundingClientRect() ?? null
          let overlapCount = 0
          if (!vpRect || vpRect.width < 1 || vpRect.height < 1) {
            overlapCount++
          } else {
            if (railBox && railBox.width > 0 && vpRect.right > railBox.left + 1) overlapCount++
            const topToolbar = browserSection.firstElementChild?.getBoundingClientRect()
            if (topToolbar && topToolbar.bottom > vpRect.top + 1) overlapCount++
            for (const ov of document.querySelectorAll('[data-slot="dialog-content"], [data-slot="popover-content"], [role="listbox"]:not([data-state="closed"])')) {
              if (!isVisibleEl(ov)) continue
              const or = ov.getBoundingClientRect()
              const intersects = !(or.right <= vpRect.left + 1 || or.left >= vpRect.right - 1 || or.bottom <= vpRect.top + 1 || or.top >= vpRect.bottom - 1)
              if (intersects) overlapCount++
            }
          }
          airspace = {
            overlapCount,
            viewportRect: vpRect ? { x: Math.round(vpRect.x), y: Math.round(vpRect.y), width: Math.round(vpRect.width), height: Math.round(vpRect.height) } : null,
            railRect: railBox ? { x: Math.round(railBox.x), y: Math.round(railBox.y), width: Math.round(railBox.width), height: Math.round(railBox.height) } : null
          }
        }

        // 7. Nested rounded bordered cards inside <main>
        const isCardBox = (el) => {
          if (['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'A', 'CODE', 'PRE', 'DETAILS', 'SUMMARY', 'SPAN', 'LABEL'].includes(el.tagName)) return false
          if (el.getAttribute('data-slot') === 'badge' || el.getAttribute('role') === 'tablist') return false
          const cs = getComputedStyle(el)
          const rad = parseFloat(cs.borderTopLeftRadius || '0')
          const bw = parseFloat(cs.borderTopWidth || '0')
          const rect = el.getBoundingClientRect()
          return rad >= 6 && bw >= 1 && rect.width >= 120 && rect.height >= 48
        }
        let nestedCardsCount = 0
        if (mainEl) {
          const cards = [...mainEl.querySelectorAll('div, section, form, article, ul, li')].filter(el => isVisibleEl(el) && isCardBox(el))
          for (const card of cards) {
            if (cards.some(other => other !== card && other.contains(card))) nestedCardsCount++
          }
        }

        // 8. Vertical non-overlap check: markdown blocks (<pre>, <table>, <blockquote>, .markdown-body) must never overlap sibling <footer> or bleed past .markdown-body
        const verticalOverlaps = []
        for (const article of document.querySelectorAll('article')) {
          if (!isVisibleEl(article)) continue
          const md = article.querySelector('.markdown-body')
          const footer = article.querySelector(':scope > footer')
          if (!md || !isVisibleEl(md)) continue
          const mdRect = md.getBoundingClientRect()
          const footerRect = footer && isVisibleEl(footer) ? footer.getBoundingClientRect() : null
          if (footerRect && mdRect.bottom > footerRect.top + 1) {
            verticalOverlaps.push({
              shot: shotName,
              selector: '.markdown-body -> footer',
              childBottom: Math.round(mdRect.bottom * 10) / 10,
              footerTop: Math.round(footerRect.top * 10) / 10,
              overlapPx: Math.round((mdRect.bottom - footerRect.top) * 10) / 10
            })
          }
          for (const child of new Set(md.querySelectorAll(':scope > *, pre, table, blockquote'))) {
            if (!isVisibleEl(child)) continue
            const cr = child.getBoundingClientRect()
            if (cr.bottom > mdRect.bottom + 1) {
              verticalOverlaps.push({
                shot: shotName,
                selector: shortSelector(child) + ' > .markdown-body',
                childBottom: Math.round(cr.bottom * 10) / 10,
                footerTop: Math.round(mdRect.bottom * 10) / 10,
                overlapPx: Math.round((cr.bottom - mdRect.bottom) * 10) / 10
              })
            }
            if (footerRect && cr.bottom > footerRect.top + 1) {
              verticalOverlaps.push({
                shot: shotName,
                selector: shortSelector(child) + ' -> footer',
                childBottom: Math.round(cr.bottom * 10) / 10,
                footerTop: Math.round(footerRect.top * 10) / 10,
                overlapPx: Math.round((cr.bottom - footerRect.top) * 10) / 10
              })
            }
          }
        }

        return {
          shot: shotName,
          theme,
          viewport: { width: window.innerWidth, height: window.innerHeight },
          layout: {
            sidebarWidth: sidebarRect ? Math.round(sidebarRect.width) : 0,
            mainWidth: mainRect ? Math.round(mainRect.width) : 0,
            dockWidth: dockRect ? Math.round(dockRect.width) : 0,
            headerHeight: headerRect ? Math.round(headerRect.height) : 0,
            headerClipped
          },
          overflow,
          wcagContrast: {
            checked: contrastChecked,
            minRatio: minRatio === 99 ? null : Math.round(minRatio * 100) / 100,
            failuresCount: contrastFailures.length,
            topOffenders: contrastFailures.slice(0, 10)
          },
          rawChromeEmoji: {
            count: emojiOffenders.length,
            offenders: emojiOffenders.slice(0, 10)
          },
          focusRing: {
            checked: focusChecked,
            okCount: focusChecked - focusFailures.length,
            failures: focusFailures.slice(0, 10)
          },
          tabularNums: {
            checked: tabularChecked,
            okCount: tabularChecked - tabularMissing.length,
            missingCount: tabularMissing.length,
            missing: tabularMissing.slice(0, 10)
          },
          airspace,
          nestedCardsCount,
          verticalOverlaps
        }
      }

      const requestResize = async (width, height) => {
        await record('qa_imp_resize_req', { width, height })
        const deadline = Date.now() + 4000
        while (Date.now() < deadline && Math.abs(window.innerWidth - width) > 4) {
          await delay(60)
        }
        await delay(220)
      }

      let shotSeq = 0
      const shotResults = []
      const captureShot = async (shotName, extra = {}) => {
        await delay(200)
        for (let i = 0; i < 2; i++) {
          document.body.getBoundingClientRect()
          for (const anim of document.getAnimations()) {
            if (Number.isFinite(anim.effect?.getComputedTiming().endTime)) anim.finish()
          }
          await delay(40)
        }
        const telemetry = auditDOM(shotName)
        const seq = ++shotSeq
        window.__qaShotDone = 0
        await record('qa_imp_shot_req', { seq, name: shotName, theme, telemetry, ...extra })
        await wait('snapshot ack ' + seq + ' (' + shotName + ')', () => window.__qaShotDone === seq, 25000)
        shotResults.push({ seq, name: shotName, theme, ...extra })
        return telemetry
      }

      await record('qa_imp_ready', { theme })
      await wait('impeccable main chat loaded', () => logBox()?.textContent.includes('IMPECCABLE_MAIN_FINAL'), 30000)

      // Seed browser action & bookmark via real IPC (idempotent across Light & Dark passes)
      const vaultEntries = await invoke('browser_vault_list')
      const fixtureOrigin = vaultEntries?.[0]?.origin || 'https://example.org'
      const existingActions = await invoke('browser_actions_list')
      if (!existingActions.some(a => a.name === 'qa-daily-audit')) {
        await invoke('browser_action_save', {
          input: {
            name: 'qa-daily-audit',
            displayName: '일일 점검 리포트',
            description: '로컬 대시보드에서 핵심 지표와 테이블을 추출합니다.',
            allowedOrigins: [fixtureOrigin],
            mode: 'hybrid',
            agentId: 'claude',
            steps: [
              { kind: 'navigate', url: fixtureOrigin + '/metrics' },
              { kind: 'extract', key: 'summary', anchor: { css: '#metric-summary', testId: 'metric-summary' }, mode: 'single_text' }
            ]
          }
        })
      }
      const existingBookmarks = await invoke('browser_bookmarks_list')
      if (existingBookmarks.length === 0) {
        await invoke('browser_bookmark_save', {
          id: null,
          title: 'Metrics Fixture',
          url: fixtureOrigin + '/metrics',
          folder: 'QA',
          position: 0
        })
      }

      // 1. Chat Main @ 1440px (clean 2-column reading view)
      await requestResize(1440, 880)
      await captureShot('chat-main-1440', { group: 'chat_main' })

      // 2. Chat Main + FindBar + Navigator Dock @ 1280px
      await requestResize(1280, 820)
      if (!nav()) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', code: 'KeyO', shiftKey: true, ...mod, bubbles: true, cancelable: true }))
      }
      await wait('navigator open', () => nav() && nav().querySelectorAll('[data-turn]').length >= 3)
      // The Dark pass runs on the profile of the Light one, where the star is already set: pressing it again would take
      // it away. It is disabled until the saved stars are loaded, so by then aria-pressed tells the truth.
      const star = await wait('turn 1 star loaded', () => nav().querySelector('[aria-label^="질문 1 별표"]:not(:disabled)'))
      if (star.getAttribute('aria-pressed') !== 'true') star.click()
      await wait('turn 1 pinned', () => nav().querySelector('[aria-label="질문 1 별표 해제"][aria-pressed="true"]'))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ...mod, bubbles: true, cancelable: true }))
      const findInput = await wait('find bar open', () => document.querySelector('input[aria-label="대화에서 찾기"]'))
      await set('대화에서 찾기', 'IMPECCABLE_NEEDLE')
      await wait('find bar active mark', () => !!document.querySelector('mark[data-active]'))
      await captureShot('ux-find-navigator-1280', { group: 'conversation_ux' })
      key(findInput, 'Escape')
      await wait('find bar closed', () => !document.querySelector('[data-find-bar]'))

      // 3. Narrow 900px 3-Column Density (Sidebar + Main Chat + Right Side Chat Dock)
      const askMsgBtn = await wait('side chat ask button', () => document.querySelector('[aria-label="사이드 챗으로 물어보기"]'))
      askMsgBtn.click()
      await wait('side chat opened with quote', () => side()?.querySelector('[aria-label="첨부 인용"]'))
      await requestResize(900, 760)
      const narrow900Telemetry = await captureShot('chat-main-900-3col', { group: 'chat_main', narrow3col: true })

      // 4. SideChat Confirm Lock Audit @ 1280px
      await requestResize(1280, 820)
      await pickSelect('사이드 챗 에이전트', 'Gemini', side)
      await pickSelect('Access', 'Ask', side)
      await set('사이드 챗 메시지', 'Confirm lock verification check', side)
      await click('사이드 챗 보내기', side)
      await wait('side chat confirm group', () => side()?.querySelector('[role="group"][aria-label="사이드 챗 승인"]'))
      const checkDisabled = (sel) => {
        const el = side()?.querySelector(sel)
        return !!el && (el.disabled === true || el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('data-disabled'))
      }
      const sidechatConfirmPickers = {
        agentDisabled: checkDisabled('[role="combobox"][aria-label="사이드 챗 에이전트"]'),
        modeDisabled: checkDisabled('[role="combobox"][aria-label="Access"]'),
        modelDisabled: checkDisabled('button[aria-label="Model and effort"]'),
        skillsDisabled: checkDisabled('button[aria-label="Skills"]')
      }
      sidechatConfirmPickers.allLocked = Object.values(sidechatConfirmPickers).every(Boolean)
      await wait('confirm popovers closed', () =>
        !document.querySelector('[data-slot="select-content"], [role="listbox"], [role="dialog"][aria-label="Model and effort"]')
      )
      await captureShot('ux-sidechat-confirm-1280', { group: 'conversation_ux', sidechatConfirmPickers })
      await click('Deny', () => side()?.querySelector('[role="group"][aria-label="사이드 챗 승인"]'))
      await wait('side chat confirm dismissed', () => !side()?.querySelector('[role="group"][aria-label="사이드 챗 승인"]'))
      await pickSelect('Access', 'Read only', side)
      await set('사이드 챗 메시지', '', side)

      // 5. @ Skill Popover @ 1280px
      await set('Message', 'Audit @qa-', main)
      await wait('skill popover open', () => document.querySelector('[aria-label="Skill list"] [role="option"]'))
      await captureShot('ux-skill-popover-1280', { group: 'conversation_ux' })
      key(await get('Message', main), 'Escape')
      await set('Message', '', main)

      // 6. Cross-Chat Search @ 1280px
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', shiftKey: true, ...mod, bubbles: true, cancelable: true }))
      await wait('cross search focused', () => document.activeElement?.getAttribute('aria-label') === '전체 대화에서 찾기')
      await set('전체 대화에서 찾기', 'IMPECCABLE_BOT_TOKEN')
      await wait('cross search hit', () => document.querySelector('[aria-label="전체 대화 검색 결과"] li button'))
      await captureShot('chat-search-1280', { group: 'chat_main' })
      await click('전체 검색 지우기')

      // 7. Sidecar Ask Bar + Context Attachment Chip & Preview @ 1280px
      await click('Diff', dock)
      const ctxChip = await wait('diff context chip', () =>
        [...dock()?.querySelectorAll('button') ?? []].find(el => (el.textContent || '').includes('첨부 컨텍스트: Diff'))
      )
      ctxChip.click()
      await wait('context preview open', () => dock()?.querySelector('[aria-label="첨부 컨텍스트 미리보기"] pre'))
      await captureShot('ux-ask-context-chip-1280', { group: 'conversation_ux' })

      // 8 & 9. Built-in :browser Top Toolbar + Docked Page Chat + Airspace @ 1440px & 900px
      await record('qa_imp_browser_req', {})
      await wait('browser fixture loaded', () =>
        document.querySelector('section[aria-label="Browser"] [title="Impeccable Browser Fixture"]'), 30000
      )
      // Saved as well, so the page is asked only when the stored choice is off.
      if (!(await invoke('browser_preferences')).bookmarks_bar_visible) await click('Bookmarks bar', dock)
      await wait('bookmarks bar shown', () => dock()?.querySelector('[aria-label="Bookmarks"]'))
      if (!dock()?.querySelector('[aria-label="Beside the page"]')) {
        await click('Page chat', dock)
        await wait('beside rail open', () => dock()?.querySelector('[aria-label="Beside the page"]'))
      }
      await requestResize(1440, 880)
      await captureShot('browser-toolbar-dock-1440', { group: 'browser' })
      // Verify unified right rail tabs beside browser
      const besideRail = () => dock()?.querySelector('[aria-label="Beside the page"]')
      await click('네비게이터', besideRail)
      await wait('navigator beside browser', () => !!nav())
      await click('사이드 챗', besideRail)
      await wait('side chat beside browser', () => !!side())
      await click('페이지 Chat', besideRail)
      await wait('page chat beside browser', () => !!dock()?.querySelector('section[aria-label="Page chat"]'))
      await requestResize(900, 760)
      await captureShot('browser-toolbar-dock-900', { group: 'browser', narrow3col: true })
      const nativeBrowserShot = await invoke('browser_screenshot')
      await click('Close browser', dock)
      await wait('browser closed', () => !document.querySelector('section[aria-label="Browser"]'))

      // 10, 11, 12. Local Bots (Chat @ 1280px, Items @ 900px, Orchestration @ 1280px)
      await requestResize(1280, 820)
      await click('Local Bots')
      await wait('bot chat rendered', () => logBox()?.textContent.includes('IMPECCABLE_BOT_TOKEN'))
      await captureShot('bots-chat-1280', { group: 'chat_main' })

      const itemsTab = await wait('bot items tab', () =>
        [...main().querySelectorAll('[role="tab"]')].find(el => el.textContent.trim().startsWith('Items'))
      )
      itemsTab.click()
      await wait('bot items rendered', () => document.body.innerText.includes('IMPECCABLE_ITEM_MARKER'))
      await requestResize(900, 760)
      await captureShot('bots-items-900', { group: 'chat_main' })

      await requestResize(1280, 820)
      await click('Orchestration')
      await wait('orchestration workers rendered', () => document.body.innerText.includes('Keep open'))
      await captureShot('bots-orchestration-1280', { group: 'chat_main' })

      // 13 & 14. Automations Visual Schedule Builder + Cards @ 1280px & 900px
      await click('Automations')
      await set('Schedule', 'cron')
      await wait('visual schedule builder rendered', () => document.body.innerText.includes('다음 3회 실행 예정'))
      await captureShot('automations-builder-1280', { group: 'settings_automation' })
      await requestResize(900, 760)
      await captureShot('automations-builder-900', { group: 'settings_automation' })

      // 15 & 16. Settings (Agents Model & Effort + Browser & Vault + Action List Editor) @ 1280px
      await requestResize(1280, 820)
      await click('Settings & Diagnostics')
      await click('Agents')
      await wait('settings agents model effort', () => document.body.innerText.includes('Model and effort'))
      await captureShot('settings-agents-1280', { group: 'settings_automation' })

      await click('Browser & Vault')
      await wait('settings browser action list', () => document.body.innerText.includes('일일 점검 리포트'))
      await click('편집 일일 점검 리포트')
      await wait('action editor expanded', () => document.querySelector('[aria-label="액션 편집기 일일 점검 리포트"]'))
      await captureShot('settings-browser-vault-actions-1280', { group: 'settings_automation' })

      await record('qa_imp_pass_complete', {
        theme,
        shotCount: shotResults.length,
        narrow900MainWidthPx: narrow900Telemetry.layout.mainWidth,
        sidechatConfirmPickers,
        nativeBrowserShotBytes: nativeBrowserShot?.pngBase64?.length ?? 0,
        consoleErrorCount: consoleErrors.length,
        consoleErrors: consoleErrors.slice(0, 10)
      })
      return
    }
    if (scene === 25) {
      // scripts/qa-wave-b-e2e.py coordinates Wave B:
      // Track B1 (In-Chat Search, Cross-Chat Search, Conversation Navigator + Pin persistence, 0px Horizontal Overflow)
      // + Track B2 (Sidecar Side Chat isolated Q&A, @browser_action skill, unified rail & Airspace).
      // Hidden WebKit freezes CSS exit animations on closed Radix overlays; disable so Radix Presence unmounts synchronously.
      const overlaySheet = new CSSStyleSheet()
      overlaySheet.replaceSync('[data-slot="select-content"][data-state="closed"], [data-slot="popover-content"][data-state="closed"], [data-slot="dropdown-menu-content"][data-state="closed"] { animation: none !important; transition: none !important }')
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, overlaySheet]
      const record = (event, data) => invoke('log_event', { level: 'info', event, data })
      const isMac = navigator.userAgent.includes('Mac')
      const mod = isMac ? { metaKey: true } : { ctrlKey: true }
      const name = el => (
        el.getAttribute('aria-label') ||
        [...(el.labels ?? [])].map(l => l.querySelector('span')?.textContent?.trim()).find(Boolean) ||
        el.textContent || ''
      ).trim()
      const get = (label, within = () => document) => wait(label, () =>
        [...within()?.querySelectorAll('button, [role=tab], textarea, select, input, [role=combobox]') ?? []].find(el => name(el) === label && !el.disabled))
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
      const key = (node, value, extra = {}) =>
        node.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...extra }))
      const pickSelect = async (label, optionPrefix, within = () => document) => {
        const trigger = await wait('select ' + label, () => {
          const el = within()?.querySelector('[role="combobox"][aria-label="' + label + '"]')
          return el && !el.disabled ? el : null
        })
        trigger.focus()
        key(trigger, 'Enter')
        const opt = await wait('option ' + optionPrefix, () =>
          [...document.querySelectorAll('[role="listbox"]:not([data-state="closed"]) [role="option"]')]
            .find(el => el.textContent.trim().startsWith(optionPrefix))
        )
        opt.focus()
        key(opt, 'Enter')
        await wait('select closed ' + label + ' -> ' + optionPrefix, () => {
          for (const anim of document.getAnimations()) {
            if (Number.isFinite(anim.effect?.getComputedTiming().endTime)) anim.finish()
          }
          const cur = within()?.querySelector('[role="combobox"][aria-label="' + label + '"]')
          return !document.querySelector('[role="listbox"]') && !document.querySelector('[data-slot="select-content"]') && cur?.textContent.includes(optionPrefix)
        })
      }
      const main = () => document.querySelector('main') ?? document
      const dock = () => document.querySelector('aside[aria-label="Sidecar"]')
      const side = () => document.querySelector('section[aria-label="사이드 챗"]')
      const nav = () => document.querySelector('section[aria-label="대화 네비게이터"]')
      const logBox = () => document.querySelector('[role="log"][aria-label="Conversation"]')
      const repos = await wait('repos loaded', async () => {
        const list = await invoke('repos_list')
        return list.length ? list : null
      })
      const workspace = repos[0].worktrees[0].path
      const wtThreads = await wait('seeded worktree threads', async () => {
        const list = await invoke('threads_list', { kind: 'worktree', scope: workspace })
        return list.find(t => t.title === 'WaveB Main Long Chat') ? list : null
      })
      const mainThread = wtThreads.find(t => t.title === 'WaveB Main Long Chat')
      const otherWtThread = wtThreads.find(t => t.title === 'WaveB Other Worktree Chat')
      if (!mainThread || !otherWtThread) throw Error('Missing seeded Wave B worktree threads')

      const existingPins = await invoke('list_turn_pins', { threadId: mainThread.id })
      if (existingPins.length > 0) {
        // --- Pass 2: Post-Restart Persistence + Reset Verification ---
        await record('qa_wave_b_pass2_ready', { mainThreadId: mainThread.id, pinCount: existingPins.length })
        await wait('chat ready pass2', () => !!main().querySelector('[role="combobox"][aria-label="Chat"]'))
        if (!main().querySelector('[role="combobox"][aria-label="Chat"]').textContent.includes('WaveB Main Long Chat')) {
          await pickSelect('Chat', 'WaveB Main Long Chat', main)
        }
        await wait('main thread messages pass2', () => logBox()?.textContent.includes('FINAL_TURN_MARKER_160'))

        // Open Navigator and verify Turn 1 & Turn 80 pins persisted after real app restart
        if (!nav()) {
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', code: 'KeyO', shiftKey: true, ...mod, bubbles: true, cancelable: true }))
        }
        await wait('navigator open pass2', () => nav() && nav().querySelectorAll('[data-turn]').length === 160)
        await click('별표한 질문만', nav)
        const persistedPins = await wait('persisted pins after restart', () => {
          const turns = [...nav().querySelectorAll('[data-turn]')].map(el => el.dataset.turn)
          return turns.length === 2 ? turns : null
        })
        await click('별표한 질문만', nav)

        // Open Side Chat via Cmd/Ctrl+. shortcut and verify persisted history
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '.', code: 'Period', ...mod, bubbles: true, cancelable: true }))
        await wait('side chat persisted after restart', () =>
          side()?.textContent.includes('side_isolated_ok') && side()?.textContent.includes('side_browser_ok')
        )
        const mainBeforeReset = await invoke('thread_messages', { id: mainThread.id })
        const sideBeforeReset = await invoke('side_chat_get', { mainThreadId: mainThread.id })

        // Reset Side Chat and confirm main chat untouched
        await click('사이드 챗 초기화', side)
        await wait('side chat reset empty', () => side()?.textContent.includes('메인 대화와 섞이지 않는'))
        const sideAfterReset = await invoke('side_chat_get', { mainThreadId: mainThread.id })
        const mainAfterReset = await invoke('thread_messages', { id: mainThread.id })

        await record('qa_wave_b_pass2_complete', {
          persistedPins,
          sideMessagesBeforeReset: sideBeforeReset.messages.length,
          sideMessagesAfterReset: sideAfterReset.messages.length,
          mainMessagesBeforeReset: mainBeforeReset.length,
          mainMessagesAfterReset: mainAfterReset.length
        })
        return
      }

      // --- Pass 1: Full Wave B Scenarios 1-6 ---
      await record('qa_wave_b_pass1_ready', { mainThreadId: mainThread.id, otherWtThreadId: otherWtThread.id })
      await wait('main 160-turn chat rendered', () => logBox()?.textContent.includes('FINAL_TURN_MARKER_160'), 30000)
      if (window.__xss !== undefined || logBox().querySelectorAll('img').length > 0) {
        throw Error('XSS or raw HTML injection detected in chat transcript')
      }

      // === Scenario 1: In-Chat Search (160 turns, hostile HTML/regex, collapsed tool auto-expand, filters, Esc) ===
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ...mod, bubbles: true, cancelable: true }))
      const findInput = await wait('in-chat find input', () => document.querySelector('input[aria-label="대화에서 찾기"]'))
      await set('대화에서 찾기', 'WAVEB_NEEDLE_ALPHA')
      const countText = () => document.querySelector('[data-find-bar] [aria-label="검색 결과"]')?.textContent?.trim() ?? ''
      await wait('in-chat needle count', () => countText() === '1 / 3')
      key(findInput, 'Enter')
      await wait('cycle next', () => countText() === '2 / 3')
      key(findInput, 'Enter', { shiftKey: true })
      await wait('cycle prev', () => countText() === '1 / 3')

      // Case-sensitive toggle & speaker filter
      await click('대소문자 구분', () => document.querySelector('[data-find-bar]'))
      await wait('case-sensitive count', () => countText() === '1 / 2')
      await click('대소문자 구분', () => document.querySelector('[data-find-bar]'))
      await wait('case-insensitive restored', () => countText() === '1 / 3')
      await set('발화자', 'user', () => document.querySelector('[data-find-bar]'))
      await wait('speaker user count', () => countText() === '1 / 1')
      await set('발화자', 'assistant', () => document.querySelector('[data-find-bar]'))
      await wait('speaker assistant count', () => countText() === '1 / 2')
      await set('발화자', 'all', () => document.querySelector('[data-find-bar]'))
      await wait('speaker all restored', () => countText() === '1 / 3')

      // Hostile HTML & regex metacharacters
      await set('대화에서 찾기', '<script>window.__xss=1</script>')
      await wait('hostile html literal match', () => countText() === '1 / 1')
      const htmlMarkText = document.querySelector('mark[data-match="start"]')?.textContent ?? ''
      await set('대화에서 찾기', '.*+?[]()')
      await wait('regex literal match', () => countText() === '1 / 1')

      // Collapsed tool output auto-expands on match jump
      await set('대화에서 찾기', 'HIDDEN_TOOL_NEEDLE_WAVEB')
      await wait('tool match found', () => countText() === '1 / 1')
      const toolAutoExpanded = await wait('collapsed tool auto-expanded', () => {
        const activeMark = document.querySelector('mark[data-active]')
        const details = activeMark?.closest('details')
        return details?.open === true
      })

      // Escape clears all marks and closes FindBar
      key(findInput, 'Escape')
      await wait('find bar closed', () => !document.querySelector('[data-find-bar]') && document.querySelectorAll('mark').length === 0)
      if (window.__xss !== undefined) throw Error('XSS executed during search')

      // === Scenario 2: Cross-Chat Local Search (Cmd/Ctrl+Shift+F) across bot + worktree ===
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', shiftKey: true, ...mod, bubbles: true, cancelable: true }))
      await wait('cross-chat search focused', () => document.activeElement?.getAttribute('aria-label') === '전체 대화에서 찾기')
      await set('전체 대화에서 찾기', 'CROSS_CHAT_BOT_TOKEN_888')
      const botHitBtn = await wait('bot cross-chat hit', () =>
        [...document.querySelectorAll('[aria-label="전체 대화 검색 결과"] li button')].find(
          el => el.textContent.includes('WaveB Bot Chat') && el.querySelector('mark')?.textContent === 'CROSS_CHAT_BOT_TOKEN_888'
        )
      )
      botHitBtn.click()
      await wait('jumped to bot chat exact match', () =>
        logBox()?.textContent.includes('CROSS_CHAT_BOT_TOKEN_888') &&
        document.querySelector('mark[data-active]')?.textContent === 'CROSS_CHAT_BOT_TOKEN_888'
      )

      await set('전체 대화에서 찾기', 'CROSS_CHAT_WT_TOKEN_777')
      const wt2HitBtn = await wait('wt2 cross-chat hit', () =>
        [...document.querySelectorAll('[aria-label="전체 대화 검색 결과"] li button')].find(
          el => el.textContent.includes('WaveB Other Worktree Chat') && el.querySelector('mark')?.textContent === 'CROSS_CHAT_WT_TOKEN_777'
        )
      )
      wt2HitBtn.click()
      await wait('jumped to wt2 exact match', () =>
        logBox()?.textContent.includes('CROSS_CHAT_WT_TOKEN_777') &&
        document.querySelector('mark[data-active]')?.textContent === 'CROSS_CHAT_WT_TOKEN_777'
      )

      // Jump back to Main Long Chat & clear cross-chat search
      await set('전체 대화에서 찾기', 'FINAL_TURN_MARKER_160')
      const wt1HitBtn = await wait('wt1 cross-chat hit', () =>
        [...document.querySelectorAll('[aria-label="전체 대화 검색 결과"] li button')].find(
          el => el.textContent.includes('WaveB Main Long Chat')
        )
      )
      wt1HitBtn.click()
      await wait('returned to main long chat', () => logBox()?.textContent.includes('FINAL_TURN_MARKER_160'))
      await click('전체 검색 지우기')
      const openFind = document.querySelector('input[aria-label="대화에서 찾기"]')
      if (openFind) key(openFind, 'Escape')
      await wait('cross search & find bar cleared', () => !document.querySelector('[data-find-bar]') && document.querySelectorAll('mark').length === 0)

      // === Scenario 3: Conversation Navigator (160 turns, badges, click jump, scroll sync, filter, pin) ===
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', code: 'KeyO', shiftKey: true, ...mod, bubbles: true, cancelable: true }))
      await wait('navigator opened with 160 turns', () => nav() && nav().querySelectorAll('[data-turn]').length === 160)
      const turn1Badges = [...nav().querySelectorAll('[data-turn="1"] [role="img"]')].map(el => el.getAttribute('aria-label'))
      const turn2Badges = [...nav().querySelectorAll('[data-turn="2"] [role="img"]')].map(el => el.getAttribute('aria-label'))

      // Click jump to Turn 80
      nav().querySelector('[data-turn="80"] button').click()
      await wait('navigator jumped to turn 80', () => nav().querySelector('[data-turn="80"] button[aria-current="true"]'))

      // Scroll sync back to Turn 1 (wait past JUMP_MS hold window while scrolling)
      await wait('navigator scroll sync to turn 1', () => {
        const box = logBox()
        if (box) {
          box.scrollTop = 0
          box.dispatchEvent(new Event('scroll'))
        }
        return !!nav().querySelector('[data-turn="1"] button[aria-current="true"]')
      }, 5000)

      // Instant filter
      await set('질문 필터', 'FINAL_TURN_MARKER_160', nav)
      await wait('navigator filtered to turn 160', () => {
        const rows = [...nav().querySelectorAll('[data-turn]')]
        return rows.length === 1 && rows[0].dataset.turn === '160'
      })
      await set('질문 필터', '', nav)
      await wait('navigator filter cleared', () => nav().querySelectorAll('[data-turn]').length === 160)

      // Pin Turn 1 and Turn 80 + pinned-only filter
      await click('질문 1 별표', nav)
      await wait('turn 1 pinned', () => nav().querySelector('[aria-label="질문 1 별표 해제"]'))
      await click('질문 80 별표', nav)
      await wait('turn 80 pinned', () => nav().querySelector('[aria-label="질문 80 별표 해제"]'))
      await click('별표한 질문만', nav)
      const pinnedTurns = await wait('pinned only filter', () => {
        const list = [...nav().querySelectorAll('[data-turn]')].map(el => el.dataset.turn)
        return list.length === 2 ? list : null
      })
      await click('별표한 질문만', nav)
      await wait('all 160 turns restored', () => nav().querySelectorAll('[data-turn]').length === 160)

      // === Scenario 4: Zero Horizontal Overflow at 900px, 1024px, 1280px (chat main + bot) ===
      const requestResize = async (width, height) => {
        await record('qa_wave_b_resize_req', { width, height })
        await wait('window width ' + width, () => Math.abs(window.innerWidth - width) <= 4, 15000)
        await delay(180)
      }
      const measureSurface = (surface) => {
        const rootEl = document.documentElement
        const mainEl = document.querySelector('main[data-workspace-shell-content]')
        const primaryEl = logBox() ?? mainEl
        const tableBox = [...document.querySelectorAll('.markdown-body table')].map(t => t.parentElement).find(Boolean)
        const preBox = [...document.querySelectorAll('.markdown-body pre')].find(p => p.scrollWidth > p.clientWidth)
        return {
          surface,
          innerWidth: window.innerWidth,
          root: { client: rootEl.clientWidth, scroll: rootEl.scrollWidth },
          main: { client: mainEl.clientWidth, scroll: mainEl.scrollWidth },
          primary: { client: primaryEl.clientWidth, scroll: primaryEl.scrollWidth },
          tableIsolated: tableBox ? { client: tableBox.clientWidth, scroll: tableBox.scrollWidth, overflowX: getComputedStyle(tableBox).overflowX } : null,
          codeIsolated: preBox ? { client: preBox.clientWidth, scroll: preBox.scrollWidth, overflowX: getComputedStyle(preBox).overflowX } : null
        }
      }

      // Scroll to Turn 80 (220-char URL/path + wide table + long code block) with sidebar + right rail open
      nav().querySelector('[data-turn="80"] button').click()
      await wait('turn 80 table rendered', () => document.querySelector('.markdown-body table'))
      const overflowMetrics = []
      for (const width of [900, 1024, 1280]) {
        await requestResize(width, 760)
        overflowMetrics.push(measureSurface('chat_main'))
      }

      // Switch to Local Bots (qa-bot chat + Items board) and measure 900px, 1024px, 1280px
      await click('Local Bots')
      await wait('bot chat with long table rendered', () =>
        logBox()?.textContent.includes('CROSS_CHAT_BOT_TOKEN_888') && !!document.querySelector('.markdown-body table')
      )
      for (const width of [900, 1024, 1280]) {
        await requestResize(width, 760)
        overflowMetrics.push(measureSurface('bot_chat'))
      }
      const itemsTab = await wait('Items tab', () =>
        [...main().querySelectorAll('[role="tab"]')].find(el => el.textContent.trim().startsWith('Items'))
      )
      itemsTab.click()
      await wait('bot items board rendered', () => document.body.innerText.includes('BOT_LONG_ITEM_MARKER'))
      await requestResize(900, 760)
      overflowMetrics.push(measureSurface('bot_items'))

      // Restore comfortable width and switch back to Workspaces -> Main Long Chat
      await requestResize(1280, 860)
      await click('Workspaces')
      await wait('back in main long chat', () => logBox()?.textContent.includes('FINAL_TURN_MARKER_160'))

      // === Scenario 5 & 6: Sidecar Side Chat + Parallel Streaming + @브라우저스킬 + Unified Rail & Airspace ===
      const mainMessagesBefore = await invoke('thread_messages', { id: mainThread.id })
      const mainThreadBefore = (await invoke('threads_list', { kind: 'worktree', scope: workspace })).find(t => t.id === mainThread.id)
      const turn160User = mainMessagesBefore.findLast(m => m.role === 'user')
      const turn160Reply = mainMessagesBefore.findLast(m => m.role === 'assistant')

      // Trigger 1: Per-message "사이드 챗으로 물어보기"
      const userMsgEl = await wait('turn 160 user row', () => document.querySelector('[data-message-id="' + turn160User.id + '"]'))
      userMsgEl.querySelector('[aria-label="사이드 챗으로 물어보기"]').click()
      await wait('side chat opened with quote', () =>
        side()?.querySelector('[aria-label="첨부 인용"]')?.textContent.includes('QUOTE_TARGET_PHRASE_BETA')
      )
      const snapBtn = () => side().querySelector('button[aria-label="최근 메인 맥락 스냅샷"]')
      const snapInitiallyOffWithQuote = snapBtn().getAttribute('aria-pressed') === 'false'
      snapBtn().click()
      await wait('snapshot toggled ON', () => snapBtn().getAttribute('aria-pressed') === 'true')

      // Trigger 2: Text drag-selection floating popover ("사이드 챗에서 물어보기")
      const replyMsgEl = document.querySelector('[data-message-id="' + turn160Reply.id + '"]')
      const walker = document.createTreeWalker(replyMsgEl, NodeFilter.SHOW_TEXT)
      let targetTextNode = null
      while (walker.nextNode()) {
        if (walker.currentNode.textContent.includes('DRAG_SELECT_SNIPPET_GAMMA')) {
          targetTextNode = walker.currentNode
          break
        }
      }
      if (!targetTextNode) throw Error('Missing drag-select target text node')
      const range = document.createRange()
      const idx = targetTextNode.textContent.indexOf('DRAG_SELECT_SNIPPET_GAMMA')
      range.setStart(targetTextNode, idx)
      range.setEnd(targetTextNode, idx + 'DRAG_SELECT_SNIPPET_GAMMA'.length)
      const sel = window.getSelection()
      sel.removeAllRanges()
      sel.addRange(range)
      logBox().dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      const floatMenu = await wait('floating quote menu', () =>
        document.querySelector('[data-slot="popover-content"][role="menu"][aria-label="선택 텍스트 인용"]')
      )
      ;[...floatMenu.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent === '사이드 챗에서 물어보기').click()
      await wait('second quote chip attached', () =>
        side().querySelectorAll('[aria-label="첨부 인용"] li').length === 2 &&
        side().querySelector('[aria-label="첨부 인용"]').textContent.includes('DRAG_SELECT_SNIPPET_GAMMA')
      )

      // Independent Agent (codex != main claude), Model (side-gpt-5), Effort (high), default read mode
      const sideDefaultRead = side().querySelector('[aria-label="Access"]').textContent.includes('Read only')
      await pickSelect('사이드 챗 에이전트', 'Codex', side)
      await click('Model and effort', side)
      await set('Chat model', ' custom')
      await set('Chat custom model', 'side-gpt-5')
      await click('Apply')
      await set('Chat effort', 'high')
      key(await get('Chat effort'), 'Escape')
      await wait('model dialog closed', () => !document.querySelector('[role="dialog"][aria-label="Model and effort"]'))
      await wait('side model applied', () => side().querySelector('[aria-label="Model and effort"]').textContent.includes('side-gpt-5'))
      const mainStillClaude = main().querySelector('[aria-label="Agent"]').textContent.includes('Claude Code')

      // Send Side Chat question on Main Long Chat
      await set('사이드 챗 메시지', 'scenario=side_isolated explain both quotes', side)
      await click('사이드 챗 보내기', side)
      await wait('side isolated answer', () =>
        side()?.textContent.includes('side_isolated_ok') && !side()?.querySelector('[aria-label="사이드 챗 중지"]'), 30000
      )

      const mainMessagesAfterSide = await invoke('thread_messages', { id: mainThread.id })
      const mainThreadAfterSide = (await invoke('threads_list', { kind: 'worktree', scope: workspace })).find(t => t.id === mainThread.id)

      // Parallel streaming test on Other Worktree Chat while Main Chat is actively streaming
      await pickSelect('Chat', 'WaveB Other Worktree Chat', main)
      await wait('other wt chat loaded', () => logBox()?.textContent.includes('CROSS_CHAT_WT_TOKEN_777'))
      await set('Message', 'scenario=slow_main', main)
      await click('Send', main)
      await wait('main chat actively streaming', () => !!main().querySelector('[aria-label="Stop"]'))
      // Immediately send Side Chat while main chat is streaming!
      await set('사이드 챗 메시지', 'scenario=side_parallel quick check', side)
      await click('사이드 챗 보내기', side)
      await wait('side parallel answer finished', () =>
        side()?.textContent.includes('side_parallel_ok') && !side()?.querySelector('[aria-label="사이드 챗 중지"]'), 30000
      )
      await wait('slow main finished', () =>
        logBox()?.textContent.includes('slow_main_ok') && !main().querySelector('[aria-label="Stop"]'), 30000
      )
      const otherWtMsgs = await invoke('thread_messages', { id: otherWtThread.id })
      const parallelNoContam = otherWtMsgs.every(m => !m.content.includes('side_parallel'))

      // Switch back to Main Long Chat -> verify Side Chat persisted across thread switch!
      await pickSelect('Chat', 'WaveB Main Long Chat', main)
      await wait('main long chat & side chat restored', () =>
        logBox()?.textContent.includes('FINAL_TURN_MARKER_160') && side()?.textContent.includes('side_isolated_ok')
      )

      // Unified Right Rail + Browser Airspace + @브라우저스킬 inside Side Chat
      await record('qa_wave_b_browser_req', {})
      await wait('browser fixture page loaded', () =>
        document.querySelector('section[aria-label="Browser"] [title="WaveB Browser Fixture"]'), 30000
      )
      const browserStatus = await invoke('browser_status')
      const origin = new URL(browserStatus.url).origin
      await invoke('browser_action_save', {
        input: {
          name: 'wave-b-extract',
          displayName: 'WaveB 추출',
          description: 'Extracts WaveB metric for Side Chat',
          allowedOrigins: [origin],
          mode: 'deterministic',
          steps: [
            { kind: 'navigate', url: origin + '/data' },
            { kind: 'extract', key: 'metric', anchor: { css: '#wave-b-metric', testId: 'wave-b-metric' }, mode: 'single_text' }
          ]
        }
      })

      // Open Page Chat beside browser & test unified rail switching (페이지 Chat <-> 네비게이터 <-> 사이드 챗)
      await click('Page chat', dock)
      const besideRail = await wait('beside rail open', () => dock().querySelector('[aria-label="Beside the page"]'))
      const browserChatSpace = await wait('browser chat space', () => {
        const val = dock().style.getPropertyValue('--browser-chat-space')
        return val === '360px' ? val : null
      })
      const airspaceNoOverlap = await wait('airspace geometry settled', () => {
        const viewportRect = dock().querySelector('[aria-label="Browser viewport"]')?.getBoundingClientRect()
        const railRect = besideRail.parentElement?.getBoundingClientRect()
        if (!viewportRect || !railRect || viewportRect.width <= 0 || railRect.width <= 0) return false
        return viewportRect.x + viewportRect.width <= railRect.x + 1
      })
      const browserOverflowZero = document.documentElement.scrollWidth <= document.documentElement.clientWidth

      await click('네비게이터', () => besideRail)
      await wait('navigator beside browser', () => nav() && nav().querySelectorAll('[data-turn]').length === 160)
      await click('페이지 Chat', () => besideRail)
      await wait('page chat beside browser', () => {
        const pageChat = dock().querySelector('section[aria-label="Page chat"]')
        return !!pageChat && !pageChat.closest('.hidden')
      })
      await click('사이드 챗', () => besideRail)
      await wait('side chat beside browser', () => side()?.textContent.includes('side_isolated_ok'))

      // Invoke @wave-b-extract browser skill inside Side Chat!
      const sideInput = await set('사이드 챗 메시지', 'scenario=side_browser_skill @wave-b-ex', side)
      await wait('browser skill option in side chat', () => {
        const opt = document.querySelector('[aria-label="Skill list"] [role="option"]')
        return opt && opt.textContent.includes('WaveB 추출') && opt.textContent.includes('Browser')
      })
      key(sideInput, 'Enter')
      await wait('side skill chip picked', () => side().querySelector('[aria-label="Picked skills"]')?.textContent.includes('WaveB 추출'))
      await click('사이드 챗 보내기', side)
      await wait('side browser skill answer', () =>
        side()?.textContent.includes('side_browser_ok') && !side()?.querySelector('[aria-label="사이드 챗 중지"]'), 30000
      )

      // Close browser -> Side Chat stays open cleanly in right dock
      await click('Close browser', dock)
      await wait('browser closed and side chat docked', () =>
        !document.querySelector('section[aria-label="Browser"]') && side()?.textContent.includes('side_browser_ok')
      )

      // One-Click Reuse: Send to Main
      const sendToMainButtons = [...side().querySelectorAll('button[aria-label="메인으로 보내기"]')]
      sendToMainButtons.at(-1).click()
      const mainComposerAfterSendToMain = await wait('main composer populated from side chat', () => {
        const val = main().querySelector('textarea[aria-label="Message"]')?.value ?? ''
        return val.includes('side_browser_ok') ? val : null
      })
      // Clear main composer (never auto-sent)
      await set('Message', '', main)

      // One-Click Reuse: Promote to new independent thread
      const promoteButtons = [...side().querySelectorAll('button[aria-label="새 대화로 승격"]')]
      promoteButtons.at(-1).click()
      await wait('switched to promoted main thread', () =>
        logBox()?.textContent.includes('side_browser_ok') &&
        !logBox()?.textContent.includes('FINAL_TURN_MARKER_160')
      )
      const threadsAfterPromote = await invoke('threads_list', { kind: 'worktree', scope: workspace })
      const promotedThread = threadsAfterPromote.find(t => t.id !== mainThread.id && t.id !== otherWtThread.id)
      const mainMessagesFinalPass1 = await invoke('thread_messages', { id: mainThread.id })

      await record('qa_wave_b_pass1_complete', {
        htmlMarkText,
        toolAutoExpanded,
        turn1Badges,
        turn2Badges,
        pinnedTurns,
        overflowMetrics,
        snapInitiallyOffWithQuote,
        sideDefaultRead,
        mainStillClaude,
        mainBeforeCount: mainMessagesBefore.length,
        mainAfterSideCount: mainMessagesAfterSide.length,
        mainFinalCount: mainMessagesFinalPass1.length,
        mainSessionUnchanged: mainThreadBefore.sessionRef === mainThreadAfterSide.sessionRef && mainThreadAfterSide.agentId === 'claude',
        mainContentUnchanged: JSON.stringify(mainMessagesBefore.map(m => m.content)) === JSON.stringify(mainMessagesFinalPass1.map(m => m.content)),
        parallelNoContam,
        browserChatSpace,
        airspaceNoOverlap,
        browserOverflowZero,
        mainComposerAfterSendToMain,
        promotedThreadId: promotedThread?.id ?? null
      })
      return
    }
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
      if (field('Include page context').getAttribute('aria-checked') !== 'true') await click('Include page context')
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
  } finally {
    stopChatProbe?.()
  }
}
