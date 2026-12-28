// The frame has no origin, no network and no access to the app. These requests are all it can do:
//   getContext()                 -> { sidecar, theme, data, permissions, actions }   (getData is the same)
//   refresh()                    runs the approved refresh command
//   askBot({ prompt })           needs permissions.askBot
//   openExternal({ url })        needs permissions.openUrl, http and https only
//   invokeAction({ id })         needs the id in permissions.actions
const PROTOCOL = 'orca-sidecar-panel/v1'
const waiting = new Map()
let next = 1

function request(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = next++
    waiting.set(id, { resolve, reject })
    // The app cannot be named as the target, because this frame does not know its address.
    parent.postMessage({ protocol: PROTOCOL, id, method, params }, '*')
  })
}

addEventListener('message', (event) => {
  const answer = event.data
  if (event.source !== parent || answer?.protocol !== PROTOCOL || !waiting.has(answer.id)) return
  const { resolve, reject } = waiting.get(answer.id)
  waiting.delete(answer.id)
  if (answer.ok) resolve(answer.result)
  else reject(new Error(answer.error?.message ?? 'The app refused this'))
})

const $ = (id) => document.getElementById(id)
let items = []

function draw() {
  const wanted = $('search').value.toLowerCase()
  const shown = items.filter((item) => item.name.toLowerCase().includes(wanted))
  $('items').replaceChildren(...shown.map((item) => {
    const row = document.createElement('li')
    const [name, value, meter] = ['span', 'span', 'meter'].map((tag) => document.createElement(tag))
    // Data is text, never markup.
    name.textContent = item.name
    value.textContent = item.value
    Object.assign(meter, { max: 100, value: item.value })
    row.append(name, value, meter)
    return row
  }))
  $('empty').hidden = shown.length > 0
}

async function load() {
  const { sidecar, theme, data } = await request('getContext')
  $('title').textContent = sidecar.title
  document.documentElement.dataset.theme = theme
  items = data?.items ?? []
  draw()
}

const actions = {
  refresh: () => request('refresh').then(load),
  askBot: () => request('askBot', { prompt: `Which of these needs attention? ${JSON.stringify(items)}` }),
  openExternal: () => request('openExternal', { url: 'https://example.com/' }),
  invokeAction: () => request('invokeAction', { id: 'reset' }).then(load)
}

async function run(action, done) {
  $('status').textContent = 'Working…'
  try {
    await action()
    $('status').textContent = done
  } catch (error) {
    $('status').textContent = error.message
  }
}

$('search').addEventListener('input', draw)
for (const button of document.querySelectorAll('[data-do]')) {
  button.addEventListener('click', () => run(actions[button.dataset.do], 'Done'))
}
run(load, '')
