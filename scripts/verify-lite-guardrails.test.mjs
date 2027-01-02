import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { check, forbiddenModule, trackedFiles } from './verify-lite-guardrails.mjs'

// Run the same mutations under the workspace runner and standalone Node.
const runner = process.env.VITEST ? await import('vitest') : createRequire(import.meta.url)('node:test')
const { describe } = runner
// One test checks many changed copies of the repository, which takes over the 5 s default of Vitest on Windows CI.
const VITEST_TIMEOUT_MS = 30_000
// node:test has no limit and takes its options second, so it gets no timeout.
const itArgs = (label, fn, vitest = Boolean(process.env.VITEST)) => vitest ? [label, fn, VITEST_TIMEOUT_MS] : [label, fn]
const it = (label, fn) => runner.it(...itArgs(label, fn))
it.each = (rows) => (label, fn) => rows.forEach((row) =>
  it(label + ' ' + String(row), () => fn(...(Array.isArray(row) ? row : [row]))))
const expect = (actual) => ({
  toEqual: (value) => assert.deepEqual(actual, value),
  toBe: (value) => assert.equal(actual, value),
  toContain: (value) => assert.ok(actual.includes(value), value),
  toMatch: (pattern) => assert.match(actual, pattern),
  toHaveLength: (length) => assert.equal(actual.length, length),
  toBeGreaterThan: (value) => assert.ok(actual > value),
  not: { toContain: (value) => assert.ok(!actual.includes(value)) }
})

const repo = trackedFiles()
/** What the checker says once `path` holds `text`. */
const after = (path, text) => check(new Map(repo).set(path, text)).join('\n')
const edited = (path, from, to) => {
  expect(repo.get(path)).toContain(from)
  return after(path, repo.get(path).replace(from, to))
}

it('gives every test enough time under Vitest and keeps the node:test arguments', ({ task }) => {
  const fn = () => {}
  expect(itArgs('x', fn, true)).toEqual(['x', fn, VITEST_TIMEOUT_MS])
  expect(itArgs('x', fn, false)).toEqual(['x', fn])
  expect(VITEST_TIMEOUT_MS >= 30_000).toBe(true)
  if (!process.env.VITEST) return
  const tests = (tasks) => tasks.flatMap((t) => t.type === 'suite' ? tests(t.tasks) : [t])
  const all = tests(task.file.tasks)
  expect(all.length).toBeGreaterThan(400)
  expect(all.filter((t) => !(t.timeout >= VITEST_TIMEOUT_MS)).map((t) => t.name)).toEqual([])
})

it('passes on this repository', () => {
  expect(check(repo)).toEqual([])
  expect(repo.size).toBeGreaterThan(100)
})

it('rejects a second waiting dispatcher or a direct composer send', () => {
  const app = 'src/renderer/src/App.tsx'
  const pane = 'src/renderer/src/components/chat/ChatPane.tsx'
  expect(edited(app, 'export function App(', 'const useChatQueue = true\nexport function App('))
    .toContain('waiting requests have a single backend dispatcher')
  expect(edited(pane, "call('chat_submit'", "call('chat_send'"))
    .toContain('chat submissions use the backend queue')
})

it('preserves per-block chat code copy across Progress, side/group chats, BOM offsets, and agent storage', () => {
  const pane = 'src/renderer/src/components/chat/ChatPane.tsx'
  const side = 'src/renderer/src/components/chat/SideChatPanel.tsx'
  const group = 'src/renderer/src/components/bots/GroupChat.tsx'
  const md = 'src/renderer/src/components/chat/Markdown.tsx'
  const css = 'src/renderer/src/assets/markdown-preview.css'
  const sidecarCss = 'src/renderer/src/assets/sidecar.css'
  const agents = 'crates/orca-lite-core/src/agents.rs'
  expect(edited(pane, 'text={(text, key) => <Markdown key={key} text={text} find={find} />}', 'text={(text, key) => <span key={key}>{text}</span>}'))
    .toContain('chat Progress and fallback Markdown render through the unified Markdown code copy path')
  expect(edited(side, '<Markdown text={message.content} />', '<p>{message.content}</p>'))
    .toContain('side chat Markdown renders through the unified Markdown code copy path')
  expect(edited(group, '<DeferredMarkdown text={message.content} />', '<p>{message.content}</p>'))
    .toContain('group chat Markdown renders through the unified Markdown code copy path')
  expect(edited(md, 'const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text', 'const source = text'))
    .toContain('Markdown uses ChatCodeBlock unconditionally with BOM offsets, exact code sources, and syntax highlighting')
  expect(edited(md, 'return <ChatCodeBlock node={node} {...rest}>{block}</ChatCodeBlock>', 'return <CodeBlock>{block}</CodeBlock>'))
    .toContain('no duplicate CodeBlock')
  expect(after(css, repo.get(css) + '\n.markdown-body .code-block { position: relative; }\n'))
    .toContain('forbids duplicate .code-block styles')
  expect(edited(sidecarCss, "@source '../components/chat/{Markdown,DeferredMarkdown,ChatCodeBlock}.tsx';", "@source '../components/chat/{Markdown,DeferredMarkdown}.tsx';"))
    .toContain('sidecar.css @source includes ChatCodeBlock.tsx')
  expect(edited(agents, 'let mut partial = lock(&self.partial);', 'let mut partial = lock(&self.partial);\nlet text = if partial.content.is_empty() { text.trim_start().to_owned() } else { text };'))
    .toContain('completed agent replies preserve leading Markdown indentation and plain-text LF rules')
  const tauriLib = 'src-tauri/src/lib.rs'
  expect(edited(tauriLib, 'WebviewStore::Incognito => window.incognito(true),', 'WebviewStore::Incognito => window,'))
    .toContain('QA scenes and custom ORCA_LITE_DATA_DIR isolate WebKit data stores from the host default store')
  expect(edited(tauriLib, 'window = window.profile_identifier(id);', 'let _ = id;'))
    .toContain('QA scenes and custom ORCA_LITE_DATA_DIR isolate WebKit data stores from the host default store')
})

it('enforces single keptMap instances per key, Ctrl+Enter Steer shortcut, and conditional Steer placeholder', () => {
  const kept = 'src/renderer/src/lib/kept.ts'
  const bots = 'src/renderer/src/components/bots/BotsPage.tsx'
  const shortcuts = 'src/renderer/src/lib/shortcuts.ts'
  const pane = 'src/renderer/src/components/chat/ChatPane.tsx'
  expect(after(bots, repo.get(bots) + "\nconst dup = keptMap<number>('chat-open')\n"))
    .toContain('duplicate keptMap("chat-open") definitions overwrite localStorage')
  expect(edited(kept, 'const existing = registry.get(name)', 'const existing = undefined'))
    .toContain('keptMap shares one module-scope cache per name')
  expect(edited(shortcuts, "{ keys: 'Ctrl+Enter', label: 'Steer the running reply now' }", "{ keys: 'CmdOrCtrl+Enter', label: 'Steer the running reply now' }"))
    .toContain('Steer shortcut in shortcuts.ts stays Ctrl+Enter to match chatEnter')
  expect(edited(pane, "placeholder={running ? (queue.data?.target ? 'Enter waits for this reply · Ctrl+Enter steers it now' : 'Enter waits for this reply') : placeholder}", "placeholder={running ? 'Enter waits for this reply · Ctrl+Enter steers it now' : placeholder}"))
    .toContain('ChatPane composer placeholder advertises Ctrl+Enter steer only when a live Steer target exists')
})

it.each([
  ['components/shell/View.test.tsx', 'await settle(20)'],
  ['Page.test.ts', 'await new Promise(r => setTimeout(r, 20))'],
  ['test-fixture.tsx', 'const settle = () => act(() => new Promise((resolve) => window.setTimeout(resolve, 20)))'],
  ['test-setup.ts', 'await sleep(50)']
])('rejects fixed renderer waits in %s', (file, code) => {
  const path = 'src/renderer/src/' + file
  expect(after(path, (repo.get(path) ?? '') + '\n' + code)).toContain(path + ': wait for a rendered condition')
})

it('allows condition polling, fake clocks and application timers', () => {
  expect(after('src/renderer/src/View.test.tsx', "await until('dialog', () => document.querySelector('[role=dialog]')); await vi.advanceTimersByTimeAsync(20)")).toBe('')
  expect(after('src/renderer/src/View.tsx', 'setTimeout(refresh, 20)')).toBe('')
})

it.each([
  'mobile/app.ts', 'cloud/index.ts', 'src/main/index.ts', 'src/preload/index.ts', 'src/cli/run.ts', 'src/packages/a/b.ts',
  'src/wsl-guest/a.ts', 'src/renderer/src/components/emulator-pane/a.tsx', 'skills/orca-emulator/x.md', 'config/patches/a.patch',
  'src/renderer/src/components/browser-pane/a.tsx', 'docs/connectors/a.md', 'docs/mobile-terminal-shortcut-bar.md', 'Casks/orca.rb',
  'resources/serve-sim/a', 'docs/jira-tickets.md', 'docs/linear-tickets.md', 'src/a/phone-account-access.ts', 'src/a/connector-cloud.ts',
  'src/a/connector-avatars/b.webp', 'src/a/local-connectors.ts', 'src/a/pet-window.ts', 'docs/orca-jira.md', 'docs/orca-linear.md'
])('rejects the removed path %s', (path) => expect(after(path, '')).toContain(`${path}: belongs to a removed feature`))

it('rejects removed modules as dependencies, crates, imports and file names', () => {
  expect(edited('package.json', '"cmdk"', '"electron-updater": "6",\n    "cmdk"')).toContain('brings back "electron"')
  expect(edited('package-lock.json', '"node_modules/cmdk"', '"node_modules/@slack/web-api"')).toContain('brings back "slack"')
  expect(edited('src-tauri/Cargo.toml', 'regex = "1"', 'tauri-plugin-updater = "2"')).toContain('brings back "updater"')
  expect(edited('Cargo.lock', 'name = "regex"', 'name = "russh"')).toContain('brings back "russh"')
  expect(after('src/renderer/src/a.ts', "import x from '@/lib/speech/recorder'")).toContain('brings back "speech"')
  expect(after('src/renderer/src/a.ts', "await import('posthog-js')")).toContain('brings back "posthog"')
  expect(after('src-tauri/src/a.rs', 'use crate::telemetry::send;')).toContain('brings back "telemetry"')
  expect(after('src/renderer/src/lib/crashReporting.ts', '')).toContain('removed "crash-reporting"')
})

it('matches whole words only', () => {
  expect(['electron-to-chromium', 'TelegramBot', '@linear/sdk', 'machineIdentity'].map(forbiddenModule)).toEqual([
    'electron', 'telegram', 'linear', 'machine-identity'
  ])
  expect(['electronics', 'linear-gradients'.replace('linear-', 'bilinear'), 'sshd'].map(forbiddenModule)).toEqual([undefined, undefined, undefined])
})

it('keeps Codex steering on the exact turn and preserves restricted access modes', () => {
  const path = 'crates/orca-lite-core/src/codex_steer.rs'
  expect(edited(path, '"expectedTurnId":turn', '"expectedTurnId":"latest"')).toContain('every steer names the active Codex thread and turn')
  expect(edited(path, 'AccessMode::Edit => "workspace-write",', 'AccessMode::Edit => "danger-full-access",')).toContain("never switch off an agent's own permission checks")
})

describe('private data', () => {
  it.each([
    ['private key', '-----BEGIN OPENSSH PRIVATE KEY-----'],
    ['cloud key', `AKIA${'A'.repeat(16)}`],
    ['service token', `ghp_${'a'.repeat(36)}`],
    ['service token', `xoxb-${'1'.repeat(12)}`],
    ['home folder', 'const home = "/Users/someone/projects"'],
    ["the original app's data", 'let dir = home.join(".orca");'],
    ["the original app's data", '~/.orca/bots'],
    ["the original app's data", 'Library/Application Support/orca/x'],
    ['external host', 'https://us.i.posthog.com/e'],
    ['external host', 'wss://relay.example.net']
  ])('finds a %s', (what, text) => expect(after('src/renderer/src/a.txt', text)).toContain(what))

  it('accepts the data folder of this app and local addresses', () => {
    expect(after('src/a.txt', '~/.orca-lite http://localhost:5183 https://example.com')).toBe('')
  })
  it('finds packages from another registry', () => {
    expect(edited('package-lock.json', 'https://registry.npmjs.org/', 'https://evil.test/')).toContain('installs from')
  })
})

it('keeps agent and generated files out', () => {
  for (const path of ['SOUL.md', 'src-tauri/fixtures/MEMORY.md', 'CLAUDE.md', 'a/bot.json', 'docs/AGENTS.md']) {
    expect(after(path, '')).toContain(`${path}: agent files are not tracked`)
  }
  expect(after('target/debug/x', '')).toContain('generated files')
  expect(after('scripts/__pycache__/a.pyc', null)).toContain('generated files')
  expect(after('AGENTS.md', 'changed')).toContain('AGENTS.md: was changed')
  expect(check(new Map([...repo].filter(([path]) => path !== 'package-lock.json'))).join()).toContain('package-lock.json: is missing')
})

it('keeps the window as locked down as it is', () => {
  const capability = 'src-tauri/capabilities/default.json'
  expect(edited(capability, '"core:event:allow-listen"', '"core:event:allow-listen", "shell:allow-execute"')).toContain('grants "shell:allow-execute"')
  expect(edited(capability, '"main", "sidecar"', '"main", "sidecar", "*"')).toContain('exactly the windows')
  expect(edited('src-tauri/tauri.conf.json', "frame-src 'none'", "frame-src 'self'")).toContain('content security policy')
  expect(edited('src-tauri/tauri.conf.json', "connect-src ipc:", 'connect-src https: ipc:')).toContain('content security policy')
  expect(edited('src-tauri/tauri.conf.json', 'com.seokminko.orca-lite', 'com.other')).toContain('its own identifier')
})

it('keeps the page usable on every system and its frames inert', () => {
  for (const code of ['if (event.metaKey) save()', '<b>⌘K</b>', 'kept on this Mac', 'Reveal in Finder']) {
    expect(after('src/renderer/src/components/a.tsx', code)).toContain('shortcut-platform')
  }
  expect(after('src/renderer/src/components/a.tsx', '<iframe srcDoc={html} />')).toContain('sandbox empty')
  expect(after('src/renderer/src/components/a.tsx', '<iframe sandbox="allow-scripts" srcDoc={html} />')).toContain('sandbox empty')
  expect(after('src/renderer/src/components/a.tsx', '<iframe title={t} sandbox="" srcDoc={html} />')).toBe('')
})

it('has one workflow and one Windows helper', () => {
  for (const path of ['.github/workflows/build-windows.yml', 'native/computer-use-windows/runtime.ps1']) {
    expect(repo.has(path)).toBe(true)
  }
  for (const path of [
    '.github/workflows/release.yml', '.github/workflows/build-windows.yaml', '.github/workflows/x/build-windows.yml',
    '.github/workflows/build-windows.yml.bak', '.github/actions/a/action.yml'
  ]) {
    expect(after(path, '')).toContain(`${path}: belongs to a removed feature`)
  }
  for (const path of ['native/computer-use-linux/runtime.ps1', 'native/computer-use-windows/runtime.ps1.exe', 'native/computer-use-windows/x/runtime.ps1']) {
    expect(after(path, null)).toContain(`${path}: unsupported computer helper`)
  }
})

it('ships the Windows helper of the original unchanged', () => {
  expect(after('native/computer-use-windows/runtime.ps1', '# rewritten')).toContain('differs from the original')
})

it('puts the same files in the Windows installer and the portable archive', () => {
  const config = 'src-tauri/tauri.windows.conf.json'
  const script = 'scripts/build-release-windows.ps1'
  const message = 'do not bundle the same files'
  expect(edited(config, '"../resources/builtin-skills/": "builtin-skills/"', '"../resources/": "builtin-skills/"')).toContain(message)
  expect(edited(script, "'orca-lite.exe', 'orca-lite-daemon.exe'", "'orca-lite.exe'")).toContain(message)
  expect(edited(script, "'resources/builtin-skills'", "'resources/skills'")).toContain(message)
})

it('starts npm programs from a script without their PowerShell wrapper', () => {
  const script = 'scripts/build-release-windows.ps1'
  expect(edited(script, "'npx.cmd'", "'npx'")).toContain('npx.cmd')
  expect(edited(script, "'npx.cmd'", "'npm'")).toContain('npx.cmd')
})

it('makes every path absolute the same way', () => {
  for (const code of ['fs::canonicalize(&path)', 'path.canonicalize()', 'p.and_then(std::fs::canonicalize)', 'dir.map(Path::canonicalize)']) {
    for (const path of ['crates/orca-lite-core/src/x.rs', 'crates/orca-lite-cli/tests/x.rs', 'src-tauri/src/x.rs']) {
      expect(after(path, code)).toContain('platform::canonicalize')
    }
  }
  for (const code of ['crate::platform::canonicalize(&path)', 'roots.map(orca_lite_core::platform::canonicalize)']) {
    expect(after('crates/orca-lite-core/src/x.rs', code)).toBe('')
  }
})

it('names only tests that exist in the README', () => {
  expect(edited('README.md', '`four_layers_and_scoped_assets`', '`four_layers_of_assets`')).toContain('names the test "four_layers_of_assets"')
})

describe('the Windows settings', () => {
  const path = 'src-tauri/tauri.windows.conf.json'
  const having = (extra) => after(path, JSON.stringify({ ...JSON.parse(repo.get(path)), ...extra }))
  it('may repeat what they inherit', () => {
    const { identifier, app } = JSON.parse(repo.get('src-tauri/tauri.conf.json'))
    expect(having({ identifier, app })).toBe('')
  })
  it.each([
    ['another identifier', { identifier: 'com.other' }, 'its own identifier'],
    ['a removed identifier', { identifier: null }, 'its own identifier'],
    ['a weaker policy', { app: { security: { csp: "default-src 'self' https:; script-src 'self';" } } }, 'content security policy'],
    ['a removed policy', { app: { security: { csp: null } } }, 'content security policy'],
    ['no security settings', { app: { security: null } }, 'content security policy'],
    ['a second policy', { app: { security: { devCsp: '*' } } }, 'inherit the window and security settings'],
    ['a global API', { app: { withGlobalTauri: true } }, 'inherit the window and security settings'],
    ['an updater plugin', { plugins: { updater: { endpoints: [] } } }, 'has an updater'],
    ['updater files', { bundle: { createUpdaterArtifacts: true } }, 'has an updater']
  ])('reject %s', (_what, extra, why) => expect(having(extra)).toContain(why))
  it('exist, and no other system has its own', () => {
    expect(check(new Map([...repo].filter(([name]) => name !== path))).join()).toContain(`${path}: is missing`)
    expect(after('src-tauri/tauri.macos.conf.json', '{}')).toContain('only Windows has settings of its own')
    expect(after('src-tauri/Tauri.windows.toml', '')).toContain('only Windows has settings of its own')
  })
})

describe('defects fixed once', () => {
  const pane = 'src/renderer/src/components/git/GitPane.tsx'
  it('a button whose command is gone, and a command without a button', () => {
    expect(edited(pane, "'git_commit'", "'git_push'")).toMatch(/calls "git_push"[\s\S]*offers "git_commit"/)
  })
  it('a declared font nobody names', () => {
    const terminal = 'src/renderer/src/components/terminal/TerminalPane.tsx'
    expect(edited(terminal, 'Orca Nerd Font Symbols', 'Symbols Nerd Font Mono')).toContain('never uses its font')
  })
  it.each([
    ['src/renderer/src/assets/a.css', 'x { --app-layout-modal-blur: 2px }', 'blurred'],
    ['src-tauri/src/a.rs', 'run(repo, &["branch", "-D", name])', 'unmerged'],
    ['src-tauri/src/a.rs', '"--dangerously-skip-permissions"', 'permission checks'],
    ['src-tauri/src/a.rs', 'RegexBuilder::new(query).build()', 'multi_line'],
    ['src/renderer/src/a.ts', 'Map.groupBy(files, key)', 'Safari'],
    ['src/renderer/src/a.ts', 'window.fetch (url)', 'never talks to a network'],
    ['crates/orca-lite-core/src/setup.rs', 'std::net::TcpStream', 'network'],
    ['native/orca-sidecar/src/main.rs', 'std::net::UdpSocket', 'network'],
    ['native/computer-use-linux/main.swift', 'import Foundation', 'unsupported computer'],
    ['native/computer-use-windows/main.rs', 'fn main() {}', 'unsupported computer'],
    ['src-tauri/src/a.rs', 'Command::new("cmd").args(["/C", "start", "", url])', 'ShellExecuteW'],
    ['crates/orca-lite-core/src/a.rs', 'Command::new("cmd.exe").raw_arg(format!("/c start {url}"))', 'ShellExecuteW'],
    ['native/computer-use-macos/Sources/a.swift', 'let a = "com.github.Electron"', 'only the programs'],
    ['src/renderer/src/App.tsx', 'local.inspect(server)', 'inspector'],
    ['src/renderer/src/view.ts', 'new EventSource (url)', 'never talks to a network'],
    ['src/renderer/src/hook.ts', 'new WebSocket (endpoint)', 'never talks to a network'],
    ['native/computer-use-macos/Sources/a.swift', 'let secret = "ghp_' + 'a'.repeat(36) + '"', 'service token'],
    ['native/computer-use-macos/Sources/a.swift', 'let path = "~/.orca"', 'original app'],
    ['native/orca-sidecar/src/filter.rs', 'RegexBuilder::new(query).build()', 'multi_line'],
    ['crates/orca-lite-core/src/automations.rs', 'skills::inspect_mcp_server(cfg, db, root, name)', 'inspector'],
    ['src-tauri/src/bootstrap.rs', 'mcp_http::inspect(server)', 'inspector'],
    ['src/renderer/src/a.ts', "fetch('/x')", 'never talks to a network'],
    ['src-tauri/src/a.rs', 'std::net::TcpStream::connect(x)', 'never talks to a network'],
    ['crates/orca-lite-daemon/src/a.rs', 'TcpListener::bind(x)', 'never talks to a network'],
    ['crates/orca-lite-cli/src/a.rs', '"--dangerously-skip-permissions"', 'permission checks'],
    ['crates/orca-lite-daemon/src/a.rs', 'unsafe { libc::umask(0o177) }', 'whole process'],
    ['native/computer-use-macos/Sources/a.swift', 'let id = "com.stablyai.orca"', 'only the programs of this app'],
    ['native/orca-sidecar/Cargo.toml', '[profile.release]\nlto = true', 'root Cargo.toml']
  ])('in %s: %s', (path, text, why) => expect(after(path, text)).toContain(why))
})

it.each([
  ['src/renderer/src/lib/textHighlight.ts', 'hay.text.indexOf(needle)', 'hay.text.search(new RegExp(needle))', 'never a pattern'],
  ['src/renderer/src/lib/textHighlight.ts', 'hay.text.indexOf(needle)', 'hay.text.search(needle)', 'never a pattern'],
  ['src/renderer/src/components/chat/Marked.tsx', 'export', 'const x = { dangerouslySetInnerHTML: 1 }\nexport', 'never markup'],
  ['src/renderer/src/assets/main.css', 'overflow-wrap: anywhere;', 'overflow-wrap: break-word;', 'scrolls sideways'],
  ['src/renderer/src/assets/main.css', '[data-shell-card] .grid > *', '.grid > *', 'scrolls sideways'],
  ['src/renderer/src/assets/markdown-preview.css', '  max-width: 100%;\n  overflow-x: auto;', '  overflow-x: auto;', 'scrolls sideways'],
  ['src/renderer/src/components/chat/Markdown.tsx', '<div className="max-w-full overflow-x-auto"><table>', '<div><table>', 'scrolls sideways'],
  ['src/renderer/src/components/chat/ChatRail.tsx', "import { IconButton }", "import ChatNavigator from './ChatNavigator'\nimport { IconButton }", 'load when they are opened']
])('keeps searches literal, the shell as wide as the window and the rail lazy: %s', (path, from, to, why) => {
  expect(edited(path, from, to)).toContain(why)
})

it('colors Markdown code, quotes, links and tables in both themes', () => {
  const markdownCss = repo.get('src/renderer/src/assets/markdown-preview.css')
  const tokens = (selector) =>
    markdownCss.match(new RegExp(`(?:^|\\n)${selector} \\{([^}]*)`))?.[1]?.match(/--markdown-[a-z-]+(?=:)/g)
  const light = tokens('\\.markdown-body')
  expect(light).toHaveLength(8)
  expect(tokens('\\.dark \\.markdown-body')).toEqual(light)
  for (const token of light) {
    expect(markdownCss).toContain(`var(${token})`)
  }
})

it('isolates the inspector and blocks background probes', () => {
  expect(after('crates/orca-lite-core/src/other.rs','use ureq::Agent;')).toContain('network')
  expect(after('crates/orca-lite-daemon/src/scheduler.rs','inspect_mcp_server();')).toContain('inspector')
  expect(after('crates/orca-lite-core/src/mcp_http.rs','use ureq::Agent;')).not.toContain('network')
})

it('blocks startup inspector calls and automatic permission escalation', () => {
  expect(after('src/renderer/src/main.tsx', "invoke('inspect_mcp_server')")).toContain('inspector')
  expect(after('crates/orca-lite-core/src/agents.rs', 'arg("--mode=auto")')).toContain('permission checks')
  expect(after('src-tauri/src/main.rs', 'mcp_http :: inspect(&server)')).toContain('inspector')
})

it('rejects a read-only literal in the review chat request', () => {
  const path = 'src/renderer/src/components/git/Review.tsx'
  expect(after(path, "call('thread_create', { mode: 'read' })")).toContain('use the selected review chat mode')
})

describe('phase 5', () => {
  const core = 'crates/orca-lite-core/src/'
  const components = 'src/renderer/src/components/'

  it('shows no text as markup', () => {
    for (const code of ['<b dangerouslySetInnerHTML={{ __html: line }} />', 'node.innerHTML = line', 'node.outerHTML = line', "node.insertAdjacentHTML('beforeend', line)"]) {
      expect(after('src/renderer/src/lib/a.tsx', code)).toContain('never markup')
    }
    expect(after('src/renderer/src/lib/a.tsx', '<span>{line}</span>')).toBe('')
  })

  it('takes a status line command from no repository file', () => {
    expect(edited(`${core}orca_yaml.rs`, 'use ', '// statusLine\nuse ')).toContain('must not bring a status line')
    for (const path of [`${core}orca_yaml.rs`, `${core}skills.rs`, `${core}worktrees.rs`, 'src-tauri/src/setup.rs', 'native/orca-sidecar/src/main.rs']) {
      expect(after(path, 'let line = yaml["status_line"].as_str();')).toContain('must not bring a status line')
    }
    expect(after('crates/orca-lite-cli/src/a.rs', 'statusline::command(cfg, db)')).toBe('')
  })

  it('keeps secrets out of bot.json', () => {
    const path = `${core}bots.rs`
    for (const field of ['env', 'headers', 'token', 'access_token', 'secret', 'client_secrets', 'api_key', 'apiKey', 'authorization']) {
      expect(edited(path, 'pub inherit: bool,', `pub inherit: bool,\n    pub ${field}: Option<String>,`)).toContain(`McpPolicy would keep "${field}"`)
    }
    expect(edited(path, 'pub enabled: Option<bool>,', '#[serde(rename = "env")]\n    pub enabled: Option<bool>,')).toContain('McpRule would keep "env"')
    expect(edited(path, 'pub agent_id: String,', 'pub agent_id: String,\n    pub token: String,')).toContain('BotMeta would keep "token"')
    expect(edited(path, 'pub struct McpRule', 'pub struct BotMcpServer {\n    pub env: String,\n}\npub struct McpRule')).toContain('BotMcpServer would keep "env"')
    expect(after(path, repo.get(path).replace(/default, deny_unknown_fields\)\]\npub struct McpRule/, 'default)]\npub struct McpRule'))).toContain('McpRule must refuse unknown fields')
    expect(after(path, repo.get(path).replaceAll('McpPolicy', 'Servers'))).toContain('no struct McpPolicy')
    // A comment and a harmless field are fine.
    expect(edited(path, 'pub inherit: bool,', '/// Never a token.\n    pub inherit: bool,\n    pub environment_name: bool,')).toBe('')
  })

  it.each([
    ['storage.rs', ", 'skills:bot:' || ?1", '', 'skill switches'],
    ['context.rs', 'resumed: Resumed { prompt: message.to_owned()', 'resumed: Resumed { prompt: format!("{message}{}", history(messages))', 'only what changed'],
    ['context.rs', 'known.get(name) != documents.get(name)', 'true', 'only what changed'],
    ['context.rs', 'let prompt = if changes.is_empty() {\n        message.to_owned()', 'let prompt = if changes.is_empty() {\n        format!("{message}{}", history(messages))', 'only what changed'],
    ['context.rs', 'let prompt = if changes.is_empty() {\n        message.to_owned()', 'let prompt = if changes.is_empty() {\n        bots::prompt(bot, items, "", &[], message)', 'only what changed'],
    ['agents.rs', 'self.resumed.as_ref().filter(|_| session.is_some())', 'self.resumed.as_ref()', 'only what changed'],
    ['statusline.rs', 'sha256.is_some() && db.setting(APPROVED)?.as_ref().and_then(Value::as_str) == sha256.as_deref()', 'sha256.is_some()', 'approved one'],
    ['statusline.rs', 'state(db)?.sha256.as_deref() != Some(sha256)', 'sha256.is_empty()', 'approved one'],
    ['statusline.rs', 'if !state.approved {', 'if false {', 'approved one'],
    ['statusline.rs', 'before.kill();', 'drop(before);', 'leaves no process'],
    ['statusline.rs', 'tree.kill();\n    child.wait()', 'child.wait()', 'leaves no process'],
    ['statusline.rs', 'tree.kill();\n    child.wait()', '// tree.kill();\n    child.wait()', 'leaves no process'],
    ['statusline.rs', 'finish(&mut child, &tree)?', 'child.wait().unwrap()', 'leaves no process'],
    ['statusline.rs', 'lock(&self.current).take() {\n            tree.kill();', 'lock(&self.current).take() {\n            drop(tree);', 'leaves no process']
  ])('in %s', (file, from, to, why) => expect(edited(core + file, from, to)).toContain(why))

  it("shows a bot the skills of the bot's workspace", () => {
    const own = "a bot's skills come from its own workspace"
    expect(edited(`${components}skills/SkillsPage.tsx`, "skillContext('bot', scope.slice(4))", "skillContext('worktree', workspace)")).toContain(own)
    expect(edited(`${components}chat/ChatPane.tsx`, 'context: skillContext(kind, scope)', 'context: { workspace: scope }')).toContain(own)
    expect(edited('src/renderer/src/lib/local.ts', '{ bot: scope }', '{ workspace: scope }')).toContain(own)
    expect(edited('src-tauri/src/commands.rs', 'bots::workspace(config, db, slug).map(Some)', 'Ok(open)')).toContain(own)
    expect(edited('src-tauri/src/commands.rs', 'skill_root(&app.config, &app.db, open, bot.as_deref())?', 'open')).toContain(own)
  })
})

describe('interrupted work', () => {
  const core = 'crates/orca-lite-core/src/'
  const daemon = 'crates/orca-lite-daemon/src/'
  const cli = 'crates/orca-lite-cli/src/main.rs'
  const byItself = 'interrupted work resumes only when the user asks'

  it.each([
    [`${daemon}lib.rs`, 'let token = random_hex(32);', 'for work in db.interruptions()? { daemon.resume(work.id)?; }\n    let token = random_hex(32);'],
    [`${daemon}lib.rs`, 'outbox::drain_due(self);', 'let _ = self.resume(1);\n            outbox::drain_due(self);'],
    [`${daemon}scheduler.rs`, 'daemon.submit(json!({"bot"', 'daemon.submit(json!({"resume":1,"bot"'],
    [`${daemon}outbox.rs`, 'if daemon.is_stopping() {', 'let _ = daemon\n        .resume(1);\n    if daemon.is_stopping() {'],
    [`${daemon}agent_jobs.rs`, 'impl Daemon {', 'fn retry(db: &Db) { db.resumption(1); }\nimpl Daemon {'],
    ['src-tauri/src/lib.rs', 'quit_on_signal(app.handle().clone());', 'core.ptys.resume_worker(1)?;\n            quit_on_signal(app.handle().clone());'],
    ['src-tauri/src/pty.rs', '// Its replies ended with it.', 'client.call("interrupted_resume", json!({}));'],
    [`${core}storage.rs`, 'self.begin_owned_turn(thread_id, prompt, None, Origin::New)', 'self.begin_owned_turn(thread_id, prompt, None, Origin::Resume(1))'],
    ['src/renderer/src/App.tsx', '  useInterrupted()', '  useInterrupted()\n  useEffect(() => void resumeWork(1), [])'],
    ['src/renderer/src/lib/interrupted.ts', '    void load()\n', '    void load().then(() => resumeWork(1))\n'],
    ['src/renderer/src/lib/interrupted.ts', '    void load()\n', "    void call('interrupted_resume', { id: 1 })\n"],
    ['src/renderer/src/components/shell/Interrupted.tsx', '  if (works.length === 0) {', '  works.forEach((work) => void resumeWork(work.id))\n  if (works.length === 0) {']
  ])('never resumes by itself in %s', (path, from, to) => expect(edited(path, from, to)).toContain(`${path}: ${byItself}`))

  it('lets a click, a command and a comment name it', () => {
    expect(edited('src/renderer/src/components/shell/Interrupted.tsx', '  if (works.length === 0) {', '  const extra = <button onClick={() => void resumeWork(work.id)} />\n  if (works.length === 0) {')).toBe('')
    expect(edited(`${daemon}scheduler.rs`, 'const RUN_LIMIT', '// Never calls daemon.resume(id).\nconst RUN_LIMIT')).toBe('')
  })

  it.each([
    [`${core}statusline.rs`, 'if config.map(StatusLine::sha256) != state(db).ok().and_then(|before| before.sha256) {', 'if config.is_none() {', 'approved again'],
    [`${core}statusline.rs`, '        db.set_setting(APPROVED, &Value::Null)?;\n    }\n    db.set_setting(SETTING', '    }\n    db.set_setting(SETTING', 'approved again'],
    [`${core}interrupted.rs`, "AND thread_id=?2 AND state='interrupted'", 'AND thread_id=?2', 'at most once'],
    [`${core}interrupted.rs`, 'if taken == 1 { Ok(()) }', 'if taken <= 1 { Ok(()) }', 'at most once'],
    [`${core}interrupted.rs`, 'if work.state != "interrupted" {', 'if work.state == "dismissed" {', 'at most once'],
    [`${core}storage.rs`, '        take_origin(&tx, thread_id, origin)?;\n', '', 'at most once'],
    [`${core}interrupted.rs`, "SET state='dismissed',decided_at=?2 WHERE message_id=?1 AND state='interrupted'", "SET state='dismissed',decided_at=?2 WHERE message_id=?1", 'never offered again'],
    [`${core}interrupted.rs`, "i.state='interrupted' AND ?1=0", "i.state!='resumed' AND ?1=0", 'never offered again'],
    [`${core}interrupted.rs`, '(Some(instance), _) => self.instance_alive(&instance)', '(Some(_), _) => false', 'never that of a live daemon'],
    [`${core}interrupted.rs`, 'if !alive && self.interrupt_message', 'if self.interrupt_message', 'never that of a live daemon'],
    [`${core}interrupted.rs`, 'Ok(free) => free.is_none()', 'Ok(_) => false', 'never that of a live daemon'],
    [`${core}interrupted.rs`, "SET status='interrupted' WHERE id=?1 AND status='running'", "SET status='interrupted' WHERE id=?1", 'never that of a live daemon'],
    [`${daemon}lib.rs`, 'db.claim_instance("daemon")?', 'String::new()', 'never that of a live daemon'],
    ['src-tauri/src/lib.rs', 'db.claim_instance("app")?', 'String::new()', 'never that of a live daemon'],
    [`${core}storage.rs`, "WHERE id = ?1 AND status = 'running'", 'WHERE id = ?1', 'must not overwrite'],
    [`${core}agents.rs`, 'run.db.interrupt_message(run.message_id, interrupted::Reason::Shutdown)', 'Ok::<_, String>(false)', 'before it kills'],
    [`${core}config.rs`, '"ORCA_LITE_AGENT"', '"ORCA_LITE_ROBOT"', 'carries ORCA_LITE_AGENT'],
    [`${core}agents.rs`, '.env(AGENT_ENV, "1")', '', 'carries ORCA_LITE_AGENT'],
    [`${core}opencode.rs`, 'Some("127.0.0.1") && ', 'parsed.host_str() && ', 'on this computer'],
    [`${core}opencode.rs`, '.max_redirects(0)', '', 'on this computer'],
    [`${core}agents.rs`, '.envs(self.extra_env.clone())\n            .env("ORCA_LITE_ACCESS_MODE", self.access.as_str())\n            .env(AGENT_ENV, "1")', '.env(AGENT_ENV, "1")\n            .envs(self.extra_env.clone())', 'set last'],
    [`${core}orca_yaml.rs`, '.env(crate::config::AGENT_ENV, "1")', '', 'carries ORCA_LITE_AGENT'],
    [`${core}statusline.rs`, '.env(AGENT_ENV, "1")', '', 'carries ORCA_LITE_AGENT'],
    [`${core}mcp_http.rs`, '.env(crate::config::AGENT_ENV, "1")', '', 'carries ORCA_LITE_AGENT'],
    [`${daemon}scheduler.rs`, '.env(AGENT_ENV, "1")', '', 'carries ORCA_LITE_AGENT'],
    [cli, '["ORCA_LITE_SENDER", AGENT_ENV]', '["ORCA_LITE_SENDER"]', 'never an agent'],
    [cli, '["ORCA_LITE_SENDER", AGENT_ENV]', '[AGENT_ENV]', 'never an agent'],
    [cli, 'only_the_user("approve a status line")?;', '', 'never an agent'],
    [cli, 'only_the_user("resume or dismiss interrupted work")?;', '', 'never an agent'],
    [cli, '"resume" | "dismiss") {', '"resume") {', 'never an agent'],
    [`${core}interrupted.rs`, "AND (chat IS NULL OR chat IN ('new',?1))", '', 'only the mail of its own chat'],
    [`${core}interrupted.rs`, "recipient),recipient) IN", "recipient),recipient) NOT IN", 'only the mail of its own chat'],
    [`${core}agents.rs`, 'if self.session.is_some() || attempt.session.is_some() {', 'if self.session.is_some() {', 'outlives no fallback'],
    [`${core}interrupted.rs`, 'assert_eq!(app.claim_instance("app").unwrap(), mine);', 'assert_eq!(app.claim_instance("app").unwrap(), mine);\n        drop(daemon);', 'only_work_of_ended_instances_is_interrupted ends an instance inside'],
    ['src/renderer/src/test-fixture.tsx', '  toast.dismiss()\n', '', 'shows up in the next']
  ])('in %s', (path, from, to, why) => expect(edited(path, from, to)).toContain(why))
})

describe('phase 5.6', () => {
  const core = 'crates/orca-lite-core/src/'
  const host = 'native/orca-terminal-host/src/'
  const page = 'src/renderer/src/'
  const agents = `${core}agents.rs`
  const noChild = 'reach no child'
  const noDefault = 'never a default'

  it.each([
    [`${core}child_env.rs`, 'key.eq_ignore_ascii_case("PWD") || ', '', noChild],
    [`${core}child_env.rs`, 'key.eq_ignore_ascii_case("OLDPWD")', 'key == "OLDPWD"', noChild],
    [`${core}child_env.rs`, '            || is_stale_dir(k)\n', '', noChild],
    [`${core}computer_use_windows.rs`, 'crate::child_env::drop_stale_dirs(command);', '', noChild],
    [`${core}daemon_proto.rs`, 'crate::child_env::drop_stale_dirs(&mut command);', '', 'starts a program with our own environment'],
    [`${core}git.rs`, 'crate::child_env::drop_stale_dirs(command.as_std_mut());', '', 'starts a program with our own environment'],
    [`${core}orca_yaml.rs`, 'crate::child_env::drop_stale_dirs(&mut git);', '', 'starts a program with our own environment'],
    [`${core}statusline.rs`, '.env_clear()', '', 'starts a program with our own environment'],
    [`${core}mcp_http.rs`, '.env_clear()', '', 'starts a program with our own environment'],
    [`${core}mcp_http.rs`, '.envs(env.vars())', '.envs(std::env::vars())', 'pass ChildEnv::vars'],
    ['crates/orca-lite-daemon/src/scheduler.rs', '.env_clear()', '', 'starts a program with our own environment'],
    ['src-tauri/src/commands.rs', 'child_env::drop_stale_dirs(&mut open);', '', 'starts a program with our own environment'],
    [`${host}lib.rs`, 'key.eq_ignore_ascii_case("OLDPWD")', 'key == "OLDPWD"', noChild],
    [`${host}unix_pty.rs`, 'pairs.retain(|(k, _)| !crate::is_stale_dir(k));', '', noChild],
    [`${host}windows_conpty.rs`, '!crate::is_stale_dir(k) && ', '', noChild]
  ])('keeps the folder of our parent from every child in %s', (path, from, to, why) => expect(edited(path, from, to)).toContain(why))

  it('lets a new program start with a filtered environment only', () => {
    const start = (more) => `pub fn run() {\n    let mut command = Command::new("x");\n    ${more}\n    command.spawn();\n}\n`
    for (const path of [`${core}x.rs`, 'crates/orca-lite-cli/src/x.rs', `${host}x.rs`, 'src-tauri/src/x.rs']) {
      expect(after(path, start(''))).toContain('starts a program with our own environment')
      expect(after(path, start('// drop_stale_dirs(&mut command);'))).toContain('starts a program with our own environment')
      expect(after(path, start('crate::child_env::drop_stale_dirs(&mut command);'))).toBe('')
      expect(after(path, start('command.env_clear().envs(env.vars());'))).toBe('')
      expect(after(path, `#[cfg(test)]\nmod tests {\n    ${start('')}}\n`)).toBe('')
    }
  })

  it.each([
    [agents, 'BuiltIn { id: "opencode"', 'BuiltIn { id: "open-code"', 'BUILT_IN lost the agent "opencode"'],
    [agents, '    BuiltIn { id: "codex"', '    BuiltIn { id: "aider", name: "Aider", programs: &["aider"], kind: Kind::Aider },\n    BuiltIn { id: "codex"', 'does not say what "aider" supports'],
    [agents, 'if built_in(id).is_some() || ', 'if ', 'exactly the agents of BUILT_IN'],
    ['src-tauri/src/commands.rs', 'agents::known(&self.db, id)', 'matches!(id, "claude" | "codex").then_some(()).ok_or("Unknown agent".into())', 'exactly the agents of BUILT_IN'],
    [`${core}skills.rs`, '"opencode" => McpSupport', '"open" => McpSupport', 'does not say what "opencode" supports'],
    [`${core}skills.rs`, '"antigravity" | "agy" | "gemini" =>', '"antigravity" | "agy" =>', 'does not say what "gemini" supports'],
    [`${page}components/chat/AgentPicker.tsx`, "'antigravity', 'opencode']", "'antigravity']", 'disagrees with asks_natively about "opencode"'],
    [agents, 'Kind::Gemini | Kind::Custom)\n}', 'Kind::Custom)\n}', 'disagrees with asks_natively about "gemini"'],
    ['docs/access-modes.md', '| `opencode` |', '| OpenCode |', 'what full access means for "opencode"']
  ])('knows each built-in agent in every layer: %s', (path, from, to, why) => expect(edited(path, from, to)).toContain(why))

  it.each([
    [`${core}bots.rs`, 'fn read_mode() -> String {\n    "read".into()', 'fn read_mode() -> String {\n    "full".into()'],
    [`${core}operations.rs`, 'mode: p["mode"].as_str().unwrap_or("read")', 'mode: p["mode"].as_str().unwrap_or("full")'],
    [`${core}orchestration.rs`, 'p["mode"].as_str().unwrap_or("edit")', 'p["mode"].as_str().unwrap_or("full")'],
    ['crates/orca-lite-daemon/src/agent_jobs.rs', 'unwrap_or("edit")', 'unwrap_or("full")'],
    [`${core}access.rs`, 'if approved && self == Self::Ask { Self::Edit }', 'if approved { Self::Full }'],
    [`${core}access.rs`, '    Read,\n', '    Read,\n    #[default]\n    Full,\n'],
    ['crates/orca-lite-cli/src/main.rs', 'only_the_user("give full access")?;', ''],
    ['crates/orca-lite-cli/src/main.rs', '"bot" | "orchestration" | "orchestrate") && args', '"bot") && args'],
    [`${page}store/app-store.ts`, "['read', 'ask', 'edit'] as const", "['read', 'ask', 'edit', 'full'] as const"],
    [`${page}store/app-store.ts`, "mode: 'read'", "mode: 'full'"],
    [`${page}components/settings/SettingsPage.tsx`, 'offerFull={false} ', ''],
    [`${page}components/chat/ChatPane.tsx`, "updateSettings(next.mode === 'full' ? { agentId: next.agentId } : next)", 'updateSettings(next)'],
    [`${page}components/chat/AgentPicker.tsx`, "(mode === 'full' ? setAsking(true) : onChange(mode))", 'onChange(mode)'],
    [`${page}components/git/Review.tsx`, "useState<AccessMode>('ask')", "useState<AccessMode>('full')"],
    [`${page}components/bots/Orchestration.tsx`, "useState<AccessMode>('read')", "useState<AccessMode>('full')"]
  ])('never makes full access a default: %s', (path, from, to) => expect(edited(path, from, to)).toContain(noDefault))

  it.each([
    [agents, 'Kind::Claude => strings(&["--resume", id, "--strict-mcp-config"])', 'Kind::Claude => strings(&["--dangerously-skip-permissions"])', 'permission checks'],
    [`${core}fallback.rs`, 'use ', '// x\nconst FLAG: &str = "bypassPermissions";\nuse ', 'permission checks'],
    [agents, 'Kind::Gemini if full => full_access(kind)', 'Kind::Gemini if can_edit => full_access(kind)', 'only full access'],
    [agents, 'let (full, can_edit) = (access == AccessMode::Full, access.can_edit());', 'let (full, can_edit) = (access.can_edit(), access.can_edit());', 'only full access'],
    [agents, '    if access == AccessMode::Full {\n        let mut args = match kind {', '    if edit {\n        let mut args = match kind {', 'only full access'],
    [agents, '&["--dangerously-bypass-approvals-and-sandbox"]', '&["--dangerously-bypass-approvals-and-sandbox", "--sandbox", "read-only"]', 'stands alone'],
    [agents, 'let mut args = strings(&["exec", "--json", "--skip-git-repo-check"]);', 'let mut args = strings(&["exec", "--json", "--skip-git-repo-check", "--sandbox", "workspace-write"]);', 'together with --sandbox'],
    [agents, 'Kind::Codex => strings(&["resume", id]),', 'Kind::Codex => strings(&["resume", id, "-a", "never"]),', 'together with --sandbox'],
    [agents, 'db.record_access(message_id, access)', 'Ok::<(), String>(())', 'what its agent was allowed']
  ])('gives the bypass flags to full access alone: %s', (path, from, to, why) => expect(edited(path, from, to)).toContain(why))

  const locked = 'never write them'
  it.each([
    [agents, 'writes.into_iter().chain(locked).collect()', 'writes.into_iter().collect()', locked],
    [agents, 'writes.into_iter().chain(locked).collect()', 'locked.chain(writes).collect()', locked],
    [agents, 'map(|path| (path, deny()))', 'map(|path| (path, allow()))', locked],
    [agents, 'but_for(&skills.readable())', 'but_for(&[])', locked],
    [agents, '[Some(dir.clone()), inside(dir)]', '[Some(dir.clone()), None]', locked],
    [agents, '[format!("{dir}/*"), dir]', '[dir]', locked],
    [agents, '.chain(own).chain(shared)', '.chain(own)', locked],
    [agents, 'opencode_rules(self.access, false, &commands, mcp.0, &self.skill_folders())', 'opencode_rules(self.access, false, &commands, mcp.0, &SkillFolders::default())', locked],
    [agents, 'opencode_rules(self.access, false, &[], mcp.0, &self.skill_folders())', 'opencode_rules(self.access, false, &[], mcp.0, &SkillFolders::default())', locked],
    ['src-tauri/src/commands.rs', '{ &thread.mode }, &skills)', '{ &thread.mode }, &Default::default())', locked],
    [`${core}skills.rs`, 'if db.setting("sharedSkills")? == Some(json!(false)) {', 'if false {', 'neither listed nor readable'],
    [`${core}bots.rs`, '[SOUL, MEMORY, "memory", "skills"] {', '[SOUL, MEMORY, "memory", "skills", "bot.json"] {', 'ignores the bot.json'],
    [`${page}components/bots/Orchestration.tsx`, "action={mode === 'full' ? <FullAccessBadge /> : null}", '', 'when the copy gets full access'],
    [`${page}components/skills/SkillsPage.tsx`, 'Claude, Codex or OpenCode Workspace Edit', 'Claude or Codex Workspace Edit', 'does not name OpenCode'],
    [`${page}components/skills/SkillsPage.tsx`, 'Claude, Codex or OpenCode Workspace Edit', 'Claude or OpenCode Workspace Edit', 'does not name Codex'],
    [`${page}components/settings/SettingsPage.tsx`, 'Claude and OpenCode can run', 'Claude can run', 'does not name OpenCode'],
    [agents, 'matches!(kind, Kind::Claude | Kind::OpenCode)', 'matches!(kind, Kind::Claude | Kind::OpenCode | Kind::Codex)', 'does not name Codex']
  ])('keeps skills read-only for OpenCode and says who follows a permission: %s', (path, from, to, why) => expect(edited(path, from, to)).toContain(why))

  it('accepts other words around the same protection', () => {
    const says = [
      edited(agents, "    // Refusals last here too: whatever may be read as a skill must not be written.\n", ''),
      edited(`${page}components/skills/SkillsPage.tsx`, 'Claude, Codex or OpenCode Workspace Edit', 'OpenCode, Codex or Claude Workspace Edit'),
      edited(`${page}components/settings/SettingsPage.tsx`, 'Claude and OpenCode can run', 'OpenCode and Claude can run')
    ]
    expect(says).toEqual(['', '', ''])
  })
})

describe('sidecar packages', () => {
  const core = 'crates/orca-lite-core/src/'
  const cli = 'crates/orca-lite-cli/src/sidecar.rs'
  const watch = 'src-tauri/src/sidecar_watch.rs'
  it.each([
    [cli, '"install" | "uninstall"', '"uninstall"', 'never an agent'],
    [cli, ' || (command == "trust" && args.params.contains_key("approve"))', '', 'never an agent'],
    [cli, 'only_the_user("install, trust, change or run a sidecar")?;', '', 'never an agent'],
    [cli, 'if sidecar.needs_trust() {', 'if false {', 'never an agent'],
    [`${core}sidecars.rs`, 'let sha256 = tree_hash(&files);', 'let sha256 = digest(command);', 'hash of all its files'],
    [`${core}sidecars.rs`, 'Reason::Changed => Err(Failure::new("changed"', 'Reason::Changed => Ok(state), _ => Err(Failure::new("changed"', 'hash of all its files'],
    [`${core}sidecars.rs`, 'if !state.sidecar.enabled {', 'if false {', 'hash of all its files'],
    [`${core}sidecars.rs`, 'let action = state.sidecar.allowed_action(action)?;', 'let action = state.sidecar.actions.first().unwrap();', 'hash of all its files'],
    [`${core}sidecars.rs`, 'let state = approved(config, db, id)?;\n    if state.sidecar.mode', 'let state = approval(config, db, id)?;\n    if state.sidecar.mode', 'hash of all its files'],
    [`${core}sidecars.rs`, 'forget(config, db, id)?;\n    package::unpack', 'package::unpack', 'hash of all its files'],
    [`${core}sidecars.rs`, '.envs(child_vars(env, sidecar))', '.envs(env.vars())', 'carries ORCA_LITE_AGENT'],
    [`${core}sidecars.rs`, 'vars.retain(|(key, _)| BASE', 'drop(|(key, _)| BASE', 'approved by name'],
    [`${core}sidecar_package.rs`, 'safe_name(folder.unwrap_or(name))?;', '', 'gets past the checks'],
    [`${core}sidecar_package.rs`, '0o120_000 => return Err(', '0o130_000 => return Err(', 'gets past the checks'],
    [`${core}sidecar_package.rs`, 'if is_link(&path) {', 'if false {', 'gets past the checks'],
    [`${core}sidecar_package.rs`, 'budget.read(name, DeflateDecoder::new(data), room)?', 'inflate(data)?', 'gets past the checks'],
    [`${core}sidecar_panel.rs`, "connect-src 'none'", 'connect-src *', 'off every network'],
    [`${core}sidecar_panel.rs`, '{PANEL_POLICY}', '', 'off every network'],
    [watch, 'sidecars::enabled(config)', 'sidecars::all(config)', 'neither refreshed nor followed'],
    [watch, 'watcher.unwatch(&folder.join(id))', 'forget(id)', 'neither refreshed nor followed']
  ])('protects %s: %s', (path, from, to, why) => expect(edited(path, from, to)).toContain(why))

  it('never gives a frame the origin of the app', () => {
    expect(after('src/renderer/src/a.tsx', '<iframe sandbox="allow-scripts allow-same-origin" />')).toContain('lift its own sandbox')
  })
})
describe('Tier 2 panel boundary', () => {
  const root = 'src/renderer/src/components/sidecar/'
  const frame = root + 'SidecarPanelFrame.tsx'
  const good = '<iframe sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={documentHtml} />'
  it('permits exactly one local script frame', () => {
    const context = (repo.get(frame) ?? '').split('<iframe')[0]
    expect(after(frame, context + good)).not.toContain('panel iframe attributes')
    for (const bad of [
      good.replace('allow-scripts', 'allow-scripts allow-same-origin'),
      good.replace('allow-scripts', 'allow-scripts allow-popups'),
      good.replace('allow-scripts', 'allow-scripts allow-top-navigation'),
      good.replace('allow-scripts', 'allow-scripts allow-forms'),
      good.replace('allow-scripts', 'allow-scripts allow-modals'),
      good.replace('referrerPolicy="no-referrer"', 'referrerPolicy="origin"'),
      good.replace('srcDoc={documentHtml}', 'src="https://example.com"'),
      good.replace('srcDoc', 'src'),
      good.replace('srcDoc={documentHtml}', '{...props} srcDoc={documentHtml}'),
      good + good
    ]) expect(after(frame, context + bad)).toContain('panel iframe attributes')
    expect(after(root + 'Other.tsx', good)).toContain('sandbox empty')
    expect(after(root + 'Other.tsx', '<iframe sandbox="" src="https://example.com" />')).toContain('sandbox empty')
  })

  it('requires source, protocol and declared action checks in the bridge', () => {
    for (const [from, to] of [
      ['event.source !== iframeRef.current?.contentWindow', 'false'],
      ['request.protocol !== PANEL_PROTOCOL', 'false'],
      ['sidecar.permissions.actions.includes(id)', 'true'],
      ['case \'invokeAction\':', 'case \'shell\':'],
      ['const result = await runSidecarAction(sidecar, id)', 'const result = await call(method, params)']
    ]) expect(edited(frame, from, to)).toContain('panel bridge boundary')
  })

  it('requires one mounted active plugin in each surface', () => {
    for (const path of [root + 'SidecarDock.tsx', root + 'SidecarWindowApp.tsx']) {
      expect(edited(path, 'enabledSidecars(sidecars.data ?? [])', 'sidecars.data ?? []')).toContain('one enabled sidecar')
      expect(edited(path, '<SidecarContent key={', '<SidecarContent hidden key={')).toContain('one enabled sidecar')
    }
  })

  it('requires the package IPC handlers', () => {
    expect(edited('src-tauri/src/commands.rs', '        sidecar_panel,', '')).toContain('sidecar IPC handler')
  })
})

describe('sidecar window startup dependencies', () => {
  const root = 'src/renderer/src/components/'
  const window = root + 'sidecar/SidecarWindowApp.tsx'
  const content = root + 'sidecar/SidecarContent.tsx'
  const note = 'sidecar window eagerly loads'
  it('rejects a temporary sidecar backing size before docking', () => {
    const path = 'src-tauri/src/sidecar_window.rs'
    expect(after(path, repo.get(path).replace(/\.inner_size\([^\n]+/, '.inner_size(prefs.width, 600.0)'))).toContain('docked size')
  })
  it('allows type and deferred imports', () => {
    expect(after(content, repo.get(content) + "\nimport type { SidecarCards } from './SidecarCards'\nconst Cards = lazy(() => import('./SidecarCards'))\nvoid import('sonner')")).not.toContain(note)
  })
  it.each([
    ['src/renderer/src/main.tsx', "import './assets/main.css'"],
    [root + 'sidecar/SidecarCards.tsx', "import { Button } from '@/components/ui/button'"],
    [root + 'sidecar/SidecarCards.tsx', "import { cn } from '@/lib/class-names'"],
    [window, "import { FormDialog } from '../shell/common'"],
    [content, "import { ErrorNote } from '@/components/shell/common'"],
    [content, "import { SidecarCards } from './SidecarCards'"],
    [window, "export { SidecarPanelFrame } from './SidecarPanelFrame'"],
    [window, "import '@radix-ui/react-dialog'"],
    [window, "import { TooltipProvider } from '@radix-ui/react-tooltip'"],
    [content, "import { Tooltip } from '@/components/ui/tooltip'"],
    [window, "import '@floating-ui/dom'"],
    [content, "import { Toaster } from '@/components/ui/sonner'"],
    [window, "import { toast } from 'sonner'"],
    [content, "import { cn } from '@/lib/class-names'"]
  ])('rejects eager dependencies', (path, statement) => {
    expect(after(path, repo.get(path) + '\n' + statement)).toContain(note)
  })
  it('checks eager imports through another local module', () => {
    const helper = root + 'sidecar/FakeHelper.tsx'
    const files = new Map(repo).set(window, repo.get(window) + "\nimport './FakeHelper'")
      .set(helper, "export { FormDialog } from '../shell/common'")
    expect(check(files).join('\n')).toContain(note)
  })
})

it('rejects release checks from daemon or app startup', () => {
  for (const path of ['crates/orca-lite-daemon/src/scheduler.rs', 'src-tauri/src/lib.rs']) {
    expect(after(path, repo.get(path) + '\nfn startup() { orca_lite_core::update::check(None); }')).toContain('explicit user action')
  }
})

it('keeps the Windows pipe and ConPTY child owned even on setup failure', () => {
  expect(edited('native/orca-terminal-host/src/server.rs', 'let event = OwnedEvent::new()?;\n            let handle = {', 'let handle = {')).toContain('acquire the event before taking the pipe')
  expect(edited('native/orca-terminal-host/src/windows_conpty.rs', 'if job.is_none() {', 'if false {')).toContain('never resume an uncontained ConPTY child')
})

it('keeps login registration and automation approval user-only', () => {
  const core = 'crates/orca-lite-core/src/'
  expect(edited(core + 'autostart.rs', 'crate::require_user()?', '')).toContain('only the user changes login')
  expect(edited(core + 'automation.rs', 'crate::require_user()?;', '')).toContain('approval must bind')
  expect(edited('crates/orca-lite-daemon/src/scheduler.rs', '!automation.approved || ', '')).toContain('check trust and cancellation')
})

const phaseCore = 'crates/orca-lite-core/src/'
const renderer = 'src/renderer/src/'
it.each([
  [phaseCore + 'search.rs', 'term.replace', 'term.trim_matches'],
  [phaseCore + 'storage.rs', 'fn phase7_v1_backfill_and_sync', 'fn removed'],
  [phaseCore + 'orchestration/controls.rs', "status='abandoned',abandoned_at", "status='done',abandoned_at"],
  [phaseCore + 'orchestration/controls.rs', 'wake_pending=0,wake_claimed_at=NULL', 'wake_pending=1'],
  ['crates/orca-lite-daemon/src/jobs.rs', 'if cancelled() {', 'if false {'],
  [phaseCore + 'automation.rs', 'sha256.as_deref() != Some(hash)', 'false'],
  [phaseCore + 'autostart.rs', 'crate::require_user()?', '()'],
  [phaseCore + 'autostart.rs', 'Some(dir) => dir.to_path_buf()', 'Some(_) => default_dir()?'],
  [phaseCore + 'daemon_proto.rs', 'PROTOCOL: u32 = 1', 'PROTOCOL: u32 = 2'],
  [phaseCore + 'daemon-v1.json', '"pty_attach"', '"other"'],
  ['docs/DAEMON_API.md', '"pty_attach"', '"other"'],
  [renderer + 'App.tsx', 'CommandPalette = lazy', 'CommandPalette = eager'],
  [renderer + 'test-fixture.tsx', 'toast.dismiss()', 'void 0']
])('phase7 rejects contract drift in %s', (path, from, to) => {
  expect(edited(path, from, to)).toContain('Phase 7')
})

it.each([
  ['src-tauri/src/lib.rs', 'fn startup() { orca_lite_core::update::check(None); }'],
  [renderer + 'components/settings/SettingsPage.tsx', "useEffect(() => { call('update_check') }, [])"],
  [renderer + 'App.tsx', "setInterval(() => call('update_check'), 3000)"]
])('phase7 rejects automatic updates in %s', (path, code) => {
  expect(after(path, repo.get(path) + '\n' + code)).toContain('Phase 7')
})

it.each([
  [renderer + 'App.tsx', '!pending?.has(item.id)', 'true'],
  [renderer + 'lib/interrupted.ts', 'current === generation', 'true'],
  ['src-tauri/src/commands.rs', 'app.db.fenced_threads()?.contains(&thread)', 'false'],
  ['src-tauri/src/commands.rs', 'orca_lite_core::update::check(None)', 'update_check()'],
  [renderer + 'components/settings/SettingsPage.tsx', 'disabled={checking} onClick', 'disabled={checking} onLoad'],
  [phaseCore + 'update.rs', 'SeokMinKo/orca', 'other/repo'],
  [phaseCore + 'phase7.sql', 'CREATE TRIGGER search_items_update', 'DROP TRIGGER search_items_update'],
  [phaseCore + 'orchestration.rs', "status='running' AND NOT ?5", "status!='released' AND NOT ?5"],
  [phaseCore + 'automation.rs', 'crate::bots::valid_slug(s)', 'true'],
  ['crates/orca-lite-cli/src/main.rs', 'only_the_user("change daemon autostart")?', '()']
])('phase7 protects UI and user boundaries in %s', (path, from, to) => {
  expect(edited(path, from, to)).toContain('Phase 7')
})

it.each([
  ['src-tauri/src/lib.rs', 'fn startup() { commands::update_check(); }'],
  [renderer + 'components/settings/SettingsPage.tsx', "useEffect(() => call('daemon_autostart_set', { enabled: true }), [])"],
  [renderer + 'components/bots/Schedules.tsx', "useEffect(() => call('automation_approve', { id, sha256 }), [])"],
  [renderer + 'components/shell/Frame.tsx', "import { CommandPalette } from './CommandPalette'"]
])('phase7 rejects eager imports and ambient privileged calls in %s', (path, code) => {
  expect(after(path, repo.get(path) + '\n' + code)).toContain('Phase 7')
})

describe('phase 8', () => {
  const core = 'crates/orca-lite-core/src/'
  const cli = 'crates/orca-lite-cli/src/'
  const commands = 'src-tauri/src/commands.rs'
  const links = renderer + 'components/workspace/WorkspaceLinks.tsx'
  const page = renderer + 'components/workspace/WorkspacePage.tsx'
  const settings = renderer + 'components/settings/'
  const [waits, channel, veto, home, owner, quiet, asked, inside, hook, bounded, loop, notice, linked, login, busy] = [
    'cooling down is not started', 'only the error channel', 'stops the fallback', 'checked again at every launch', 'only the user changes accounts',
    'no secret, error output', 'only when the user asks', 'registered worktrees only', 'private copy of exactly', 'time limit and an output limit',
    'calls no hook', 'is a constant and its texts are data', 'watched too', 'only an entry of this app', 'waiting or running turn stays'
  ]
  const reach = 'can reach an account home on Windows'

  it.each([
    [core + 'agents.rs', 'if let Some((why, ms)) = cooling {', 'if let Some((why, ms)) = None::<(String, i64)> {', waits],
    [core + 'agents.rs', 'match crate::cooldown::active(', 'match crate::cooldown::ignored(', waits],
    [core + 'agents.rs', 'if value["is_error"] == true && value["parent_tool_use_id"].is_null() =>', '=>', channel],
    [core + 'agents.rs', 'if let Some(error) = envelope {', 'if let Some(error) = Some(value) {', channel],
    [core + 'agents.rs', '|| changed || denied) {', '|| denied) {', veto],
    [core + 'fallback/signals.rs', 'if self.blocked || matches!(exit,', 'if matches!(exit,', veto],
    [core + 'fallback/signals.rs', '.chain(&AUTH)', '', veto],
    [core + 'accounts.rs', 'let canonical = validate(agent, path)?;', 'let canonical = path.clone();', home],
    [core + 'accounts.rs', 'if platform::is_reparse(m.file_attributes()) {', 'if false {', reach],
    [core + 'accounts.rs', 'platform::check_account_owner(home)', 'Ok::<(), String>(())', reach],
    [core + 'accounts.rs', 'Account home must be private and owned by you: {e}"))?;', '{e}")).ok();', reach],
    [core + 'platform.rs', 'attributes & 0x400 != 0', 'attributes & 0x40 != 0', reach],
    [core + 'platform.rs', '&& !(owner == ADMINISTRATORS && default_owner == ADMINISTRATORS)', '&& owner != ADMINISTRATORS', reach],
    [core + 'platform.rs', '[user, SYSTEM, ADMINISTRATORS].contains', '[user, SYSTEM, ADMINISTRATORS, "S-1-5-32-545"].contains', reach],
    [core + 'platform.rs', 'ADMINISTRATORS: &str = "S-1-5-32-544"', 'ADMINISTRATORS: &str = "S-1-1-0"', reach],
    [core + 'platform.rs', 'Ace::Allow { sid, mask } => return', 'Ace::Allow { mask: 0x1200a9, .. } => {}\n            Ace::Allow { sid, mask } => return', reach],
    [core + 'platform.rs', 'Ace::Other(kind) => return Err(', 'Ace::Other(kind) => drop(', reach],
    [core + 'platform.rs', 'aces.ok_or("it has no access list, so everybody has access")?', 'aces.unwrap_or_default()', reach],
    [core + 'platform_windows.rs', 'kind => Ace::Other(kind),', '_ => Ace::Deny,', reach],
    [core + 'platform_windows.rs', '(!acl.is_null()).then_some(aces.as_slice())', 'Some(aces.as_slice())', reach],
    [core + 'platform_windows.rs', '&token_sid(me, TokenOwner)?', '"S-1-5-32-544"', reach],
    [core + 'child_env.rs', ' && key.eq_ignore_ascii_case("PSModulePath")', '', 'finds its own commands'],
    [core + 'child_env.rs', '&& !k.eq_ignore_ascii_case("CLAUDE_CONFIG_DIR")', '', home],
    [core + 'agents.rs', 'crate::child_env::apply_profile(&mut vars, &target.agent_id, profile)', 'crate::child_env::skip()', home],
    ['crates/orca-lite-daemon/src/terminals.rs', 'if supplied != profile.home(agent)? {', 'if false {', home],
    [commands, 'child_env::apply_profile(&mut env, &id, &profile)?;', '', home],
    [cli + 'main.rs', 'only_the_user("change agent accounts")?;', '', owner],
    [cli + 'main.rs', 'only_the_user("reset cooldowns")?;', '', owner],
    [cli + 'workspace.rs', '("hook", "add" | "remove" | "trust") => only_the_user', '("hook", "add" | "remove") => only_the_user', owner],
    [core + 'hooks.rs', 'if matches!(name, "add" | "remove" | "trust") {', 'if matches!(name, "add") {', owner],
    [core + 'events.rs', 'crate::require_user()?;', '', owner],
    [core + 'mcp_http.rs', '.stderr(Stdio::null());', '.stderr(Stdio::inherit());', quiet],
    [core + 'agents.rs', 'let names: Vec<&String> = server.env.keys().collect();\n                args.extend(["-c".into(), format!("{key}.env_vars={}", json!(names))]);', 'args.extend(["-c".into(), format!("{key}.env={}", json!(server.env))]);', quiet],
    [core + 'references.rs', '"github_pat_"]', ']', quiet],
    [core + 'references.rs', 'failed(plain(&run.stderr))', 'failed(run.stderr)', quiet],
    [core + 'file_request.rs', 'Workspaces::default().containing(db, &real).await?', 'Some(real.clone())', inside],
    [core + 'file_request.rs', 'if checked != target {', 'if false {', inside],
    [core + 'ports.rs', 'Some(workspaces.authorize(db, path).await?)', 'Some(path.into())', inside],
    [core + 'hooks.rs', 'json!([event, command, path, digest(&bytes)])', 'json!([event, path, digest(&bytes)])', hook],
    [core + 'hooks.rs', 'json!([event, command, path, digest(&bytes)])', 'json!([event, command, path])', hook],
    [core + 'hooks.rs', 'if check(&hook.event, &hook.command)?.sha256 != sha256 {', 'if false {', hook],
    [core + 'hooks.rs', 'Command::new(&copy)', 'Command::new(&now.path)', hook],
    [core + 'hooks.rs', 'file.write_all(&program.bytes)?;', 'fs::copy(&program.path, &copy)?;', hook],
    [core + 'hooks.rs', 'Duration::from_secs(30)', 'Duration::from_secs(30_000)', bounded],
    [core + 'statusline.rs', 'Output::read(child.stderr.take(), MAX_STDERR_BYTES)', 'Output::read(child.stderr.take(), usize::MAX)', bounded],
    [core + 'statusline.rs', 'started.elapsed() >= timeout;', 'false;', bounded],
    [core + 'hooks.rs', 'if from_hook || created', 'if created', loop],
    [core + 'hooks.rs', 'UPDATE events SET from_hook=1', 'UPDATE events SET from_hook=0', loop],
    [core + 'hooks.rs', '.env(HOOK_ENV, "1")', '', bounded],
    [core + 'storage.rs', 'if crate::hooks::in_hook() {', 'if false {', loop],
    [core + 'daemon_proto.rs', 'if crate::hooks::in_hook() {', 'if false {', loop],
    [core + 'events.rs', 'command.args(["--", head, body]);', 'command.args([head, body]);', notice],
    [core + 'events.rs', '"-Command", SCRIPT]', '"-Command", &SCRIPT.replace("X", body)]', notice],
    [core + 'git.rs', '"--absolute-git-dir"', '"--git-dir"', linked],
    ['src-tauri/src/fs_watch.rs', 'watcher.watch(dir, ', 'watcher.watch(root, ', linked],
    [core + 'automation.rs', 'own.join("commondir")', 'own.join("other")', linked],
    [core + 'autostart.rs', 'if string_after("Label")? != LABEL {', 'if false {', login],
    [core + 'autostart.rs', 'var_os("ORCA_LITE_AUTOSTART_DIR")', 'var_os("OTHER")', login],
    [cli + 'main.rs', 'or_else(orca_lite_core::autostart::login_dir)', 'or_else(|| None)', login],
    [core + 'worktrees.rs', 'JOIN queued_turns q', 'JOIN messages q', busy],
    ['src-tauri/src/lib.rs', '"sidecar_window_state",\n    ]', '"sidecar_window_state", "account_change",\n    ]', 'only the commands of its own page'],
    ['src-tauri/src/lib.rs', 'label == "main" || label == "sidecar" && [', '![', 'only the commands of its own page']
  ])('keeps the core boundary in %s', (path, from, to, why) => expect(edited(path, from, to)).toContain(why))

  it('checks the user before the app changes accounts or cooldowns, and the worktree twice', () => {
    const source = repo.get(commands)
    for (const name of ['account_change', 'cooldown_reset']) {
      const at = source.indexOf('fn ' + name)
      expect(after(commands, source.slice(0, at) + source.slice(at).replace('orca_lite_core::require_user()?;', ''))).toContain(owner)
    }
    const path = core + 'worktrees.rs'
    const at = repo.get(path).lastIndexOf('busy(db, &cwd)?;')
    expect(after(path, repo.get(path).slice(0, at) + repo.get(path).slice(at + 16))).toContain(busy)
  })

  it.each([
    [links, 'useEffect(() => { void local.references.refresh(1) }, [])'],
    [links, 'setInterval(() => void look(), 5000)'],
    [page, 'useEffect(() => { void local.references.refresh(1) }, [])'],
    [renderer + 'App.tsx', "setInterval(() => local.ports('/w'), 1000)"],
    [renderer + 'App.tsx', "listen('focus', () => call('reference_refresh', { id: 1 }))"],
    [renderer + 'components/sidebar/WorkspaceSidebar.tsx', 'const { refresh } = local.references; local?.ports(path); local.references?.refresh(1)'],
    ['crates/orca-lite-daemon/src/scheduler.rs', 'fn poll() { orca_lite_core::references::refresh(c, d, e, None, None); }'],
    ['src-tauri/src/lib.rs', 'fn startup() { orca_lite_core::ports::list(c, d, None); }'],
    ['crates/orca-lite-core/src/git.rs', 'fn ask() { Command::new("gh"); }']
  ])('asks GitHub and reads ports only for the user, not in %s', (path, code) => expect(after(path, code + '\n' + repo.get(path))).toContain(asked))

  it.each([
    [links, 'onClick={() => void act(', 'onFocus={() => void act('],
    [links, 'onSubmit={() => void look()}', 'onMouseMove={() => void look()}'],
    [page, "onClick={() => setLinking('ports')}", "onMouseEnter={() => setLinking('ports')}"],
    [page, "'ports' | null>(null)", "'ports' | null>('ports')"]
  ])('keeps the buttons that ask in %s', (path, from, to) => expect(edited(path, from, to)).toContain(asked))

  it('approves a hook only with the facts on screen', () => {
    expect(edited(settings + 'EventSettings.tsx', "['SHA-256', hook.sha256]", "['SHA-256', '…']")).toContain(hook)
    expect(after(settings + 'EventSettings.tsx', repo.get(settings + 'EventSettings.tsx') + '\nlocal.eventHooks.trust(1, hash)')).toContain(hook)
  })

  it('loads the new screens only when they are opened', () => {
    for (const [path, name] of [[settings + 'SettingsPage.tsx', 'AccountSettings'], [settings + 'SettingsPage.tsx', 'EventSettings'], [page, 'WorkspaceLinks']]) {
      expect(after(path, `import { ${name} } from './${name}'\n` + repo.get(path))).toContain(`load ${name} only when`)
    }
  })

  it('changes the login entry only from its two controls', () => {
    const path = settings + 'SettingsPage.tsx'
    expect(after(path, repo.get(path) + '\nuseEffect(() => void setLogin(true), [])')).toContain('login changes only on toggle')
  })

  it.each([
    ['CREATE TRIGGER search_comments_insert', 'CREATE TRIGGER other_insert', 'on insert'],
    ['AFTER UPDATE ON item_comments', 'AFTER UPDATE OF id ON item_comments', 'on update'],
    ['CREATE TRIGGER search_comments_delete', 'CREATE TRIGGER other_delete', 'on delete'],
    ["DELETE FROM search_fts WHERE kind='items';", '', 'that were there before']
  ])('indexes comments: %s', (from, to, why) => expect(edited(core + 'phase8_events.sql', from, to)).toContain(why))

  it('misses a regression test that was removed, renamed or ignored', () => {
    const rust = 'phase8_provider_wordings_give_the_right_wait'
    const path = core + 'fallback/signals.rs'
    expect(edited(path, 'fn ' + rust, 'fn other')).toContain('lost the regression test ' + rust)
    expect(after(path, repo.get(path).replace(new RegExp('( *)fn ' + rust), '$1#[ignore]\n$1fn ' + rust))).toContain('lost the regression test ' + rust)
    const kept = 'keeps unsaved text when the open file is asked for again'
    for (const to of ["it.skip('" + kept, "it('other"]) {
      expect(edited(renderer + 'components/files/FilesPane.test.tsx', "it('" + kept, to)).toContain(`lost the regression test "${kept}"`)
    }
    const files = new Map(repo)
    files.delete(renderer + 'components/workspace/WorkspaceLinks.test.tsx')
    expect(check(files).join('\n')).toContain('WorkspaceLinks.test.tsx: is missing')
  })
})

it('checks a file before it is added to Git', () => {
  const root = mkdtempSync(join(tmpdir(), 'guardrails-'))
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' })
    git('init', '-q')
    for (const [name, text] of [['.gitignore', 'ignored\n'], ['kept', 'a'], ['gone', 'b'], ['ignored', 'c']]) writeFileSync(join(root, name), text)
    git('add', 'kept', 'gone', '.gitignore')
    writeFileSync(join(root, 'new.ts'), 'd')
    rmSync(join(root, 'gone'))
    expect([...trackedFiles(root).keys()].sort()).toEqual(['.gitignore', 'kept', 'new.ts'])
  } finally {
    rmSync(root, { recursive: true })
  }
})

describe('Phase 9 browser boundaries', () => {
  const child = 'src-tauri/src/sidecar_browser.rs'
  const host = 'src-tauri/src/lib.rs'
  const core = 'crates/orca-lite-core/src/'
  const policy = core + 'browser_policy.rs'
  const rpc = core + 'browser_rpc.rs'
  const ui = 'src/renderer/src/'
  const panels = ui + 'components/sidecar/'
  const view = panels + 'SidecarBrowser.tsx'
  const store = ui + 'store/app-store.ts'
  it.each([
    [child, 'build_as_child(&parent_window)', 'add_child(&parent_window)', 'isolated child'],
    [child, 'untrusted_web_content(&self.url, &self.title, value, truncated)', 'value', 'untrusted web content'],
    [rpc, 'env.request.validate(&env.mode)', 'Ok(())', 'authenticate before dispatch'],
    [rpc, 'remove(&self.run.join("browser.token"));', '', 'remove the endpoint'],
    [host, '"sidecar_window_state",\n    ]', '"sidecar_window_state", "browser_open",\n    ]', 'only main'],
    [core + 'agents.rs', '.env("ORCA_LITE_ACCESS_MODE", self.access.as_str())', '', 'Phase 9'],
    [child, 'match view.url()', 'match page.url()', 'engine URL'],
    [child, 'browser_policy::validate_navigation_url(&live).is_err()', 'false', 'validate live URLs'],
    [child, 'state.picker_enabled && pin.url == state.url', 'true', 'pin origin'],
    [child, 'if self.sync_url(&view) {', 'if true {', 'synchronize before pin selection'],
    [child, 'if self.state.borrow().url != previous {\n                            self.publish(handle);', 'if false {', 'synchronize before pin selection'],
    [child, 'self.sync_url(&view);', '', 'publish the live URL'],
    [child, 'let synced = session.sync_url(view);', 'let synced = true;', 'refresh RPC origin'],
    [child, 'if !session.sync_url(&view) {', 'if false {', 'refresh snapshot origin'],
    [child, 'if !session.sync_url(&browser.view) && enabled', 'if false', 'refresh picker origin'],
    [child, 'render_picker(&browser, enabled)?;\n        session.draft.take();', 'render_picker(&browser, enabled)?;', 'drop discarded drafts'],
    [child, 'session.sync_url(&browser.view);\n        render_picker', 'render_picker', 'drop discarded drafts'],
    [rpc, 'return if status {', 'return if false {', 'stale browser token'],
    [core + 'config.rs', '    "browser-profile",', '', 'browser data directories'],
    [core + 'config.rs', '    "browser-captures",', '', 'browser data directories'],
    [view, 'prev.url === state?.url', 'false', 'keep matching SPA drafts'],
    [view, 'closing.current = !value.open', 'closing.current = true', 'reset the close flag'],
    [view, 'await browser.picker(true)', '', 'redraw saved pins'],
    [view, 'await Promise.race([', 'Promise.race([', 'capture before hiding'],
    [view, 'if (current !== revision) return', '', 'capture before hiding'],
    [child, 'fn browser_same_document_routes_keep_only_engine_verified_pins', 'fn gone', 'lost the regression test'],
    [panels + 'SidecarBrowser.test.tsx', 'keeps a matching SPA pin', 'gone', 'lost the regression test'],
    [host, 'pub fn run() {', 'pub fn run() { Window::add_child();', 'direct wry'],
    [child, 'session.state.borrow().wrap(json!({"elements":elements}), truncated)', 'json!(elements)', 'wrap snapshots'],
    [child, 'session.state.borrow().wrap(json!({"annotations":list}), false)', 'json!(list)', 'wrap RPC state and comments'],
    [child, 'state.wrap(json!(*state), false)', 'json!(*state)', 'wrap RPC state and comments'],
    [child, 'platform::open_private', 'std::fs::write', 'private annotation capture'],
    ['crates/orca-lite-cli/src/browser.rs', 'request.validate(&browser_rpc::caller_mode()).map_err(invalid)?;', '', 'check CLI access'],
    [child, 'builder.build_as_child(&parent_window)', 'builder.build(&parent_window)', 'isolated child'],
    [child, 'let builder =', 'Window::add_child(); let builder =', 'direct wry'],
    [child, 'let builder =', 'tauri::WebviewBuilder::new(); let builder =', 'direct wry'],
    [child, 'browser_policy::validate_navigation_url(&url)', 'Ok(())', 'isolated child'],
    [child, 'wry::PermissionResponse::Deny', 'wry::PermissionResponse::Allow', 'isolated child'],
    [child, 'browser_native::install(&view, callbacks)', 'Ok(NativeHooks)', 'isolated child'],
    ['crates/orca-lite-core/src/browser_login.js', "window.addEventListener('submit', guard)", "form.addEventListener('submit', guard)", 'React 17+ bubble submit'],
    ['src-tauri/src/browser_native.rs', 'validate_subframe_navigation_url(&url)', 'Ok(())', 'main-frame-only blocked_reason'],
    ['src-tauri/src/browser_native.rs', '&NavigationStartingEventHandler::create(Box::new(|_, args| {', '&OtherHandler::create(Box::new(|_, args| {', 'main-frame-only blocked_reason'],
    ['src-tauri/src/browser_native.rs', 'reply.complete_default_cancel();', '', 'Drop-safe native completion'],
    ['src-tauri/src/browser_native.rs', 'let _ = reply.complete(None);', '', 'Drop-safe native completion'],
    ['src-tauri/src/browser_native.rs', 'NSEvent::removeMonitor(&monitor);', '', 'Drop-safe native completion'],
    ['src-tauri/src/browser_native.rs', 'sanitize_download_filename(&raw_name)', 'Ok(raw_name)', 'confirmed download'],
    ['src-tauri/src/browser_replay.rs', 'info.http_status.filter(|&s| s >= 400)', 'None', 'HTTP 4xx/5xx'],
    ['src-tauri/src/browser_replay.rs', 'if skip.unwrap_or(paused.stopped_on_vault)', 'if skip.unwrap_or(false)', 'resume skip defaults'],
    ['src-tauri/src/browser_replay.rs', 'browser.session.publish(&h);', 'let _ = (&browser, &h);', 'clear activeReplay'],
    ['src/renderer/src/App.tsx', "on('browser:reveal',", "on('browser:noop',", 'reveal a hidden browser tab'],
    [child, 'if is_open_request {\n                reveal(handle);', 'if false {\n                reveal(handle);', 'reveals a hidden browser tab'],
    ['src-tauri/src/browser_replay.rs', 'super::reveal(app);\n            Ok(run_action_inner(', 'Ok(run_action_inner(', 'reveals a hidden browser tab'],
    [policy, 'Some(5183)', 'None', 'destination policy'],
    [policy, '"tauri.localhost"', '"test"', 'destination policy'],
    [policy, '"ipc.localhost"', '"test"', 'destination policy'],
    [policy, '"metadata.google.internal"', '"test"', 'destination policy'],
    [policy, 'ip.is_link_local()', 'false', 'reserved IPv4'],
    [policy, 'ip.is_unicast_link_local()', 'false', 'destination policy'],
    [policy, 'ip.to_ipv4()', 'None', 'destination policy'],
    [policy, 'destination(raw).map(drop)', 'Ok(())', 'validate every navigation'],
    [policy, '"untrusted": true', '"untrusted": false', 'external data'],
    [child, 'untrusted_web_content(&self.url', 'trusted(&self.url', 'untrusted web content'],
    [rpc, '!bool::from(env.token.as_bytes().ct_eq(token.as_bytes()))', 'env.token != token', 'authenticate before dispatch'],
    [rpc, '!bool::from(env.token.as_bytes().ct_eq(token.as_bytes()))', 'false', 'authenticate before dispatch'],
    [rpc, 'crate::random_hex(32)', 'String::new()', 'private local RPC'],
    [rpc, 'platform::make_private_file', 'public', 'private local RPC'],
    [rpc, 'config::write_private', 'public', 'private local RPC'],
    [rpc, 'tokio::net::UnixListener', 'tokio::net::TcpListener', 'never talks to a network'],
    [core + 'platform_unix.rs', 'Permissions::from_mode(0o600)', 'Permissions::from_mode(0o666)', 'browser file permissions'],
    [core + 'platform_windows.rs', '.reject_remote_clients(true)', '.reject_remote_clients(false)', 'private browser pipe'],
    [rpc, 'm.can_edit()', 'true', 'read-only agent'],
    [rpc, 'request.validate(&mode)?;', '', 'before wake'],
    [rpc, 'std::env::var("ORCA_LITE_ACCESS_MODE").unwrap_or_default()', '"full".into()', 'agent mode'],
    [rpc, 'self.task.abort();', '', 'remove the endpoint'],
    [child, 'let server = Server::bind', 'let server = Other::bind', 'on demand'],
    [child, 'BROWSER.take()', 'current()', 'destroy the child'],
    [child, '        shutdown();', '', 'close request'],
    [host, 'sidecar_browser::shutdown();', '', 'drop the child at shutdown'],
    [host, '"bootstrap", "bots_list"', '"browser_open", "bootstrap", "bots_list"', 'only main'],
    ['src-tauri/tauri.conf.json', "frame-src 'none'", "frame-src 'self'", 'content security policy'],
    ['src-tauri/capabilities/default.json', '["main", "sidecar"]', '["main", "sidecar", "browser"]', 'exactly the windows'],
    [panels + 'SidecarPanels.tsx', "lazy(() => import('./SidecarBrowser'))", 'SidecarBrowser', 'lazy browser'],
    [view, 'browser.setVisible(false)', 'browser.setVisible(true)', 'mask the native browser'],
    [view, 'new MutationObserver', 'new ResizeObserver', 'mask the native browser'],
    [view, '<img className=', '<span className=', 'mask the native browser'],
    [view, 'hiding = browser.hide().catch(fail)', 'void browser.close().catch(fail)', 'only hides its page'],
    [view, 'hiding = browser.hide().catch(fail)', 'void 0', 'only hides its page'],
    [view, 'state?.activeRecording || state?.activeReplay || recorder.active', 'false', 'asks before it ends'],
    [store, 'Math.max(560, window.innerWidth - MIN_BROWSER_WIDTH)', '560', 'grows past 560px'],
    [store, "const settings = readSettings(boot.settings)", "const settings = readSettings(boot.settings)\n    if (settings.sidecarTab === ':browser') { settings.sidecarOpen = false }", 'kept over a restart'],
    [panels + 'SidecarDock.tsx', 'onResize={setBrowserWidth}', 'onResize={(sidecarWidth) => updateSettings({ sidecarWidth })}', 'grows past 560px'],
    [panels + 'SidecarDock.tsx', 'min={260} max={560}', 'min={260} max={900}', 'grows past 560px'],
    [panels + 'SidecarDock.tsx', 'titlebar-traffic-light-pad', 'plain-spacer', 'grows past 560px'],
    [panels + 'SidecarBrowserRecorder.tsx', 'browser.actionResume(play.runId!))', 'browser.actionResume(play.runId!, false))', 'leaves the skip choice to the core'],
    [ui + 'components/settings/BrowserActionSettings.tsx', 'run.result!.runId)}', 'run.result!.runId, false)}', 'leaves the skip choice to the core'],
    [panels + 'SidecarBrowserRecorder.tsx', "play.status === 'failed' && play.resumable", "play.status === 'failed' && false", 'offers every way on'],
    ['src/renderer/src/components/settings/BrowserActionSettings.tsx', "=== 'failed' && run.result.resumable", "=== 'failed' && false", 'offers every way on'],
    [panels + 'SidecarBrowserRun.tsx', 'reason !== SENSITIVE', "reason === 'secret_leak_blocked'", 'cannot be applied'],
    [panels + 'SidecarBrowserRun.tsx', 'busy || hard || (sensitive && !sure)', 'busy || hard', 'cannot be applied'],
    [panels + 'SidecarBrowserRun.tsx', 'sensitive ? true : undefined', 'true', 'cannot be applied'],
    ['src/renderer/src/lib/action-results.ts', 'one.result.runId === runId', 'false', 'how it ended, once'],
    ['crates/orca-lite-core/src/browser_login.js', '(pwForm, pwSubmit) && (event.defaultPrevented', '(pwForm, pwSubmit) || (event.defaultPrevented', 'safe form submission'],
    [store, 'browserPageContext: true,', 'browserPageContext: false,', 'takes the page along'],
    [panels + 'SidecarBrowserChat.tsx', "patch({ draft: '', revision", "useApp.setState({ browserPageContext: false }); patch({ draft: '', revision", 'takes the page along'],
    [view, 'if (await askBot(target || null, prompt))', '', 'successful handoff'],
    [child, 'fn browser_replies_are_consumed_only_once', 'fn gone', 'lost the regression test'],
    [panels + 'SidecarBrowser.test.tsx', 'opens, navigates and only hides', 'gone', 'lost the regression test']
  ])('rejects a missing boundary', (path, from, to, reason) => {
    expect(edited(path, from, to)).toContain(reason)
  })
  it.each(['tauri', 'ipc', 'file', 'javascript', 'data'])('rejects adding a scheme', (scheme) => {
    expect(edited(policy, '"http" | "https"', '"http" | "https" | "' + scheme + '"')).toContain('destination policy')
  })
  it.each([ui + 'main.tsx', panels + 'SidecarWindowApp.tsx', panels + 'SidecarContent.tsx', panels + 'SidecarCards.tsx'])('rejects eager browser imports', (path) => {
    expect(after(path, repo.get(path) + "\nimport Browser from '@/components/sidecar/SidecarBrowser'")).toContain('sidecar window eagerly loads')
  })
})

describe('icacls arguments', () => {
  const path = 'crates/orca-lite-core/src/accounts.rs'
  const why = 'give every icacls user a switch of its own'

  it.each([
    ['"/grant:r", "*S-1-5-32-544:(OI)(CI)F"', '"*S-1-5-32-544:(OI)(CI)F"'],
    ['"/grant:r", &me]', '&me]'],
    ['"/grant:r", &me]', '"/grant:r"]'],
    ['&["/inheritance:r", "/grant:r", "*S-1-5-18', '&["/inheritance:r", "*S-1-5-18'],
    ['"*S-1-5-32-546:(W)"]', '"*S-1-5-32-546:(W)", "*S-1-1-0:(W)"]']
  ])('rejects a user without a switch and a switch without a user: %s', (from, to) => expect(edited(path, from, to)).toContain(why))

  it('reads other ways to pass them, and calls and commas inside an argument', () => {
    const run = (args) => after('crates/orca-lite-core/src/x.rs', `// icacls\n#[cfg(test)]\nmod tests {\n    fn run() { command.args([${args}]); }\n}\n`)
    for (const bad of ['"/deny", a, b', '"/remove", "/grant", a', 'a, "/grant", b', '"/remove:g", &format!("{},{}", a, b), c', '"/GRANT", a,\n        b']) {
      expect(run(bad)).toContain(why)
    }
    for (const good of ['"/remove:g", &format!("{},{}", a, b), "/deny", c', '"/inheritance:r", "/grant", "a,b:(R)", "/T",', '"/setowner", a']) {
      expect(run(good)).toBe('')
    }
  })
})

describe('Phase 10A browser security', () => {
  const core = 'crates/orca-lite-core/src/'
  const vault = core + 'browser_vault.rs'
  const store = core + 'browser_store.rs'
  const child = 'src-tauri/src/sidecar_browser.rs'
  const ui = 'src/renderer/src/components/sidecar/'
  const editor = ui + 'SidecarBrowserVault.tsx'
  const chat = ui + 'SidecarBrowserChat.tsx'
  const keychain = core + 'browser_keychain.rs'
  const main = 'src-tauri/src/main.rs'
  it.each([
    [keychain, 'SecKeychainSetUserInteractionAllowed(0)', 'SecKeychainSetUserInteractionAllowed(1)'],
    [keychain, 'disable_ui_prompts()?;', ''],
    [keychain, 'disable_ui_prompts()?;\n    let mut pairs', 'let mut pairs'],
    [keychain, 'return delegate(&sibling, ns, id, None);', 'return Ok(());'],
    [keychain, 'None => remove(&ns, id.id())', 'None => read(&ns, id.id()).map(drop)'],
    [keychain, '--internal-vault-store', '--internal-vault-get'],
    [keychain, 'const STORE:', 'const EXTRA: &str = "--internal-vault-read"; const STORE:'],
    [keychain, 'crate::require_user()?;', ''],
    [keychain, '.arg(flag)', '.arg(flag).arg(ns)'],
    [keychain, '.arg(flag)', '.env("EXTRA", id).arg(flag)'],
    [keychain, '.stdin(Stdio::piped())', '.stdin(Stdio::inherit())'],
    [keychain, '.stdout(Stdio::null())', '.stdout(Stdio::piped())'],
    [keychain, 'Instant::now() < deadline', 'true'],
    [main, 'orca_lite_core::require_user().is_err()', 'false'],
    [main, 'args.next().is_some()', 'false'],
    [main, '--internal-vault-remove"', '--internal-vault-remove" | "--internal-vault-read"'],
    [core + 'lib.rs', 'config::AGENT_ENV, "ORCA_LITE_SENDER"', 'config::AGENT_ENV']
  ])('rejects unsafe Keychain owner delegation', (path, from, to) => {
    expect(edited(path, from, to)).toContain('Keychain owner')
  })
  it.each([
    ['src/renderer/src/assets/sidecar.css', 'SidecarBrowser*.tsx', 'SidecarBrowser.tsx', 'lazy browser styles'],
    ['src/renderer/src/lib/browser.ts', 'call<number>(\'browser_chat_send\'', 'call<number>(\'chat_send\'', 'typed chat endpoint'],
    ['src/renderer/src/lib/browser.ts', 'export const browser =', "console.info(password)\nexport const browser =", 'credential sink'],
    ['src/renderer/src/lib/browser.ts', 'export const browser =', "localStorage.setItem('cache', password)\nexport const browser =", 'credential sink'],
    [child, 'if (!e.isTrusted ||', 'if (', 'trusted child shortcuts'],
    [child, 'if (!e.isTrusted || !(e.metaKey || e.ctrlKey)', 'if (!(e.metaKey || e.ctrlKey)', 'trusted child shortcuts'],
    [child, 'keys.direction(message.body())', 'Some(1)', 'trusted child shortcuts'],
    [editor, 'field.value = \'\'', 'console.log(password)', 'private credential input'],
    [editor, 'const password = field.value', 'const password = field.value; localStorage.setItem("pw", password)', 'private credential input'],
    [editor, 'type="password"', 'type="text"', 'private credential input'],
    [editor, 'field.value = \'\'', '', 'private credential input'],
    [chat, 'browser.chatSend(id, question, includeContext, options)', 'call("chat_send", { id, question })', 'page chat boundary'],
    [chat, 'const question =', 'await browser.pageContext(); const question =', 'page chat boundary'],
    [chat, 'const question =', 'const page = document.body.innerText; const question =', 'page chat boundary'],
    [ui + 'SidecarWindowApp.tsx', 'import ', "import './SidecarBrowserChat'\nimport ", 'sidecar window eagerly loads'],
    [core + 'browser_login.js', "getAttribute('formaction')", "getAttribute('unused')", 'safe form submission'],
    [core + 'browser_login.js', "method.toLowerCase() === 'post'", 'true', 'safe form submission'],
    [core + 'browser_login.js', 'if (!submitted) event.preventDefault()', '', 'safe form submission'],
    [ui + 'SidecarBrowserBookmarks.tsx', 'await browser.openBookmark(item.id)', 'await browser.navigate(item.url)', 'bookmark commands'],
    [vault, 'pub struct VaultEntryMeta {', 'pub struct VaultEntryMeta { pub password: String,', 'metadata only'],
    [vault, 'pub struct VaultSecret(', '#[derive(Serialize)]\npub struct VaultSecret(', 'opaque secret'],
    [vault, 'browser_policy::validate_navigation_url(raw)?;', '', 'vault origin'],
    [vault, 'if left==right', 'if true', 'exact origin'],
    [vault, '#[cfg(test)]\nmod backend', 'mod backend', 'native storage'],
    [core + 'browser_keychain.rs', 'fs::symlink_metadata(&path)', 'fs::metadata(&path)', 'Keychain sibling'],
    [core + 'browser_keychain.rs', 'path.as_ptr()', 'ptr::null()', 'Keychain ACL'],
    [core + 'browser_keychain.rs', 'trusted.as_concrete_TypeRef()', 'ptr::null()', 'Keychain ACL'],
    [core + 'browser_keychain.rs', 'wrap_under_get_rule(kSecAttrAccess)', 'wrap_under_get_rule(kSecAttrService)', 'Keychain ACL'],
    [core + 'browser_keychain.rs', 'wrap_under_get_rule(kSecUseAuthenticationUIFail)', 'wrap_under_get_rule(kSecUseAuthenticationUIAllow)', 'Keychain noninteractive'],
    [core + 'browser_keychain.rs', 'let mut pairs = query(ns, id);', 'let mut pairs = vec![];', 'Keychain noninteractive'],
    [core + 'browser_keychain.rs', 'match SecItemAdd(', 'match fake(', 'Keychain'],
    [core + 'browser_credentials.rs', 'CredWriteW(', 'fake(', 'Credential Manager'],
    [store, 'let url = checked_url(&url)?;', '', 'bookmark save'],
    [store, 'checked_url(&item.url)\n}', 'Ok(item.url)\n}', 'bookmark open'],
    [child, 'if status != "ready"', 'if false', 'before keychain'],
    [child, 'vault::origins_strictly_match(&current, &entry.origin)', 'true', 'live origin'],
    [child, 'view.evaluate_script_with_callback(script', 'println!("{script}"); view.evaluate_script_with_callback(script', 'private evaluation'],
    [child, '.wrap(json!({"text":excerpt.text', '.send(json!({"text":excerpt.text', 'wrap page context'],
    ['src-tauri/src/commands.rs', 'data["untrusted_web_content"]["untrusted"] != true', 'false', 'chat context'],
    [core + 'browser_login.js', 'window === window.top', 'true', 'top document'],
    ['crates/orca-lite-cli/src/browser.rs', '("password-stdin", "stdin", Switch)', '("password", "stdin", Text)', 'stdin only']
  ])('rejects a weakened browser boundary', (path, from, to, reason) => {
    expect(edited(path, from, to)).toContain(reason)
  })
})

describe('Item 525 composer, skills and context', () => {
  it('finds a scene that waits for a terminal its hidden window never draws', () => {
    expect(edited('src-tauri/src/lib.rs', 'Some(1 | 14 | qa::COMPOSER | qa::PHASE12)', 'Some(1 | 14 | qa::PHASE12)')).toContain('gets timers instead: scene 23')
    expect(edited('src-tauri/src/lib.rs', 'Some(1 | 14 | qa::COMPOSER | qa::PHASE12)', 'Some(1 | qa::COMPOSER | qa::PHASE12)')).toContain('gets timers instead: scene 14')
    expect(edited('src-tauri/src/lib.rs', 'Some(1 | 14 | qa::COMPOSER | qa::PHASE12)', 'Some(1 | 14 | qa::COMPOSER)')).toContain('gets timers instead: scene 29')
    expect(edited('src-tauri/src/lib.rs', 'window.requestAnimationFrame = cb =>', 'window.other = cb =>')).toContain('gets timers instead: scene 1')
    expect(edited('scripts/qa-scenes.js', "      case 5:\n", "      case 5:\n        document.querySelector('.xterm-rows')\n")).toContain('gets timers instead: scene 5')
  })

  const core = 'crates/orca-lite-core/src/'
  const src = 'src/renderer/src/'
  const chat = src + 'components/chat/'
  const pane = chat + 'ChatPane.tsx'
  const skills = chat + 'SkillPicker.tsx'
  const models = chat + 'ModelEffort.tsx'
  const page = src + 'components/sidecar/SidecarBrowserChat.tsx'
  const floating = src + 'components/shell/Floating.tsx'
  const mention = src + 'lib/skill-mention.ts'
  const registry = core + 'skill_registry.rs'
  const defaults = core + 'agent_defaults.rs'
  const view = core + 'view_context.rs'
  const ask = src + 'components/sidecar/SidecarAskBar.tsx'
  const commands = 'src-tauri/src/commands.rs'

  it.each([
    [pane, '<AgentPicker value={agentId} disabled={!!locked}', "<AgentPicker value={agentId} disabled={!!locked || kind === 'bot'}"],
    [pane, '<ModePicker value={mode} disabled={!!locked}', "<ModePicker value={mode} disabled={kind === 'bot'}"],
    [pane, 'inherited={inherited} locked={locked}', "inherited={inherited} locked={kind === 'bot' ? 'Set by the bot' : locked}"],
    [pane, ": running ? '", ": running || kind === 'bot' ? '"],
    [pane, '{skillPicker.button}', "{kind === 'worktree' && skillPicker.button}"],
    [page, 'disabled={!selected || !!locked}', 'disabled={!selected || !!bot || !!locked}'],
    [page, '{skills.button}', ''],
    [floating, 'className="fixed z-[60]', 'className="absolute z-[60]'],
    [floating, '</div>, document.body)', '</div>, anchor.current!)'],
    [floating, 'role="dialog"', ''],
    [skills, "<Floating anchor={mode === 'word' ? field : trigger}", "<div className=\"absolute\""],
    [skills, 'disabled={!!locked} onClick={() => (mode', 'disabled={!!locked || all.length === 0} onClick={() => (mode']
  ])('rejects choices that are locked for a bot or lists that can be clipped', (path, from, to) => {
    expect(edited(path, from, to)).toContain('Item 525 agent, access, model and skills')
  })
  it.each([
    [mention, '/(?:^|\\s)@(', '/@('],
    [mention, '(at === 0 || /\\s/.test(text[at - 1])) &&', ''],
    [registry, 'next_back().is_none_or(char::is_whitespace)', 'next_back().is_none_or(|_| true)'],
    [skills, 'insertMention(text, skill.name, word.start,', 'insertMention(text, skill.displayName, word.start,'],
    [skills, 'skillsIn(message, all, chosen).map((skill) => skill.id)', '[]'],
    [pane, '...(skills.length > 0 && { skills }),', ''],
    [pane, 'submit(target.id, requestId, message, options, steer, targetTurn)', 'submit(target.id, requestId, message, undefined, steer, targetTurn)'],
    [page, '...(ids.length > 0 && { skills: ids })', '']
  ])('rejects an @ that opens inside a word or a pick that gets lost', (path, from, to) => {
    expect(edited(path, from, to)).toContain('Item 525 @ opens the skill list')
  })
  it.each([
    [mention, 'mentions(own, skill.name)', 'mentions(text, skill.name)'],
    [registry, 'let words = mentions(own);', 'let words = mentions(message);']
  ])('rejects a web page that picks skills', (path, from, to) => {
    expect(edited(path, from, to)).toContain('Item 525 web content')
  })
  it.each([
    [core + 'agents.rs', 'Kind::Gemini | Kind::Custom => &[],', 'Kind::Gemini | Kind::Custom => &["low"],'],
    [core + 'agents.rs', '=> (None, Some(effort)),', '=> (Some(effort), None),'],
    [core + 'agents.rs', 'Kind::Gemini => args.extend(model.into_iter().flat_map(|m| ["-m".into(), m.into()])),', 'Kind::Gemini => args.extend(effort.into_iter().flat_map(|e| ["--effort".into(), e.into()])),'],
    [defaults, '!supported.contains(&effort) &&', 'supported.len() > 99 &&'],
    [models, 'settings?.supportsEffort === false', 'false'],
    [models, 'disabled={disabled || none || !settings}', 'disabled={disabled}'],
    [src + 'components/bots/BotForm.tsx', 'const MAX_FALLBACKS = 8', "const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max']\nconst MAX_FALLBACKS = 8"]
  ])('rejects an effort for a CLI that has none', (path, from, to) => {
    expect(edited(path, from, to)).toContain('Item 525 a CLI without an effort')
  })
  it.each([
    [defaults, "|| model.starts_with('-') ||", '||'],
    [defaults, '|| !model.bytes().all(allowed)', ''],
    [defaults, 'EFFORTS.iter().any(|(name, _)| *name == effort)', '!effort.is_empty()'],
    [defaults, 'field("model", validate_model_id)', 'field("model", |_| Ok(()))'],
    [defaults, 'model.map_or(Ok(()), validate_model_id)?;', ''],
    [core + 'storage.rs', 'model.map_or(Ok(()), crate::agent_defaults::validate_model_id)?;', ''],
    [core + 'fallback.rs', 'self.model.as_deref().map_or(Ok(()), agent_defaults::validate_model_id)?;', ''],
    [registry, "|| id.starts_with('-') ||", '||'],
    [registry, 'ids.iter().try_for_each(|id| validate_skill_id(id))?;', '']
  ])('rejects a value that could become an option', (path, from, to) => {
    expect(edited(path, from, to)).toContain('Item 525 a model, an effort and a skill id')
  })
  it.each([
    [src + 'lib/sidecar.ts', '{ bot, prompt, ...view }', '{ bot, prompt }'],
    [ask, '{ context: await view.read(), includeContext: true }', '{ includeContext: true }'],
    [ask, '{ context: await view.read(), includeContext: true }', 'undefined'],
    [src + 'components/sidecar/SidecarDock.tsx', 'view={panel ? panelView : sidecarView(sidecar)}', 'view={null}'],
    [src + 'components/sidecar/SidecarWindowApp.tsx', 'view={sidecarView(sidecar)}', 'view={null}'],
    [src + 'components/terminal/TerminalPane.tsx', 'content: screenText(screen)', "content: ''"],
    [src + 'App.tsx', 'askInChat(bot, prompt, { context, includeContext })', 'askInChat(bot, prompt)'],
    [src + 'store/app-store.ts', 'if (view.includeContext && !context) {', 'if (false) {'],
    [src + 'store/app-store.ts', 'scope, prompt, context }', 'scope, prompt }'],
    [pane, '...(context && { context, includeContext: true })', ''],
    [pane, 'void send(asked.prompt, asked.context ?? null)', 'void send(asked.prompt)'],
    [commands, 'handoff["context"] = json!(context.normalize(config)?.0);', ''],
    [commands, 'None if include == Some(true) => return Err("The view in the sidecar did not come with the question".into()),', ''],
    [view, 'if include == Some(true) { Err(', 'if false { Err('],
    ['src/renderer/src/components/sidecar/SidecarAskBar.tsx', '<ContextChip key={view.label} ', '<ContextChip ']
  ])('rejects a question that loses what it is about', (path, from, to) => {
    expect(edited(path, from, to)).toContain('Item 525 a question takes along')
  })
  it.each([
    [view, 'self.kind == ViewKind::Browser || self.url.is_some()', 'false'],
    [view, 'page["untrusted_web_content"]["untrusted"] != true', 'false'],
    [view, 'let named = self.hides_names();', 'let named = false;'],
    [view, '|| patched ||', '||'],
    [registry, 'redact(text, true) != text', 'false'],
    [registry, 'vault_refs.iter().try_for_each(|reference| reference.parse::<VaultRef>().map(drop))', 'Ok(())']
  ])('rejects context or a skill that could carry a secret', (path, from, to) => {
    expect(edited(path, from, to)).toContain('Item 525 what goes along')
  })
  it.each([
    [core + 'config.rs', '    "user-skills.json",\n', ''],
    [registry, 'store::save(config, FILE, &own)', 'std::fs::write(config.data_dir.join(FILE), json!(own).to_string())'],
    [core + 'browser_store.rs', 'config::write_private(', 'config::write_atomic('],
    [core + 'platform.rs', '[user, SYSTEM, ADMINISTRATORS].contains(&sid.as_str())', 'true'],
    [core + 'platform_windows.rs', 'check_private(&user_sid(me)?', 'drop((&user_sid(me)?']
  ])('rejects a skill list that others could read or that is not known as ours', (path, from, to) => {
    expect(edited(path, from, to)).toContain('Item 525 the list of recorded skills')
  })
  it.each([
    ['scripts/check-windows-types.sh', ' -- -D warnings', ''],
    ['scripts/check-windows-types.sh', '--workspace --all-targets', '-p orca-lite-core']
  ])('rejects a weaker check of the Windows code', (path, from, to) => {
    expect(edited(path, from, to)).toContain('Item 525 the Windows code')
  })
  it.each([ask, src + 'components/sidecar/ContextChip.tsx', src + 'components/sidecar/SidecarWindowApp.tsx'])('keeps the lists of the composer out of the small window', (path) => {
    for (const heavy of ['../chat/SkillPicker', '../chat/ModelEffort', '../shell/Floating', '../ui/dialog', 'tailwind-merge', 'sonner']) {
      expect(after(path, `import x from '${heavy}'\n` + repo.get(path))).toContain('sidecar window eagerly loads')
    }
  })
  it.each([
    [src + 'App.test.tsx', "('takes along what shows in $tab", "('gone $tab"],
    [chat + 'Composer.test.tsx', "('finds a skill after @", "('gone"],
    [src + 'components/settings/AgentDefaults.test.tsx', "('gives every agent", "('gone"],
    [src + 'lib/terminal-text.test.ts', "('gives a line the screen broke", "('gone"],
    [registry, 'fn web_content_in_a_message_picks_no_skill', 'fn gone']
  ])('rejects losing a regression test', (path, from, to) => {
    expect(edited(path, from, to)).toContain('lost the regression test')
  })
})

describe('Phase 10B browser actions', () => {
  const actions = 'crates/orca-lite-core/src/browser_actions.rs'
  const replay = 'src-tauri/src/browser_replay.rs'
  const dom = 'src-tauri/src/browser_dom.js'
  const cli = 'crates/orca-lite-cli/src/browser.rs'
  const commands = 'src-tauri/src/commands.rs'

  it.each([
    [actions, 'Self::Type { .. } if secret => return Err(', 'Self::Type { .. } if false => return Err('],
    [actions, 'no_secret(&json!(self))', 'Ok(())'],
    [actions, 'no_secret(&file)?;', ''],
    [dom, "return sayOnce('password_detected')", 'return'],
    [dom, "if (secret(el)) return fail('password_field')", '']
  ])('rejects secrets in recordings or exports (%s)', (path, from, to) => {
    expect(edited(path, from, to)).toContain('Phase 10B recorded actions and exports hold zero plaintext passwords')
  })

  it.each([
    [actions, 'pub const MAX_HEAL_RETRIES_PER_STEP: usize = 2;', 'pub const MAX_HEAL_RETRIES_PER_STEP: usize = 99;'],
    [actions, '*tries >= MAX_HEAL_RETRIES_PER_STEP || self.total >= MAX_TOTAL_HEAL_ATTEMPTS', 'false'],
    [actions, 'self.visited.insert((step, url.into(), action.into()))', 'true'],
    [replay, 'state.guard.attempt(i)', 'Ok::<(), &str>(())'],
    [replay, 'state.guard.visit(i, &live.url, &selector)', 'Ok::<(), &str>(())']
  ])('rejects missing self-healing loop guards (%s)', (path, from, to) => {
    expect(edited(path, from, to)).toContain('Phase 10B self-healing enforces per-step, total, and visited-state loop guards')
  })

  it.each([
    [actions, 'untrusted_web_content(url, title, json!(outputs), truncated)', 'json!(outputs)'],
    [replay, 'browser_actions::wrap_action_outputs(&info.url, &info.title, &state.outputs, state.truncated)', 'json!({"untrusted_web_content": state.outputs})'],
    [cli, 'if runs && std::env::var_os(AGENT_ENV).is_some() {\n        for_agent(&mut result);\n    }', ''],
    [commands, 'result["untrusted_web_content"]["untrusted"] != true', 'false']
  ])('rejects unwrapped action outputs (%s)', (path, from, to) => {
    expect(edited(path, from, to)).toContain('Phase 10B extracted action outputs always cross boundaries inside untrusted_web_content')
  })
})

describe('Wave A cron parity, UI hygiene, and lazy budget guardrails', () => {
  const cronRs = 'crates/orca-lite-core/src/cron.rs'
  const cronTs = 'src/renderer/src/lib/cron.ts'
  const cronTest = 'src/renderer/src/lib/cron.test.ts'
  const parityJson = 'crates/orca-lite-core/tests/fixtures/cron-parity.json'
  const schedules = 'src/renderer/src/components/bots/Schedules.tsx'
  const settings = 'src/renderer/src/components/settings/'
  const sidecar = 'src/renderer/src/components/sidecar/'

  it.each([
    [cronRs, 'const HORIZON_DAYS: i64 = 366 * 9;', 'const HORIZON_DAYS: i64 = 1;'],
    [cronRs, 'if !self.has_possible_date() {\n            return None;\n        }', ''],
    [cronRs, 'at = next.max(at + MINUTE_MS);', 'at = next;'],
    [cronTs, 'export const HORIZON_DAYS = 366 * 9', 'export const HORIZON_DAYS = 1'],
    [cronTs, 'if (!hasPossibleDate(parsed)) return null', ''],
    [cronTs, 'at = Math.max(next, at + MINUTE_MS)', 'at = next'],
    [cronTest, 'matches Rust next_n_after', 'matches something else'],
    [schedules, 'if (!invalidCron) save(fields)', 'save(fields)'],
    [schedules, 'disabled={busy || invalidCron}', 'disabled={busy}']
  ])('rejects weakened Rust/UI cron parity or impossible-date guard in %s', (path, from, to) => {
    expect(edited(path, from, to)).toContain('Wave A Rust and UI Cron evaluators enforce bounded horizon')
  })

  it('rejects missing or tampered cron-parity.json fixtures', () => {
    expect(after(parityJson, '{"valid":[],"invalid":[]}')).toContain('Wave A Rust and UI Cron evaluators enforce bounded horizon')
    expect(edited(parityJson, '"0 0 30 2 *"', '"0 0 1 1 *"')).toContain('Wave A Rust and UI Cron evaluators enforce bounded horizon')
  })

  it('keeps BrowserActionSettings and SidecarBrowserRecorder code-split and blocks credential sinks', () => {
    expect(after(settings + 'SettingsPage.tsx', "import BrowserSettings from './BrowserSettings'\n" + repo.get(settings + 'SettingsPage.tsx'))).toContain('load BrowserSettings only when')
    expect(after('src/renderer/src/App.tsx', "import { BrowserActionSettings } from './components/settings/BrowserActionSettings'\n" + repo.get('src/renderer/src/App.tsx'))).toContain('keep BrowserActionSettings lazy')
    expect(after(sidecar + 'SidecarWindowApp.tsx', "import './SidecarBrowserRecorder'\n" + repo.get(sidecar + 'SidecarWindowApp.tsx'))).toContain('sidecar window eagerly loads')
    expect(after(settings + 'BrowserActionSettings.tsx', repo.get(settings + 'BrowserActionSettings.tsx') + '\nconsole.log(password)')).toContain('credential sink')
    for (const path of [sidecar + 'SidecarBrowserRecorder.tsx', sidecar + 'SidecarBrowserRun.tsx', settings + 'BrowserActionRecovery.tsx', 'src/renderer/src/components/chat/ActionResults.tsx']) {
      expect(after(path, repo.get(path) + '\nconsole.log(password)')).toContain('credential sink')
    }
  })

  it.each([
    [sidecar + 'SidecarBrowser.tsx', 'useEffect(() => () => window.clearTimeout(timer.current), [])', ''],
    [sidecar + 'SidecarBrowserChat.tsx', 'locked: skillLocked', ''],
    ['src/renderer/src/components/chat/SkillPicker.tsx', 'browser.onActionsChanged(() => { void list.reload() })', '() => undefined'],
    ['src/renderer/src/components/skills/SkillsPage.tsx', 'browser.onActionsChanged(() => { void picked.reload() })', '() => undefined'],
    [settings + 'SettingsPage.tsx', 'void defaults.reload()', '']
  ])('retains Wave A UI hygiene fix in %s', (path, from, to) => {
    expect(edited(path, from, to)).toContain('Wave A UI keeps recorder/action settings code-split')
  })
})

describe('Wave B search, overflow, and isolated side chat guardrails', () => {
  const core = 'crates/orca-lite-core/src/'
  const chatSearch = core + 'chat_search.rs'
  const sideChat = core + 'side_chat.rs'
  const waveBSql = core + 'wave_b.sql'
  const tauriLib = 'src-tauri/src/lib.rs'
  const commands = 'src-tauri/src/commands.rs'
  const chat = 'src/renderer/src/components/chat/'
  const sidecar = 'src/renderer/src/components/sidecar/'

  it.each([
    [chatSearch, 'fn find_match_range', 'fn re_check() { let _ = Regex::new("a"); }\nfn find_match_range', 'never regex (ReDoS guard)'],
    [chatSearch, 'fn query_fts_candidates', 'fn bad_sql(q: &str) -> String { format!("SELECT * FROM messages WHERE content LIKE {q}") }\nfn query_fts_candidates', 'must bind parameters, never interpolate SQL'],
    [chatSearch, 'format!("\\"{}\\"*", tok.replace(\'"\', "\\"\\""))', 'tok', 'parameterized SQLite FTS5/LIKE queries'],
    [chatSearch, "out.push('\\\\');", '', 'parameterized SQLite FTS5/LIKE queries'],
    [chatSearch, 'WHERE chat_search_fts MATCH ?1', 'WHERE chat_search_fts MATCH \'raw\'', 'parameterized SQLite FTS5/LIKE queries'],
    [chatSearch, "m.content LIKE ?1 ESCAPE '\\\\'", 'm.content LIKE ?1', 'parameterized SQLite FTS5/LIKE queries'],
    [chatSearch, 'format!("{prefix}{before}{matched}{after}{suffix}")', 'format!("{prefix}<mark>{matched}</mark>{suffix}")', 'plain-text snippets']
  ])('enforces safe parameterized literal search in %s', (path, from, to, why) => {
    expect(edited(path, from, to)).toContain(why)
  })

  it.each([
    [chat + 'ChatPane.tsx', 'min-w-0 flex-1 overflow-x-hidden overflow-y-auto', 'flex-1 overflow-y-auto', 'scrolls sideways'],
    [chat + 'SideChatPanel.tsx', 'aria-label="사이드 챗" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden text-xs"', 'aria-label="사이드 챗" className="flex flex-1 flex-col text-xs"', 'scrolls sideways'],
    ['src/renderer/src/components/shell/Frame.tsx', 'className="flex min-w-0 flex-1 flex-col overflow-hidden"', 'className="flex flex-1 flex-col"', 'scrolls sideways']
  ])('blocks horizontal overflow regressions in %s', (path, from, to, why) => {
    expect(edited(path, from, to)).toContain(why)
  })

  it.each([
    [sideChat, 'pub const MAX_SIDE_CHAT_SNAPSHOT_TURNS: usize = 6;', 'pub const MAX_SIDE_CHAT_SNAPSHOT_TURNS: usize = 999;', 'snapshot caps'],
    [sideChat, 'let redacted = redact(&cleaned, true);', 'let redacted = cleaned.clone();', 'untrusted/redacted context'],
    [sideChat, 'INSERT INTO side_chat_messages', 'INSERT INTO messages', 'isolated tables'],
    [sideChat, 'DELETE FROM side_chat_threads WHERE main_thread_id = ?1', 'DELETE FROM threads WHERE id = ?1', 'isolated tables'],
    [sideChat, 'let promoted_mode = if mode == "full" { "read" } else { mode.as_str() };', 'let promoted_mode = mode.as_str();', 'isolated tables'],
    [sideChat, 'tree.kill();', 'drop(tree);', 'clean shutdown'],
    [sideChat, 'run.db.interrupt_side_message(run.message_id);', '', 'clean shutdown'],
    [sideChat, 'fn strip_control', 'fn leak() { let _ = crate::browser_vault::list; }\nfn strip_control', 'never reads Vault credentials'],
    [waveBSql, 'CREATE TABLE side_chat_messages', 'CREATE TABLE other_table', 'isolated tables'],
    [tauriLib, 'self.side_chats.shutdown();', '', 'clean shutdown'],
    [tauriLib, 'db.cleanup_stale_side_chats()?', '0', 'clean shutdown'],
    [tauriLib, '"sidecar_window_state",\n    ]', '"sidecar_window_state", "side_chat_send",\n    ]', 'isolated tables'],
    [commands, 'app.send_side_chat(&main_thread, &input, false, &skill_opts.action_results, |_| {})', 'app.send(&main_thread, message, false, None, TurnOptions::default(), |_| {})', 'isolated tables'],
    [commands, 'app.side_chats.cancel_and_wait(main_thread_id).await;', '', 'clean shutdown'],
    [chat + 'SideChatPanel.tsx', "await sideChat.send(input)", "await call('chat_send', { input })", 'never mutates main chat'],
    [chat + 'SideChatPanel.tsx', 'locked: skillLocked', 'locked: undefined', 'isolated tables'],
    [chat + 'ChatPane.tsx', 'data-slot="popover-content"', 'data-slot="plain-box"', 'Airspace safety']
  ])('enforces side chat isolation, shutdown, and safety in %s', (path, from, to, why) => {
    expect(edited(path, from, to)).toContain(why)
  })

  it('keeps SideChatPanel and ChatNavigator out of the lightweight sidecar window bundle and CSS', () => {
    expect(after(sidecar + 'SidecarWindowApp.tsx', "import SideChatPanel from '../chat/SideChatPanel'\n" + repo.get(sidecar + 'SidecarWindowApp.tsx'))).toContain('sidecar window eagerly loads')
    expect(after(sidecar + 'SidecarWindowApp.tsx', "import ChatNavigator from '../chat/ChatNavigator'\n" + repo.get(sidecar + 'SidecarWindowApp.tsx'))).toContain('sidecar window eagerly loads')
    expect(edited('src/renderer/src/assets/sidecar.css', "@source '../components/chat/{Markdown,DeferredMarkdown,ChatCodeBlock}.tsx';", "@source '../components/chat';")).toContain('lazy browser styles')
  })
})

describe('Phase 12 CMD tab and chat menu', () => {
  const ui = 'src/renderer/src/components/'
  const pane = ui + 'sidecar/SidecarCmdPane.tsx'
  const first = (path, line) => after(path, line + '\n' + repo.get(path))
  it('keeps the terminal out of the sidecar window', () => {
    for (const path of ['SidecarWindowApp.tsx', 'SidecarContent.tsx', 'SidecarCards.tsx']) {
      expect(first(ui + 'sidecar/' + path, "import SidecarCmdPane from './SidecarCmdPane'")).toContain('sidecar window eagerly loads')
      expect(first(ui + 'sidecar/' + path, "import { Terminal } from '@xterm/xterm'")).toContain('sidecar window eagerly loads')
    }
    expect(edited('src/renderer/src/assets/sidecar.css', "@source not '../components/sidecar/SidecarCmd*.tsx';", '')).toContain('lazy CMD tab')
    expect(edited(ui + 'sidecar/SidecarPanels.tsx', "lazy(() => import('./SidecarCmdPane'))", 'Pane')).toContain('lazy CMD tab')
  })
  it.each([
    [pane, '      mounted = false\n', '      mounted = false\n      void sidecarCmd.close()\n', 'session outlives its tab'],
    [ui + 'sidecar/SidecarDock.tsx', '  const waiting =', '  void sidecarCmd.close()\n  const waiting =', 'only a button of the CMD tab'],
    ['src/renderer/src/lib/use-sidecar-cmd.ts', '        known = true\n        setCmdApprovals([', '        void sidecarCmd.approve(request.requestId)\n        known = true\n        setCmdApprovals([', 'only a button of the CMD tab'],
    [ui + 'chat/ChatPane.tsx', 'await sidecarCmd.paste(line, folder)', 'await sidecarCmd.exec({ command: line })', 'only a button of the CMD tab'],
    [ui + 'chat/ChatMenu.tsx', 'data-slot="popover-content" role="menu"', 'data-slot="box" role="menu"', 'chat menu over the browser']
  ])('rejects a change of %s that ends, runs or hides something unasked', (path, from, to, why) => {
    expect(edited(path, from, to)).toContain(why)
  })
})

describe('Impeccable polish', () => {
  const components = 'src/renderer/src/components/'
  const css = 'src/renderer/src/assets/main.css'
  const findCss = 'src/renderer/src/assets/chat-find.css'
  const commands = 'src-tauri/src/commands.rs'
  it.each([
    [components + 'bots/Orchestration.tsx', '            Keep open', '            ✓ Keep open', 'never as an emoji'],
    [components + 'shell/primitives.tsx', 'font-semibold text-muted-foreground', 'font-semibold text-muted-foreground/80', 'under 4.5:1'],
    [components + 'shell/primitives.tsx', 'px-1.5 py-1 select-none', 'px-1.5 select-none', 'keeps 360px'],
    [components + 'chat/SideChatPanel.tsx', "<AgentPicker\n                label=\"사이드 챗 에이전트\"\n                value={agentId}\n                disabled={!!skillLocked}", "<AgentPicker\n                label=\"사이드 챗 에이전트\"\n                value={agentId}\n                disabled={!!locked}", 'waits for a yes'],
    [components + 'chat/SideChatPanel.tsx', 'locked={skillLocked}', 'locked={locked}', 'waits for a yes'],
    [components + 'chat/AgentPicker.tsx', 'open={disabled ? false : open}', 'open={open}', 'waits for a yes'],
    [components + 'chat/ModelEffort.tsx', 'if (locked) setOpen(false)', '', 'waits for a yes'],
    [components + 'sidecar/SidecarBrowserChat.tsx', '{pickers(skillLocked)}', '{pickers(locked)}', 'waits for a yes'],
    [components + 'chat/ChatPane.tsx', 'clearSideChatDraft(deleting.id)', '', 'takes its side chat draft along'],
    [components + 'chat/ChatPane.tsx', "import { RailButtons } from './ChatRail'", "import { RailButtons } from './ChatRail'\nimport './SideChatPanel'", 'without loading the panel'],
    [commands, 'if app.side_chats.is_running(id) {', 'if false {', 'side chat is still running'],
    [commands, 'app.side_chats.guard_idle(id, || app.db.delete_thread(id))?;', 'app.db.delete_thread(id)?;', 'side chat is still running'],
    [commands, 'delete_thread_checked(&app, id)', 'app.db.delete_thread(id)', 'side chat is still running'],
    [commands, 'app.agents.is_running(t.id) || app.side_chats.is_running(t.id)', 'app.agents.is_running(t.id)', 'removing a worktree stops if a side chat is still running'],
    [commands, 'fn thread_delete_blocks_running_side_chat_and_cascades_cleanly_when_idle(', 'fn gone(', 'lost the regression test'],
    [components + 'chat/ChatNavigator.tsx', ' disabled={!ready}', '', 'would be taken away'],
    [components + 'sidecar/SidecarDock.tsx', 'flex-col overflow-x-hidden', 'flex-col', 'keeps 360px'],
    [components + 'sidecar/SidecarDock.tsx', 'flex-nowrap', 'flex-wrap', 'keeps 360px'],
    [css, '--sidecar-max-width: 288px;', '', 'keeps 360px'],
    [css, 'input::placeholder,\n  textarea::placeholder {\n    color: var(--muted-foreground);\n    opacity: 1;\n  }', '', 'placeholders stay at WCAG AA'],
    [components + 'sidecar/SidecarAskBar.tsx', 'placeholder:text-muted-foreground ', '', 'placeholders stay at WCAG AA'],
    [findCss, 'color: #ffffff;', 'color: inherit;', 'dark FindBar mark highlights'],
    ['src/renderer/src/assets/markdown-preview.css', 'display: flow-root;', 'display: block;', 'vertically contained above message footers'],
    ['src/renderer/src/assets/markdown-preview.css', '  overflow-y: hidden;\n  scrollbar-width: auto;', '  scrollbar-width: auto;', 'vertically contained above message footers'],
    ['src/renderer/src/assets/markdown-preview.css', '  overflow-x: scroll;', '  overflow-x: auto;', 'vertically contained above message footers'],
    [components + 'chat/Markdown.tsx', "box.setAttribute('data-hscroll', next)", '', 'reserve WebKit scrollbar height'],
    [components + 'chat/ChatPane.tsx', 'mx-auto flex min-w-0 max-w-(--chat-content-max-width) flex-col gap-5', 'mx-auto grid max-w-(--chat-content-max-width) grid-cols-1 gap-5', 'never overlap footers'],
    [components + 'chat/ChatPane.tsx', 'group/message flex min-w-0 scroll-mt-6 flex-col text-chat-foreground', 'group/message min-w-0 scroll-mt-6 text-chat-foreground', 'never overlap footers'],
    ['scripts/qa-scenes.js', 'cr.bottom > footerRect.top + 1', 'false', 'audits vertical non-overlap'],
    ['scripts/qa-impeccable-e2e.py', '"vertical_overlap_zero": len(vertical_overlaps) == 0', '"vertical_overlap_zero": True', 'enforces zero vertical overlap'],
    [css, 'select:focus-visible', 'select:focus', 'shows a focus ring'],
    ['src/renderer/src/assets/contrast.test.ts', 'keeps diff, warning badge, placeholder, and FindBar mark highlights at WCAG AA in %s', 'gone', 'lost the regression test'],
    [components + 'chat/SideChatPanel.test.tsx', 'closes open AgentPicker, ModePicker, and ModelPicker popovers immediately when locked becomes truthy', 'gone', 'lost the regression test']
  ])('rejects %s', (path, from, to, why) => {
    expect(edited(path, from, to)).toContain(why)
  })
})

describe('Phase 11B Post-Task Failure Guardrails (5 Pillars)', () => {
  const actions = 'crates/orca-lite-core/src/browser_actions.rs'
  const replay = 'src-tauri/src/browser_replay.rs'
  const dom = 'src-tauri/src/browser_dom.js'
  const cli = 'crates/orca-lite-cli/src/browser.rs'
  const sidecar = 'src/renderer/src/components/sidecar/'

  it.each([
    // Pillar 1: Failed/cancelled/aborted runs MUST NOT auto-mutate saved recordings
    [replay, 'if state.autonomous_used && !state.recovery_segments.is_empty() {', 'if false {', 'never auto-mutate saved recordings'],
    [replay, '    // --- Verified Completion & Closed-Loop Self-Hardening ---\n    if ctx.cancelled.load(Ordering::Acquire) {', '    // --- Verified Completion & Closed-Loop Self-Hardening ---\n    if false {', 'never auto-mutate saved recordings'],
    [replay, 'if mode == Some(ResumeMode::Abort) {', 'if mode == Some(ResumeMode::Abort) { let _ = browser_actions::apply_recovery_patch; ', 'never auto-mutate saved recordings'],
    [replay, 'let snap = cancel_playback_internal();', 'let _ = browser_actions::apply_recovery_patch; let snap = cancel_playback_internal();', 'never auto-mutate saved recordings'],
    [replay, 'fn browser_replay_cancelled_and_failed_autonomous_runs_never_mutate_saved_action(', 'fn gone(', 'lost the regression test'],
    [replay, 'fn browser_replay_wait_cancellation_after_autonomous_recovery_never_mutates_action(', 'fn gone(', 'lost the regression test'],
    // Pillar 2: Dangerous recovery patches blocked (origin expansion, url_pattern, file_input, vault:// tamper, secrets, dangerous schemes, sensitive) + CLI require_user
    [cli, 'orca_lite_core::require_user().map_err(invalid)?;\n            let config = Config::from_env().map_err(failed)?;\n            let restored = browser_actions::rollback', 'let config = Config::from_env().map_err(failed)?;\n            let restored = browser_actions::rollback', 'recovery patches block secret leaks'],
    [cli, 'orca_lite_core::require_user().map_err(invalid)?;\n            let config = Config::from_env().map_err(failed)?;\n            let updated = browser_actions::apply_pending_patch', 'let config = Config::from_env().map_err(failed)?;\n            let updated = browser_actions::apply_pending_patch', 'recovery patches block secret leaks'],
    [actions, 'push_reason("vault_step_modification_blocked");', '', 'recovery patches block secret leaks'],
    [actions, 'push_reason("secret_leak_blocked");', '', 'recovery patches block secret leaks'],
    [actions, 'push_reason("origin_expansion_blocked")', '()', 'recovery patches block secret leaks'],
    [actions, 'if let Some(pat) = anchor.url_pattern.as_deref().map(str::trim).filter(|s| !s.is_empty()) {', 'if let Some(pat) = Option::<&str>::None {', 'recovery patches block secret leaks'],
    [actions, 'push_reason("file_input_blocked");', '', 'recovery patches block secret leaks'],
    [actions, 'push_reason("dangerous_scheme_blocked")', '()', 'recovery patches block secret leaks'],
    [actions, 'push_reason("password_field_blocked")', '()', 'recovery patches block secret leaks'],
    [actions, 'push_reason("sensitive_action_blocked");', '', 'recovery patches block secret leaks'],
    [actions, 'if original.recovery_mode == RecoveryMode::Manual {', 'if false {', 'recovery patches block secret leaks'],
    [actions, 'if !hard_blocked.is_empty() {', 'if false {', 'recovery patches block secret leaks'],
    [actions, 'if !confirm_sensitive {', 'if false {', 'recovery patches block secret leaks'],
    [actions, 'fn browser_action_recovery_patch_validator_blocks_all_unsafe_mutations(', 'fn gone(', 'lost the regression test'],
    // Pillar 3: Autonomous loop caps, AutonomousLoopGuard, <untrusted_web_content> wrapping, raw password scrub, top-of-loop origin check, DismissPopup guard, password screenshot skip, sensitive takeover
    [actions, 'pub const HARD_MAX_AI_ACTIONS_PER_STEP: usize = 12;', 'pub const HARD_MAX_AI_ACTIONS_PER_STEP: usize = 999;', 'autonomous AI loop enforces'],
    [actions, '*count >= self.max_per_step || self.total >= self.max_per_run', 'false', 'autonomous AI loop enforces'],
    [actions, 'if *seen >= 2 {', 'if *seen >= 99 {', 'autonomous AI loop enforces'],
    [replay, '<untrusted_web_content>\\n{}\\n</untrusted_web_content>', '{}', 'autonomous AI loop enforces'],
    [replay, 'st.remove("value");', '', 'autonomous AI loop enforces'],
    [replay, 'redact_value(&mut raw);', '', 'autonomous AI loop enforces'],
    [replay, 'let live = ctx.driver.page_info().await?;\n                if let Err(reason) = verify_origin(&state.action.allowed_origins, &live) {', 'let live = ctx.driver.page_info().await?;\n                if let Err(reason) = Ok::<(), &str>(()) {', 'autonomous AI loop enforces'],
    [replay, 'if !obs.has_password_field {', 'if true {', 'autonomous AI loop enforces'],
    [replay, 'if browser_actions::is_sensitive_action_text(&sens_text) {', 'if false {', 'autonomous AI loop enforces'],
    [replay, 'if let Err(reason) = verify_origin(&state.action.allowed_origins, &after) {\n                                        let code = if reason == "origin_mismatch" {\n                                            "cross_origin_redirect"\n                                        } else {\n                                            reason\n                                        };\n                                        let (_, payload) = finish_with(\n                                            "blocked",\n                                            i,\n                                            &after,\n                                            Some(code),\n                                            Some("Popup dismissal', 'if let Err(reason) = Ok::<(), &str>(()) {\n                                        let code = reason;\n                                        let (_, payload) = finish_with(\n                                            "blocked",\n                                            i,\n                                            &after,\n                                            Some(code),\n                                            Some("Popup dismissal', 'autonomous AI loop enforces'],
    [actions, 'fn browser_action_autonomous_loop_guard_enforces_caps_and_cycle_detection(', 'fn gone(', 'lost the regression test'],
    // Pillar 4: Visible-first observation (0B password values) & lossless version rollback
    [dom, 'const el = raw[domIdx]\n      if (!strictVisible(el)) continue', 'const el = raw[domIdx]', 'visible-first observation masks password values'],
    [dom, 'const tier = inModal && inViewport ? 0 : inViewport ? 1 : nearViewport ? 2 : 3', 'const tier = 0', 'visible-first observation masks password values'],
    [dom, 'if (sensitive) {\n          st.sensitive = true\n        } else', 'if (false) { st.sensitive = true } else', 'visible-first observation masks password values'],
    [dom, "const hasPasswordField = Array.from(document.querySelectorAll('input,textarea,[contenteditable],[data-sensitive]')).some((el) => strictVisible(el) && isSensitiveField(el))", 'const hasPasswordField = false', 'visible-first observation masks password values'],
    [actions, 'no_secret(&json!(&backup))?;', '', 'version backups restore losslessly'],
    [actions, 'action.steps = backup.steps;', '', 'version backups restore losslessly'],
    [actions, 'fn browser_action_recovery_auto_apply_backup_and_lossless_rollback(', 'fn gone(', 'lost the regression test'],
    // Pillar 5: Bundle <= 30 MB, RAM budgets, lazy sidecar CSS/window boundary
    ['scripts/qa-launch.py', 'if size > 30 * MB:', 'if size > 100 * MB:', 'bundle <= 30 MB'],
    ['scripts/qa-launch.py', 'if middle["memory"]["footprintMb"] > 130:', 'if middle["memory"]["footprintMb"] > 500:', 'bundle <= 30 MB'],
    ['scripts/qa-sidecar.py', 'LIMIT_MB = 135', 'LIMIT_MB = 500', 'bundle <= 30 MB']
  ])('enforces %s (%s)', (path, from, to, why) => {
    expect(edited(path, from, to)).toContain(why)
  })

  it('blocks eager SidecarBrowserRun import in lightweight SidecarWindowApp', () => {
    expect(after(sidecar + 'SidecarWindowApp.tsx', "import './SidecarBrowserRun'\n" + repo.get(sidecar + 'SidecarWindowApp.tsx'))).toContain('sidecar window eagerly loads')
  })
})

describe('Phase 12 Post-Task Failure Guardrails (5 Pillars)', () => {
  const reveal = 'crates/orca-lite-core/src/reveal.rs'
  const cmdCore = 'crates/orca-lite-core/src/sidecar_cmd.rs'
  const cmdTauri = 'src-tauri/src/sidecar_cmd.rs'
  const cmdCli = 'crates/orca-lite-cli/src/cmd.rs'
  const usage = 'crates/orca-lite-core/src/usage.rs'
  const perf = 'src/renderer/src/lib/perf.ts'
  const ui = 'src/renderer/src/components/'

  it.each([
    // Pillar 1: Reveal path/command injection, macOS bundle reveal safety, & safe CMD paste
    [reveal, 'if trimmed.contains(\'`\') || trimmed.contains("$(") {', 'if false {', 'blocks reveal path/scheme/traversal injection'],
    [reveal, 'if has_parent_traversal(trimmed) {', 'if false {', 'blocks reveal path/scheme/traversal injection'],
    [reveal, 'if !real.starts_with(&canonical_fallback) {', 'if false {', 'blocks reveal path/scheme/traversal injection'],
    [reveal, 'has_bundle_ext || path.join("Contents").join("Info.plist").exists()', 'false', 'blocks reveal path/scheme/traversal injection'],
    [reveal, 'if is_file || is_macos_bundle(path) {\n        vec!["-R", "--", path_str]', 'if is_file {\n        vec!["-R", "--", path_str]', 'blocks reveal path/scheme/traversal injection'],
    [reveal, 'let reveal_as_item = real.is_file() || is_macos_bundle(&real);', 'let reveal_as_item = real.is_file();', 'blocks reveal path/scheme/traversal injection'],
    [cmdCore, 'if code <= 0x1F || code == 0x7F || (0x80..=0x9F).contains(&code)', 'if false', 'strips CMD paste control characters'],
    [cmdTauri, 'active.session.write_raw(sanitized.text.as_bytes())?;', 'active.session.write_raw(format!("{}\\n", sanitized.text).as_bytes())?;', 'without auto-execution'],
    ['src/renderer/src/lib/chat-selection.ts', 'return httpAddress(address) ? address : null', 'return address', 'blocks reveal path/scheme/traversal injection'],
    // Pillar 2: TPS zero-division / NaN / Infinity / fake-number blocking
    [usage, 'if tokens == 0 || ms == 0 {', 'if false {', 'zero-duration division, NaN/Infinity'],
    [usage, 'if !succeeded && !streaming {', 'if false {', 'zero-duration division, NaN/Infinity'],
    [perf, 'Number.isFinite(value) && value >= 0', 'true', 'zero-duration division, NaN/Infinity'],
    [perf, 'isCount(cached) && isCount(percent) && percent <= 100', 'true', 'zero-duration division, NaN/Infinity'],
    // Pillar 3: Sidecar CMD AccessMode, R2 hardening (quote/git bypass, workspace_root=None fail-closed, active-turn clamp, side-chat fail-closed, cwd sync, nonexistent cwd, Base64 PS sentinel, peer_cred UID)
    [cmdCli, 'let is_side_chat = std::env::var("ORCA_LITE_SIDE_CHAT")', 'let is_side_chat = Err::<String, ()>(())', 'enforces Sidecar CMD AccessMode'],
    [cmdCli, 'arg == "--mode" || arg.starts_with("--mode=")', 'false', 'blocks CLI mode spoofing'],
    [cmdCore, '#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]', '#[serde(tag = "action", rename_all = "snake_case")]', 'blocks CLI mode spoofing'],
    [cmdCore, 'let raw_segments = extract_command_segments(trimmed);', 'let raw_segments: Vec<Vec<String>> = vec![];', 'enforces Sidecar CMD AccessMode'],
    [cmdCore, 'nested_fragments.push(frag);', '', 'enforces Sidecar CMD AccessMode'],
    [cmdCore, 'if arg == "-C"', 'if false', 'enforces Sidecar CMD AccessMode'],
    [cmdCore, 'let b64 = encode_base64(normalized.as_bytes());', 'let b64 = String::new();', 'enforces Sidecar CMD AccessMode'],
    [cmdCore, 'Set-Location -LiteralPath \'{sq_dir}\' -ErrorAction Stop;', 'Set-Location -LiteralPath \'{sq_dir}\';', 'enforces Sidecar CMD AccessMode'],
    [cmdCore, 'format!("if cd -- {sq_dir}; then {eval_expr}; __olc_rc=$?; else __olc_rc=$?; fi;")', 'format!("cd -- {sq_dir} && {eval_expr}; __olc_rc=$?;")', 'enforces Sidecar CMD AccessMode'],
    [cmdCore, 'stream.peer_cred().ok().is_some_and(|cred| {', 'true || stream.peer_addr().ok().is_some_and(|_| {', 'enforces Sidecar CMD AccessMode'],
    [cmdTauri, 'pub fn approve(&self, request_id: &str) -> Res<()> {\n        orca_lite_core::require_user()?;', 'pub fn approve(&self, request_id: &str) -> Res<()> {', 'and self-approval'],
    [cmdTauri, '.then(tauri::async_runtime::handle);', '.then(|| panic!());', 'enforces Sidecar CMD AccessMode'],
    [cmdTauri, '.is_none_or(|root| !is_within_workspace(Path::new(&exec_cwd), root));', '.is_some_and(|root| !is_within_workspace(Path::new(&exec_cwd), root));', 'enforces Sidecar CMD AccessMode'],
    [cmdTauri, 'if access_mode == AccessMode::Read {', 'if false {', 'enforces Sidecar CMD AccessMode'],
    [cmdTauri, 'if !Path::new(&exec_cwd).is_dir() {', 'if false {', 'enforces Sidecar CMD AccessMode'],
    [cmdTauri, 'AccessMode::Ask => true,', 'AccessMode::Ask => false,', 'enforces Sidecar CMD AccessMode'],
    [cmdTauri, 'AccessMode::Edit => danger.dangerous || out_of_workspace,', 'AccessMode::Edit => false,', 'enforces Sidecar CMD AccessMode'],
    [cmdTauri, 'active.cwd = exec_cwd.to_string();\n            (\n                Arc::clone(&active.session),\n                Arc::clone(&active.exec_tap),\n                Some(PathBuf::from(exec_cwd)),\n            )', 'let needs_cd = active.cwd != exec_cwd;\n            (\n                Arc::clone(&active.session),\n                Arc::clone(&active.exec_tap),\n                needs_cd.then(|| PathBuf::from(exec_cwd)),\n            )', 'enforces Sidecar CMD AccessMode'],
    [cmdTauri, 'if is_side_chat {\n            return (AccessMode::Read, None);\n        }', '', 'enforces Sidecar CMD AccessMode'],
    [cmdTauri, 'if is_agent && thread_id.is_none() && bot.is_none() {\n            return (AccessMode::Read, None);\n        }', '', 'enforces Sidecar CMD AccessMode'],
    [cmdTauri, 'let active_floor = self.agents.most_restrictive_active_access();', 'let active_floor: Option<AccessMode> = None;', 'enforces Sidecar CMD AccessMode'],
    [cmdTauri, 'vars.retain(|(k, _)| !child_env::is_stale_dir(k));', '', 'strips stale dirs'],
    [cmdTauri, 'drain_pending_dispose_escalations(&[Arc::clone(&active.session)]);', '', 'leaves zero orphan processes'],
    ['src-tauri/src/lib.rs', '"sidecar_window_set", "sidecar_window_state",', '"sidecar_window_set", "sidecar_window_state", "sidecar_cmd_approve",', 'enforces Sidecar CMD AccessMode'],
    // Pillar 4: Main/bot header Sidecar toggle icon & 900px 0px overflow
    [ui + 'workspace/WorkspacePage.tsx', '<SidecarToggle />', '', 'exposes header Sidecar toggle icons'],
    [ui + 'bots/BotsPage.tsx', '<SidecarToggle />', '', 'exposes header Sidecar toggle icons'],
    [ui + 'shell/StatusBar.tsx', 'flex h-4 items-center gap-4 overflow-hidden whitespace-nowrap', 'flex h-4 items-center gap-4', '0px narrow overflow'],
    // Pillar 5: macOS/Windows compatibility & regression test retention
    [cmdCore, 'pub const POWERSHELL_UTF8_INIT:', 'const REMOVED_INIT:', 'macOS/Windows shell'],
    [reveal, 'child_env::drop_stale_dirs(&mut explorer);', '', 'file-manager compatibility'],
    [cmdCore, 'fn danger_classifier_catches_quote_wrapped_and_git_global_flag_bypasses(', 'fn gone(', 'lost the regression test'],
    [cmdCore, 'fn sentinel_command_handles_semicolon_multiline_bad_cwd_and_single_line_powershell_base64(', 'fn gone(', 'lost the regression test'],
    [reveal, 'fn reveals_macos_bundles_with_finder_r_flag_and_never_launches(', 'fn gone(', 'lost the regression test'],
    [cmdTauri, 'fn sidecar_cmd_enforces_read_deny_ask_approval_edit_danger_gate_and_full_audit(', 'fn gone(', 'lost the regression test'],
    [cmdTauri, 'fn sidecar_cmd_edit_workspace_none_fails_closed_and_active_turn_clamps_spoofing(', 'fn gone(', 'lost the regression test'],
    [cmdTauri, 'fn sidecar_cmd_always_syncs_cwd_handles_semicolon_syntax_and_rejects_missing_cwd(', 'fn gone(', 'lost the regression test'],
    [reveal, 'fn blocks_shell_injection_schemes_unc_flags_control_chars_and_traversal(', 'fn gone(', 'lost the regression test'],
    [usage, 'fn perf_metrics_blocks_zero_duration_negative_clock_nan_infinity_and_turn_errors(', 'fn gone(', 'lost the regression test'],
    // R3: Built-in browser close race guardrails
    [ui + 'sidecar/SidecarBrowser.tsx', 'setState((prev) => (prev ? { ...prev, open: false } : prev))', '', 'browser close clears open state before IPC'],
    [ui + 'sidecar/SidecarBrowser.tsx', 'if ((closing.current || ending.current) && text === CLOSED_ERROR) return', '', 'suppresses close-race UI errors'],
    [ui + 'sidecar/SidecarBrowser.tsx', 'if (ending.current && value.open) return', '', 'browser close clears open state before IPC'],
    [ui + 'sidecar/SidecarBrowser.tsx', 'if (!open || closing.current) return', '', 'browser close clears open state before IPC'],
    ['src-tauri/src/sidecar_browser.rs', 'let Some(browser) = current() else {\n        return Ok(None);\n    };', 'let browser = active()?;', 'closed layout/visibility/annotations idempotent'],
    ['src-tauri/src/sidecar_browser.rs', 'let Some(browser) = current() else {\n        return Ok(false);\n    };', 'let browser = active()?;', 'closed layout/visibility/annotations idempotent'],
    ['src-tauri/src/sidecar_browser.rs', 'if current().is_none() {\n        return Ok(State::default().wrap(json!({"annotations": []}), false));\n    }', 'let _ = active()?;', 'closed layout/visibility/annotations idempotent'],
    ['src-tauri/src/sidecar_browser.rs', 'fn browser_closed_layout_visibility_and_annotations_are_idempotent_noops(', 'fn gone(', 'lost the regression test'],
    [ui + 'sidecar/SidecarBrowserLifecycle.test.tsx', 'clears open state before closing and ignores close-race errors from in-flight viewport and annotation calls', 'gone', 'lost the regression test']
  ])('enforces %s (%s)', (path, from, to, why) => {
    expect(edited(path, from, to)).toContain(why)
  })
})

describe('Windows portable size (30 MiB)', () => {
  const smoke = 'scripts/windows-smoke.ps1'
  const profile = 'keeps the release profile that builds small programs'
  const limit = 'prints the size of every program and the total, then holds them to 30 MiB'

  it.each([
    ['Cargo.toml', 'opt-level = "z"', 'opt-level = 3', profile],
    ['Cargo.toml', 'opt-level = "z"', '# opt-level = "z"', profile],
    ['Cargo.toml', 'lto = true', 'lto = "thin"', profile],
    ['Cargo.toml', 'codegen-units = 1', 'codegen-units = 16', profile],
    ['Cargo.toml', 'strip = true', 'strip = false', profile],
    [smoke, 'if ($bytes -gt 30MB)', 'if ($bytes -gt 40MB)', limit],
    [smoke, "if ($bytes -gt 30MB) { throw 'Portable programs exceed 30 MiB' }", '', limit],
    [smoke, "if ($bytes -gt 30MB) { throw 'Portable programs exceed 30 MiB' }", "# if ($bytes -gt 30MB) { throw 'Portable programs exceed 30 MiB' }", limit],
    [smoke, "'orca-lite.exe', 'orca-lite-daemon.exe', ", "'orca-lite.exe', ", limit],
    [smoke, '  $bytes += $item.Length\n', '', limit],
    [smoke, "  Write-Host ('{0}: {1} bytes", "  # Write-Host ('{0}: {1} bytes", limit],
    [smoke, "Write-Host ('Portable programs: {0} bytes", "# Write-Host ('Portable programs: {0} bytes", limit],
    [smoke, '-or $file.Length -gt 30MB', '', 'holds the installer and the archive to 30 MiB'],
    [smoke, '} catch {', '} catch [System.OperationCanceledException] {', 'names the first failure before the clean-up can hide it'],
    ['src-tauri/tauri.conf.json', '"removeUnusedCommands": true', '"removeUnusedCommands": false', 'leaves out the commands of Tauri that no capability allows'],
    ['src-tauri/src/ipc.rs', 'self.respond_boxed(Box::pin(reply));', 'self.0.respond_async_serialized(reply);', 'one task type for all commands'],
    ['src-tauri/src/commands.rs', '#[tauri::command(async, root = "crate")]', '#[tauri::command(async)]', 'one task type for all commands']
  ])('enforces %s (%s)', (path, from, to, why) => {
    expect(edited(path, from, to)).toContain(why)
  })
})
