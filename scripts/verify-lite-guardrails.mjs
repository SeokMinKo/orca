#!/usr/bin/env node
// Fails when a removed feature, private data or a bug fixed once comes back into any file that is tracked or about to be.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

/** The removal matrix and this checker have to name what they forbid. Nothing else may. */
const EXEMPT = new Set(['README.md', 'scripts/verify-lite-guardrails.mjs', 'scripts/verify-lite-guardrails.test.mjs'])

const FORBIDDEN_PATHS = [
  /^(mobile|cloud|Casks|patches|skills|skill-guides)\//i,
  /^src\/(main|preload|cli|packages|wsl-guest)\//i,
  /^config\/patches\//i,
  /emulator|serve-sim|orca-jira|orca-linear|jira-tickets|linear-tickets|browser-pane|phone-account-access/i,
  /^\.github\/(?!workflows\/build-windows\.yml$)/i,
  /connector-cloud|connector-avatars|local-connectors|docs\/connectors|mobile-terminal-shortcut-bar|pet-window/i
]
const GENERATED_PATHS = /(^|\/)(node_modules|target|dist|gen|__pycache__)\//
/** Agent instructions: a tracked copy would steer whoever works in this repository. */
const AGENT_FILES = /(^|\/)(SOUL\.md|MEMORY\.md|CLAUDE\.md|bot\.json)$|.\/AGENTS\.md$/i
const AGENTS_MD_SHA256 = 'ad5c49578409c4b70aa9763247368280c063350ac124968ff5ea4744bfae8160'
/** native/computer-use-windows/runtime.ps1 as it is in the original at 7c405dda43. */
const RUNTIME_PS1_SHA256 = '0d409ac29aa24cd7903521f3d25292bc41a89589d41ca30608a7bbaabbb14b3e'

/** Matched as whole words of a package, crate, import or file name. */
const FORBIDDEN_MODULES = [
  'electron', 'electron-vite', 'electron-updater', 'playwright', 'slack', 'telegram', 'lark', 'imessage', 'composio',
  'webhook', 'webhooks', 'speech', 'dictation', 'transcribe-cpp', 'managed-server', 'managed-runtime',
  'managed-data-accounts', 'ephemeral-vm', 'remote-policies', 'remote-layout-snapshot', 'host-oauth', 'machine-identity', 'telemetry',
  'posthog', 'sentry', 'crash-reporting', 'star-nag', 'updater', 'linear', 'jira', 'bitbucket', 'gitlab', 'gitea',
  'azure-devops', 'google', 'googleapis', 'ssh', 'ssh2', 'russh', 'node-pty', 'mobile', 'emulator', 'onboarding'
]
const asWords = (name) => `-${name.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase().replace(/[^a-z0-9]+/g, '-')}-`
export const forbiddenModule = (name) => FORBIDDEN_MODULES.find((module) => asWords(name).includes(`-${module}-`))

const SECRETS = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['cloud key', /\b(AKIA|ASIA)[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}\b/],
  ['service token', /\b(ghp|gho|ghs|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_\w{40,}|\bxox[abprs]-[\w-]{10,}|\bsk-[A-Za-z0-9_-]{24,}|\blin_api_\w{20,}/],
  ['home folder of a person', /\/(Users|home)\/[a-z][\w.-]*\/|\/Users\/lov2fn/i],
  ["the original app's data", /[~/"'`]\.orca(?![\w-])|Application Support\/orca(?![\w-])/i]
]
/** Schemas, license texts and source credits. None of them is ever requested. */
const ALLOWED_HOSTS = new Set([
  'ipc.localhost', '127.0.0.1', 'tauri.localhost', 'www.w3.org', 'schema.tauri.app', 'ui.shadcn.com', 'json-schema.org', 'github.com', 'scripts.sil.org', 'ryanlmcintyre.com'
])
const LOCK_SOURCES = {
  'package-lock.json': [/"resolved": "([^"]+)"/g, 'https://registry.npmjs.org/'],
  'Cargo.lock': [/^source = "([^"]+)"/gm, 'registry+https://github.com/rust-lang/crates.io-index']
}

const CAPABILITIES = [
  'core:event:allow-listen', 'core:event:allow-unlisten', 'core:window:allow-start-dragging', 'core:window:allow-internal-toggle-maximize'
]
const WINDOWS = ['main', 'sidecar']
/** The flags that switch off a CLI's own limits. `full_access` in agents.rs is their only home. */
const UNLIMITED = /dangerously|bypassPermissions|yolo|danger-full-access|--mode(?:=|["']\s*,\s*["'])auto\b/i
/** Each one was a real defect or a promise the app makes; see the message. */
const BANNED_CODE = [
  [/^src\/renderer\/src\/components\/(?!.*\.test\.tsx$).*\.tsx$/, /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/u, 'Impeccable: draw an icon as SVG, never as an emoji or a glyph'],
  [/^src\/renderer\/src\/components\/(?!.*\.test\.tsx$).*\.tsx$/, /\btext-muted-foreground\/\d/, 'Impeccable: muted text at less than full strength is under 4.5:1'],
  [/^src\/renderer\/src\/(?:lib\/browser\.ts|components\/(?:sidecar\/SidecarBrowser\w*|settings\/Browser\w+|chat\/ActionResults)\.tsx)$/, /\b(?:console\.\w+|log|report|(?:local|session)Storage\.setItem|browser\.chatSend|JSON\.stringify)\s*\([^)]*\b(?:password|secret|field\.value)\b/i, 'Phase 10A credential sink'],
  [/^src-tauri\/src\/.*\.rs$/, /\badd_child\s*\(|\bWebviewBuilder\s*::\s*new\s*\(/, 'Phase 9 direct wry child only'],
  [/^src\/renderer\/src\/(?:.*\.(?:test|spec)|(?:.*\/)?test-[^/]+)\.tsx?$/, /\b(?:settle|sleep|delay)\s*\(\s*\d|\bsetTimeout\s*\([^,]*,\s*\d/, 'wait for a rendered condition with until() instead of sleeping through Suspense'],
  [/^src\/renderer\/src\/(?!components\/skills\/)/, /\blocal\s*\.\s*inspect\s*\(/, 'never invoke the inspector outside the explicit tools view'],
  [/^(?:crates\/orca-lite-(?:daemon|core)\/src\/(?!update\.rs$)|src-tauri\/src\/(?!commands\.rs$))/, /\bupdate\s*::\s*check\b|\buse\s+[^;]*\bupdate::|\bupdate_check\s*\(/, 'Phase 7 release checks require an explicit user action'],
  [/^(crates\/orca-lite-daemon\/|crates\/orca-lite-core\/src\/(?!skills\.rs$)|src-tauri\/src\/(?!commands\.rs$)|src\/renderer\/(?!src\/lib\/local\.ts$))/, /\bmcp_http\s*::|\binspect_mcp_server\s*\(|\b(?:invoke|call)(?:<[^>]+>)?\(\s*['"]inspect_mcp_server['"]/, 'never start the MCP inspector in a background loop'],
  [/^src-tauri\/src\/.*\.rs$/, /#\[tauri::command(?![^\]]*\broot = "crate")/, 'one task type for all commands: write root = "crate", or each command adds its own copy of the tokio task'],
  [/^(src-tauri|crates\/[^/]+|native\/[^/]+)\/src\//, /\bcmd(?:\.exe)?\b[\s\S]{0,60}?\/c\b[\s\S]{0,60}?\bstart\b/i, 'cmd reads an address as commands; open links with ShellExecuteW'],
  [/^scripts\/.*\.ps1$/, /['"](?:npm|npx)(?:\.ps1)?['"]/, "the PowerShell wrapper of npm parses the caller's source again to find the arguments; call npm.cmd or npx.cmd"],
  [/\.css$/, /--app-layout-modal-blur/, 'an inherited custom property left the window blurred after a dialog closed; use the plain rule'],
  [/^(src-tauri|crates\/[^/]+|native\/(?:orca-terminal-host|orca-sidecar))\/src\//, /"-D"|"--delete", "--force"/, 'force-deleting a branch drops unmerged commits; use -d'],
  [/^(src-tauri|crates\/[^/]+|native\/(?:orca-terminal-host|orca-sidecar))\/src\//, UNLIMITED, "never switch off an agent's own permission checks"],
  [/^(src-tauri|crates\/[^/]+)\/src\//, /\bunwrap_or(?:_else)?\((?:\|\| ?)?"full"|#\[default\]\s*Full\b/, 'full access is chosen by the user, never a default'],
  [/^src\/renderer\/src\/(?!.*\.test\.tsx?$)/, /useState(?:<[^>]*>)?\(\s*'full'|\bmode: 'full'|\?\? 'full'/, 'full access is chosen by the user, never a default'],
  [/^(src-tauri|crates\/[^/]+|native\/(?:orca-terminal-host|orca-sidecar))\/src\//, /\.envs\(\s*(?:std::)?env::vars/, 'our own environment holds the folder of our parent; pass ChildEnv::vars'],
  [/^(src-tauri|crates\/[^/]+|native\/(?:orca-terminal-host|orca-sidecar))\/src\//, /RegexBuilder::new\((?![\s\S]{0,200}multi_line\(true\))/, 'without multi_line, ^ and $ miss every line but the first'],
  [/^(?!crates\/orca-lite-core\/src\/platform_(?:unix|windows)\.rs$)(?:crates|src-tauri)\/.*\.rs$/, /(?<!\bplatform::)\bcanonicalize\b/, 'on Windows the plain call gives \\\\?\\C:\\x, which matches no other path; use orca_lite_core::platform::canonicalize'],
  [/^src\/renderer\/src\/(?:App\.tsx|components\/(?!ui\/))/, /\bmetaKey\b|⌘|this Mac\b|\bFinder\b/, 'other systems have other keys and names; ask lib/keyboard/shortcut-platform'],
  [/^src\/renderer\/src\/components\/git\/Review\.tsx$/, /\bmode\s*:\s*(['"])\s*read\s*\1/, 'use the selected review chat mode'],
  [/^src\/renderer\/(?!.*\.test\.tsx?$)/, /allow-same-origin/, 'a frame of the same origin could reach the app and lift its own sandbox'],
  [/^src\/renderer\/src\/(?:lib\/(?:textHighlight|chat-outline|chat-jump)\.ts|components\/chat\/(?:FindBar|Marked|ChatNavigator|ChatSearch)\.tsx)$/, /\bRegExp\s*\(|\.(?:search|match|matchAll)\(\s*(?:query|needle|typed)\b/, 'what the user searches for is text and never a pattern; use findMatches'],
  [/^crates\/orca-lite-core\/src\/chat_search\.rs$/, /\bRegex(?:Builder)?::new\s*\(/, 'Wave B chat search uses literal matching only, never regex (ReDoS guard)'],
  [/^crates\/orca-lite-core\/src\/chat_search\.rs$/, /format!\s*\(\s*"[^"]*\b(?:SELECT|FROM|WHERE|MATCH|LIKE)\b/i, 'Wave B SQLite chat search must bind parameters, never interpolate SQL'],
  [/^src\/renderer\/src\/(?!lib\/sidecar-cmd\.ts$|components\/sidecar\/SidecarCmdPane\.tsx$|.*\.test\.tsx?$)/, /sidecar_cmd_(?:approve|exec|close)\b|\bsidecarCmd\.(?:approve|exec|close)\b/, 'only a button of the CMD tab approves a command or ends its session'],
  [/^src\/renderer\/src\/components\/chat\/SideChatPanel\.tsx$/, /['"](?:chat_send|chat_submit|chat_steer_waiting|chat_queue_recover|thread_update|thread_model_set)['"]/, 'Wave B side chat never mutates main chat messages or thread settings'],
  [/^src\/renderer\//, /dangerouslySetInnerHTML|\b(?:inner|outer)HTML\b|\binsertAdjacentHTML\b/, 'text from a command, an agent or a file is never markup; render elements'],
  [/^(?!crates\/orca-lite-(?:daemon|cli)\/|crates\/orca-lite-core\/(?:src\/(?:lib|statusline)|tests\/stale_dirs)\.rs$|src-tauri\/src\/(?:lib|commands)\.rs$)(?:crates|src-tauri|native)\/.*\.rs$/, /status_?line/i, 'a repository must not bring a status line command; it comes only from the settings of the app'],
  [/^src\/renderer\//, /\bMap\.groupBy|Object\.groupBy/, 'missing before Safari 17.4; macOS 13 has 16'],
  [/^src\/renderer\//, /\bfetch\s*\(|XMLHttpRequest|WebSocket\s*\(|sendBeacon|EventSource\s*\(/, 'the page never talks to a network'],
  [/^(?!crates\/orca-lite-core\/src\/(?:mcp_http|update|opencode)\.rs$)(src-tauri|crates\/[^/]+|native\/(?:orca-terminal-host|orca-sidecar))\/src\//, /\breqwest|\bhyper::|\bureq\b|TcpStream|TcpListener|UdpSocket/, 'the core never talks to a network'],
  [/^crates\/orca-lite-daemon\//, /\bumask\(/, "the mask belongs to the whole process, so two threads changing it leave it wrong; give each file its mode"],
  [/^native\/computer-use-macos\//, /stablyai|github\.electron|isElectronSidecar|isBunSidecar/i, 'the helper trusts only the programs of this app']
]

/** Rust that ships: without whole-line comments and the tests at the end. A `mod tests;` at the top ends nothing. */
const shipped = (source) => source.split(/^#\[cfg\((?:all\()?test\b.*\n(?:pub(?:\([^)]*\))? )?mod \w+ \{/m)[0].replace(/^\s*\/\/.*\n/gm, '')
/** The function named `name`, up to the brace that closes it at its own indentation. */
const rustFn = (source, name) => new RegExp(`^( *)(?:pub(?:\\([^)]*\\))? )?(?:async )?fn ${name}\\b[\\s\\S]*?\\n\\1}`, 'm').exec(shipped(source))?.[0] ?? ''

const CORE = 'crates/orca-lite-core/src/'
const COMPONENTS = 'src/renderer/src/components/'
const PANEL_FRAME = COMPONENTS + 'sidecar/SidecarPanelFrame.tsx'
const SIDECAR_LIB = 'src/renderer/src/lib/sidecar.ts'
const SIDECAR_IPC = [
  'sidecar_list', 'sidecar_read', 'sidecar_trust', 'sidecar_install', 'sidecar_remove', 'sidecar_set_enabled',
  'sidecar_reorder', 'sidecar_validate', 'sidecar_pick', 'sidecar_refresh', 'sidecar_run_action', 'sidecar_panel',
  'sidecar_context', 'sidecar_panel_effect', 'sidecar_window_state', 'sidecar_window_set'
]
const PANEL_REQUESTS = ['getContext', 'getData', 'refresh', 'askBot', 'openExternal', 'invokeAction']

function checkSidecarFrames(path, source, fail) {
  const frames = [...source.matchAll(/<iframe\b([^>]*?)(?:\/>|>)/g)].map(([, attrs]) => attrs)
  const names = (attrs, name) => [...attrs.matchAll(new RegExp('\\b' + name + '\\s*=', 'gi'))].length
  const sealed = (attrs, sandbox) => names(attrs, 'sandbox') === 1 && attrs.includes('sandbox="' + sandbox + '"') &&
    names(attrs, 'src') === 0 && names(attrs, 'srcDoc') <= 1 && !/\{\s*\.\.\.|allow-(same-origin|top-navigation|popups|forms|modals)/.test(attrs)
  if (path === PANEL_FRAME) {
    if (frames.length !== 1 || !frames.every((attrs) =>
      sealed(attrs, 'allow-scripts') && names(attrs, 'referrerPolicy') === 1 && /referrerPolicy="no-referrer"/.test(attrs) &&
      names(attrs, 'srcDoc') === 1 && /\bsrcDoc=\{documentHtml\}/.test(attrs))) {
      fail(path, 'panel iframe attributes must use one script-only sandbox, no referrer and local srcDoc')
    }
  } else if (frames.some((attrs) => !sealed(attrs, ''))) {
    fail(path, 'a sidecar page runs nothing; keep its sandbox empty and use local srcDoc')
  }
}

function checkSidecarPlatform(text, fail) {
  const frame = text(PANEL_FRAME)
  const lib = text(SIDECAR_LIB)
  const cases = [...frame.matchAll(/^\s*case '([^']+)':/gm)].map(([, method]) => method)
  if (!isDeepStrictEqual(cases, PANEL_REQUESTS) ||
      !/event\.source !== iframeRef\.current\?\.contentWindow \|\| event\.origin !== 'null'\) return/.test(frame) ||
      !/request\.protocol !== PANEL_PROTOCOL \|\| typeof request\.method !== 'string'\) return/.test(frame) ||
      !/if \(!sidecar\.permissions\.actions\.includes\(id\)\) throw/.test(frame) ||
      !/const result = await runSidecarAction\(sidecar, id\)/.test(frame) ||
      !/case 'invokeAction': \{\s*requireParams\(params, 'id'\)/.test(frame) ||
      !/const PANEL_PROTOCOL = 'orca-sidecar-panel\/v1'/.test(lib) ||
      !/call<ActionResult>\('sidecar_run_action', \{ id: sidecar\.id, actionId: id, sha256: sidecar\.sha256 \}\)/.test(lib) ||
      /__TAURI__|__TAURI_INTERNALS__|(?<!\.)\bcall(?:<[^>]+>)?\((?!\s*['"])/.test(frame)) {
    fail(PANEL_FRAME, 'panel bridge boundary requires an opaque source, fixed protocol, declared action IDs and the five allowed requests')
  }

  for (const file of ['SidecarDock.tsx', 'SidecarWindowApp.tsx']) {
    const path = COMPONENTS + 'sidecar/' + file
    const page = text(path)
    const mounted = [...page.matchAll(/<SidecarContent\b([\s\S]*?)\/>/g)]
    if (!/all\.filter\(\(sidecar\) => sidecar\.enabled === true\)/.test(lib) ||
        !/const all = enabledSidecars\(sidecars\.data \?\? \[\]\)/.test(page) ||
        !/sidecar(?: && !closing)? \? <SidecarContent key=\{/.test(page) ||
        mounted.length !== 1 || /hidden|display:\s*['"]none|(?:^|["'\s])hidden(?:["'\s]|$)/.test(mounted[0]?.[1] ?? '')) {
      fail(path, 'mount only one enabled sidecar, and unmount it when inactive')
    }
  }

  const commands = 'src-tauri/src/commands.rs'
  const handler = /tauri::generate_handler!\s*\[([\s\S]*?)\]/.exec(text(commands))?.[1] ?? ''
  const registered = new Set(handler.split(',').map((name) => name.trim()))
  for (const name of SIDECAR_IPC) {
    if (!registered.has(name)) fail(commands, 'missing sidecar IPC handler ' + name)
  }

  const index = 'src/renderer/index.html'
  if (!text(index).includes('id="orca-panel-nonce" type="application/json" nonce="__TAURI_SCRIPT_NONCE__"') ||
      !frame.includes("html.replaceAll('<script data-orca-panel-script'")) {
    fail(PANEL_FRAME, 'bind the sealed panel scripts to the host CSP nonce')
  }
}

/** Walk only runtime static imports, including barrel re-exports, from the small window. */
function checkSidecarStartup(files, fail) {
  const sidecar = COMPONENTS + 'sidecar/'
  const root = 'src/renderer/src/'
  const blocked = new Set([
    root + 'assets/main.css',
    sidecar + 'SidecarBrowser.tsx', sidecar + 'SidecarCards.tsx', sidecar + 'SidecarPanelFrame.tsx', sidecar + 'SidecarTrustReview.tsx',
    COMPONENTS + 'chat/Markdown.tsx', COMPONENTS + 'chat/SkillPicker.tsx', COMPONENTS + 'chat/ModelEffort.tsx',
    COMPONENTS + 'chat/ChatNavigator.tsx', COMPONENTS + 'chat/SideChatPanel.tsx', COMPONENTS + 'chat/ChatRail.tsx',
    COMPONENTS + 'shell/Floating.tsx', COMPONENTS + 'ui/dialog.tsx',
    COMPONENTS + 'ui/tooltip.tsx', COMPONENTS + 'ui/sonner.tsx'
  ])
  const blockedPackage = /^(?:radix-ui\/(?:dialog|tooltip|popper)|@radix-ui\/react-(?:dialog|tooltip|popper)|sonner|tailwind-merge)(?:\/|$)|^@(?:floating-ui|xterm)\//
  for (const entry of [root + 'main.tsx', sidecar + 'SidecarContent.tsx', sidecar + 'SidecarWindowApp.tsx', sidecar + 'SidecarCards.tsx']) {
    const visited = new Set()
    const scan = (path) => {
      if (visited.has(path)) return
      visited.add(path)
      const source = files.get(path) ?? ''
      for (const [, bindings, name] of source.matchAll(/^[ \t]*(?:import|export)[ \t]+(?:([^"'();]*?)\bfrom[ \t\r\n]+)?["']([^"']+)["']/gm)) {
        if (bindings?.trimStart().startsWith('type ')) continue
        const base = name.startsWith('@/') ? root + name.slice(2) :
          name.startsWith('.') ? posix.normalize(posix.join(posix.dirname(path), name)) : null
        const local = base && [base, base + '.ts', base + '.tsx', base + '/index.ts', base + '/index.tsx'].find((target) => files.has(target))
        if (blockedPackage.test(name) || blocked.has(local) || local?.startsWith(sidecar + 'SidecarBrowser') || local?.startsWith(sidecar + 'SidecarCmd')) {
          fail(entry, 'sidecar window eagerly loads ' + name + ' through ' + path)
        } else if (local) {
          scan(local)
        }
      }
    }
    scan(entry)
  }
}

const SKILL_ROOT = "a bot's skills come from its own workspace, whatever else is open"
const RESUME = 'a resumed session remembers the chat; tell it only what changed'
const APPROVAL = 'a status line runs only while its hash is the approved one'
const AGAIN = 'another command, or an old one that comes back, has to be approved again'
const ONCE = 'interrupted work is resumed at most once, in the transaction that stores the new turn'
const GONE = 'dismissed work is never offered again'
const LIVE = 'only work of a process that ended is interrupted, never that of a live daemon'
const ALONE = 'whatever runs without the user carries ORCA_LITE_AGENT, set last so nothing overrides it'
const OWN_SERVER = 'the OpenCode server that the app starts is on this computer, and nothing else hears its password'
const USER = 'only the user resumes or dismisses work and approves a status line, never an agent'
const KILL = 'a status line that ends, hangs or is replaced leaves no process behind'
const STALE = 'PWD and OLDPWD of the shell that started the app reach no child, in any spelling'
const STALE_NAMES = /\bkey\.eq_ignore_ascii_case\("PWD"\) \|\| key\.eq_ignore_ascii_case\("OLDPWD"\)/
const FULL = 'full access is chosen by the user, never a default'
const ONLY_FULL = 'only full access switches off the limits of a CLI'
const RECORD = 'every reply records what its agent was allowed to do'
const LOCKED = 'OpenCode may read the skills it is told about, also the shared ones, and never write them'
const PACKAGE = 'only the user installs, trusts, changes or runs a sidecar, never an agent or the sidecar itself'
const TREE = 'a sidecar runs and shows only while the hash of all its files is the approved one'
const CONFINED = 'no path, link or size in a package gets past the checks'
const SEALED = 'a panel runs its scripts, so its policy keeps it off every network'
const FEW = 'a sidecar sees only the variables the user approved by name'
const WAITS = 'Phase 8 an agent that is cooling down is not started'
const CHANNEL = 'Phase 8 only the error channel of a CLI decides about a fallback, never its answer'
const VETO = 'Phase 8 a login problem, a refusal or a change that was made stops the fallback'
const HOME = 'Phase 8 an account home is checked again at every launch and reaches only its own agent'
const PRIVATE = 'Phase 8 only the user, the system and its administrators can reach an account home on Windows'
const MODULES = 'Windows PowerShell below PowerShell 7 finds its own commands only without the PSModulePath of that one'
const OWNER = 'Phase 8 only the user changes accounts, cooldowns, notifications and hooks'
const QUIET = 'Phase 8 no secret, error output or answer of another program is passed on'
const ASKED = 'Phase 8 GitHub is asked and ports are read only when the user asks'
const INSIDE = 'Phase 8 files, changes and ports are shown for registered worktrees only'
const HOOK = 'Phase 8 a hook runs only as the private copy of exactly what was approved'
const BOUNDED = 'Phase 8 a hook has a time limit and an output limit, and leaves no process behind'
const LOOP = 'Phase 8 what a hook does calls no hook'
const NOTICE = 'Phase 8 the script of a notification is a constant and its texts are data'
const LINKED = 'Phase 8 the Git folder of a linked worktree lies elsewhere and is watched too'
const LOGIN = 'Phase 8 only an entry of this app is replaced or removed, in the folder that was chosen'
const BUSY = 'Phase 8 a worktree with a waiting or running turn stays'
/** The first icacls argument of an array that has no switch of its own, or a switch without its user. */
function strayIcaclsArgument(array) {
  // Commas inside a string or a call separate nothing.
  const args = array.match(/(?:"(?:[^"\\]|\\.)*"|\((?:[^()"]|"(?:[^"\\]|\\.)*")*\)|[^,"(])+/g)?.map((arg) => arg.trim()).filter(Boolean) ?? []
  const needsUser = (arg) => /^"\/(?:grant(?::r)?|deny|remove(?::[gd])?|setowner)"$/i.test(arg ?? '')
  return args.find((arg, i) => arg.startsWith('"/') ? needsUser(arg) && (args[i + 1] ?? '"/').startsWith('"/') : !needsUser(args[i - 1]))
}
/** Lines that once were missing. A function is looked at alone; without one the whole file counts. */
const BROWSER_VIEW = COMPONENTS + 'sidecar/SidecarBrowser.tsx'
const BROWSER_CHILD = 'src-tauri/src/sidecar_browser.rs'
const BROWSER_NATIVE = 'src-tauri/src/browser_native.rs'
const BROWSER_REPLAY = 'src-tauri/src/browser_replay.rs'
const BROWSER_DOM = 'src-tauri/src/browser_dom.js'
const BROWSER_ACTIONS = CORE + 'browser_actions.rs'
const BROWSER_POLICY = CORE + 'browser_policy.rs'
const BROWSER_RPC = CORE + 'browser_rpc.rs'
const VAULT = CORE + 'browser_vault.rs'
const KEYCHAIN = CORE + 'browser_keychain.rs'
const STORE = CORE + 'browser_store.rs'
const ACTION_NO_SECRET = 'Phase 10B recorded actions and exports hold zero plaintext passwords or secrets'
const ACTION_LOOP_GUARD = 'Phase 10B self-healing enforces per-step, total, and visited-state loop guards'
const ACTION_UNTRUSTED = 'Phase 10B extracted action outputs always cross boundaries inside untrusted_web_content'
const CRON_PARITY = 'Wave A Rust and UI Cron evaluators enforce bounded horizon, impossible-date rejection, and shared parity fixtures'
const WAVE_A_HYGIENE = 'Wave A UI keeps recorder/action settings code-split, clears timers on unmount, syncs actions, and locks skills during confirmation'
const CHOICES = 'Item 525 agent, access, model and skills can be chosen in every chat, and nothing clips or covers their lists'
const MENTION = 'Item 525 @ opens the skill list only for a word of its own, and what was picked reaches the turn'
const OWN_WORDS = 'Item 525 web content that goes along with a question picks no skill'
const NO_EFFORT = 'Item 525 a CLI without an effort setting is offered none and gets none'
const NO_FLAGS = 'Item 525 a model, an effort and a skill id can never become an option of a CLI'
const SEEN = 'Item 525 a question takes along what the user saw, or does not go out'
const MASKED = 'Item 525 what goes along is bounded, without secrets, and web content stays marked as untrusted'
const OWN_FILE = 'Item 525 the list of recorded skills belongs to this app and only its user can read it'
const TYPES = 'Item 525 the Windows code is checked with every warning as an error'
const DRAWN = 'Item 525 a hidden window draws no frames, so every scene that reads a terminal gets timers instead'
const PICKER = COMPONENTS + 'chat/SkillPicker.tsx'
const APP_STORE = 'src/renderer/src/store/app-store.ts'
const KEEPS_PAGE = 'Phase 11A leaving the browser only hides its page; the close button alone ends it'
const WIDE_DOCK = 'Phase 11A the browser dock grows past 560px, fills the window when maximized and is kept over a restart'
const FAILED_GOES_ON = 'Phase 11B a failed step that can go on offers every way on'
const PATCH_BOUNDARY = 'Phase 11B a patch over a hard boundary cannot be applied and a sensitive one needs a yes'
const RESULT_ONCE = 'Phase 11B a resumed browser action tells its chat how it ended, once'
const P11B_SUCCESS_GATE = 'Phase 11B failed, cancelled, or aborted runs never auto-mutate saved recordings'
const P11B_PATCH_GUARD = 'Phase 11B recovery patches block secret leaks, origin expansion, vault:// tampering, dangerous schemes, and unconfirmed sensitive actions'
const P11B_AUTONOMOUS = 'Phase 11B autonomous AI loop enforces per-step/per-run caps, cycle guard, untrusted_web_content wrapping, password screenshot skip, and sensitive takeover'
const P11B_OBSERVE_ROLLBACK = 'Phase 11B visible-first observation masks password values (0B) and version backups restore losslessly'
const P11B_LIGHTWEIGHT = 'Phase 11B keeps bundle <= 30 MB, sidecar RAM <= 135 MB, launch RAM <= 130 MiB, and browser UI lazy'
const P12_INJECTION = 'Phase 12 blocks reveal path/scheme/traversal injection and strips CMD paste control characters without auto-execution'
const P12_PERF = 'Phase 12 guards TPS and cache metrics against zero-duration division, NaN/Infinity, and fabricated values'
const P12_CMD_SAFETY = 'Phase 12 enforces Sidecar CMD AccessMode, blocks CLI mode spoofing and self-approval, strips stale dirs, and leaves zero orphan processes'
const P12_TOGGLE_LAYOUT = 'Phase 12 exposes header Sidecar toggle icons in both workspace and bot chats with 0px narrow overflow'
const P12_COMPAT = 'Phase 12 preserves macOS/Windows shell and file-manager compatibility with lazy Sidecar CMD bundling'
const P12_BROWSER_CLOSE_RACE = 'Phase 12 browser close clears open state before IPC, suppresses close-race UI errors, and makes closed layout/visibility/annotations idempotent'
const RESUME_CHOICE = 'Phase 11A resume leaves the skip choice to the core, so a finished login is not asked for again'
const PAGE_GOES_ALONG = 'Phase 11A a page question takes the page along until the user leaves it out'
const PAGE_CHAT = COMPONENTS + 'sidecar/SidecarBrowserChat.tsx'
const DEFAULTS = CORE + 'agent_defaults.rs'
const REGISTRY = CORE + 'skill_registry.rs'
const VIEW = CORE + 'view_context.rs'
const NO_SIDEWAYS = 'only a table, a code block or a diff scrolls sideways, in a box of its own'
const WAVE_B_SEARCH = 'Wave B chat search enforces parameterized SQLite FTS5/LIKE queries and plain-text snippets'
const WAVE_B_SIDE_CHAT = 'Wave B side chat enforces isolated tables, snapshot caps, untrusted/redacted context, clean shutdown, and Airspace safety'
const PICKERS_LOCKED = 'Impeccable: nothing of a request changes while it waits for a yes'
const NARROW = 'Impeccable: at 900px the page keeps 360px beside the sidebar and the sidecar'
const REQUIRED_CODE = [
  ['src-tauri/src/ipc.rs', null, /pub fn respond_async_serialized\([^\n]*\{\s*self\.respond_boxed\(Box::pin\(reply\)\);\s*\}/, 'one task type for all commands'],
  [COMPONENTS + 'chat/SideChatPanel.tsx', null, /aria-label="최근 메인 맥락 스냅샷"\s[^>]*?disabled=\{!!skillLocked\}[\s\S]*<QuoteChips\s[^>]*?disabled=\{!!skillLocked\}[\s\S]*<AgentPicker\s[^>]*?disabled=\{!!skillLocked\}[\s\S]*<ModePicker\s[^>]*?disabled=\{!!skillLocked\}[\s\S]*<ModelPicker\s[\s\S]*?locked=\{skillLocked\}/, PICKERS_LOCKED],
  [COMPONENTS + 'chat/AgentPicker.tsx', null, /export function AgentPicker[\s\S]*?if \(disabled\) setOpen\(false\)[\s\S]*?open=\{disabled \? false : open\}[\s\S]*?export function ModePicker[\s\S]*?if \(disabled\) setOpen\(false\)[\s\S]*?open=\{disabled \? false : open\}/, PICKERS_LOCKED],
  [COMPONENTS + 'chat/ModelEffort.tsx', null, /export function ModelPicker[\s\S]*?if \(locked\) setOpen\(false\)[\s\S]*?aria-expanded=\{open && !locked\}/, PICKERS_LOCKED],
  [PAGE_CHAT, null, /const pickers = \(locked: string \| undefined\) =>[\s\S]*\{pickers\(skillLocked\)\}/, PICKERS_LOCKED],
  [COMPONENTS + 'chat/ChatPane.tsx', null, /^(?![\s\S]*(?:from|import) '\.\/SideChatPanel')[\s\S]*call\('thread_delete', \{ id: deleting\.id \}\)\s*\.then\(\(\) => \{\s*clearSideChatDraft\(deleting\.id\)/, 'Impeccable: a deleted chat takes its side chat draft along, without loading the panel'],
  ['src-tauri/src/commands.rs', 'delete_thread_checked', /if app\.agents\.is_running\(id\)[\s\S]*if app\.side_chats\.is_running\(id\)[\s\S]*app\.side_chats\.guard_idle\(id, \|\| app\.db\.delete_thread\(id\)\)\?;/, 'Impeccable: deleting a chat stops if its side chat is still running'],
  ['src-tauri/src/commands.rs', 'thread_delete', /delete_thread_checked\(&app, id\)/, 'Impeccable: deleting a chat stops if its side chat is still running'],
  ['src-tauri/src/commands.rs', 'worktree_remove', /app\.agents\.is_running\(t\.id\) \|\| app\.side_chats\.is_running\(t\.id\)/, 'Impeccable: removing a worktree stops if a side chat is still running'],
  [COMPONENTS + 'chat/ChatNavigator.tsx', null, /aria-pressed=\{pinned\} disabled=\{!ready\}[\s\S]*ready=\{pins\.data !== null\}/, 'Impeccable: a star pressed before the saved ones are loaded would be taken away'],
  [COMPONENTS + 'sidecar/SidecarDock.tsx', null, /const MIN_PAGE = 360\b[\s\S]*<aside data-sidecar-dock aria-label="Sidecar" className="[^"]*\boverflow-x-hidden\b[\s\S]*role="tablist" aria-label="Sidecars"[\s\S]{0,160}\bflex-nowrap\b[^"]*\boverflow-x-auto\b/, NARROW],
  [COMPONENTS + 'shell/primitives.tsx', null, /export function ContentHeader[\s\S]*?\bflex-wrap\b[^'"]*\bpy-1\b/, NARROW],
  ['src/renderer/src/assets/main.css', null, /@media \(max-width: 960px\) \{\s*\.app-shell-frame\[data-sidecar-open\] \{[^}]*--effective-sidebar-width: min\(var\(--sidebar-width\), 224px\);\s*--sidecar-max-width: 288px;/, NARROW],
  ['src/renderer/src/assets/main.css', null, /input::placeholder,\s*textarea::placeholder \{\s*color: var\(--muted-foreground\);\s*opacity: 1;\s*\}/, 'Impeccable: placeholders stay at WCAG AA contrast'],
  [COMPONENTS + 'sidecar/SidecarAskBar.tsx', null, /<ImeTextarea aria-label="Question"[\s\S]*?placeholder:text-muted-foreground/, 'Impeccable: placeholders stay at WCAG AA contrast'],
  ['src/renderer/src/assets/chat-find.css', null, /\.dark mark\[data-match\] \{[^}]*color: #ffffff;[\s\S]*\.dark mark\[data-match\]\[data-active\] \{[^}]*color: var\(--primary-foreground\);/, 'Impeccable: dark FindBar mark highlights stay at WCAG AA contrast'],
  ['src/renderer/src/assets/markdown-preview.css', null, /\.markdown-body \{\s*display: flow-root;\s*\}[\s\S]*\.markdown-body pre \{[^}]*max-width: 100%;\s*overflow-x: auto;\s*overflow-y: hidden;[\s\S]*\.markdown-body pre\[data-hscroll='1'\],[\s\S]*overflow-x: scroll;/, 'Impeccable: scrollable markdown blocks stay vertically contained above message footers'],
  [COMPONENTS + 'chat/Markdown.tsx', null, /useLayoutEffect\([\s\S]*box\.scrollWidth > box\.clientWidth \+ 1[\s\S]*box\.setAttribute\('data-hscroll', next\)[\s\S]*root\.style\.display = 'block'[\s\S]*void root\.offsetHeight/, 'Impeccable: scrollable markdown blocks reserve WebKit scrollbar height before first paint'],
  [COMPONENTS + 'chat/ChatPane.tsx', null, /<article data-message-id=\{message\.id\} data-role="assistant" className="[^"]*\bflex\b[^"]*\bflex-col\b[\s\S]*mx-auto flex min-w-0 max-w-\(--chat-content-max-width\) flex-col gap-5/, 'Impeccable: assistant messages use flex-col so scrollable markdown blocks never overlap footers'],
  ['scripts/qa-scenes.js', null, /const verticalOverlaps = \[\][\s\S]*mdRect\.bottom > footerRect\.top \+ 1[\s\S]*cr\.bottom > footerRect\.top \+ 1[\s\S]*verticalOverlaps/, 'Impeccable: Scene 26 audits vertical non-overlap between markdown blocks and message footers'],
  ['scripts/qa-impeccable-e2e.py', null, /"vertical_overlap_zero": len\(vertical_overlaps\) == 0/, 'Impeccable: Scene 26 enforces zero vertical overlap between markdown blocks and message footers'],
  ['src/renderer/src/assets/main.css', null, /select:focus-visible \{[^}]*border-color: var\(--ring\);\s*box-shadow:/, 'Impeccable: a native select shows a focus ring'],
  [BROWSER_ACTIONS, null, /pub fn check\(&self\) -> Res<\(\)> \{[\s\S]*Self::Type \{ \.\. \} if secret => return Err\([\s\S]*no_secret\(&json!\(self\)\)/, ACTION_NO_SECRET],
  ...['ChatRunContext', 'StepExpectation', 'ActionStep', 'TroubleshootingEntry'].map((name) =>
    [BROWSER_ACTIONS, null, new RegExp(`\\nimpl ${name} \\{(?:(?!\\n\\})[\\s\\S])*no_secret\\(&json!\\(self\\)\\)`), ACTION_NO_SECRET]),
  [BROWSER_ACTIONS, 'export_json', /no_secret\(&file\)\?;/, ACTION_NO_SECRET],
  [BROWSER_DOM, null, /if \(hidden\(el\)\) \{\s*typing = null\s*loose = !el\.form\s*return sayOnce\('password_detected'\)\s*\}/, ACTION_NO_SECRET],
  [BROWSER_DOM, null, /op\.kind === 'extract'\) \{\s*if \(secret\(el\)\) return fail\('password_field'\)[\s\S]*op\.kind === 'file_input'\) \{\s*if \(secret\(el\)\) return fail\('password_field'\)/, ACTION_NO_SECRET],
  [BROWSER_ACTIONS, null, /pub const MAX_HEAL_RETRIES_PER_STEP: usize = 2;\s*pub const MAX_TOTAL_HEAL_ATTEMPTS: usize = 4;/, ACTION_LOOP_GUARD],
  [BROWSER_ACTIONS, 'attempt', /\*tries >= MAX_HEAL_RETRIES_PER_STEP \|\| self\.total >= MAX_TOTAL_HEAL_ATTEMPTS/, ACTION_LOOP_GUARD],
  [BROWSER_ACTIONS, 'visit', /self\.visited\.insert\(\(step, url\.into\(\), action\.into\(\)\)\)/, ACTION_LOOP_GUARD],
  [BROWSER_REPLAY, 'execute_engine', /state\.guard\.attempt\(i\)[\s\S]*state\.guard\.visit\(i, &live\.url, &selector\)[\s\S]*state\.guard\.attempt\(i\)[\s\S]*state\.guard\.visit\(i, &live\.url, &selector\)/, ACTION_LOOP_GUARD],
  [BROWSER_ACTIONS, 'wrap_action_outputs', /untrusted_web_content\(url, title, json!\(outputs\), truncated\)/, ACTION_UNTRUSTED],
  [BROWSER_REPLAY, 'build_result', /browser_actions::wrap_action_outputs\(&info\.url, &info\.title, &state\.outputs, state\.truncated\)/, ACTION_UNTRUSTED],
  ['crates/orca-lite-cli/src/browser.rs', 'run', /if runs && std::env::var_os\(AGENT_ENV\)\.is_some\(\) \{\s*for_agent\(&mut result\);\s*\}/, ACTION_UNTRUSTED],
  ['src-tauri/src/commands.rs', 'run_skills', /result\["untrusted_web_content"\]\["untrusted"\] != true/, ACTION_UNTRUSTED],
  [CORE + 'cron.rs', null, /const HORIZON_DAYS: i64 = 366 \* 9;[\s\S]*fn has_possible_date\(&self\) -> bool[\s\S]*if !self\.has_possible_date\(\) \{\s*return None;\s*\}[\s\S]*while at < end \{[\s\S]*at = next\.max\(at \+ MINUTE_MS\);[\s\S]*#\[test\]\s*fn matches_shared_cross_language_parity_fixtures\(\)[\s\S]*include_str!\("\.\.\/tests\/fixtures\/cron-parity\.json"\)/, CRON_PARITY],
  ['src/renderer/src/lib/cron.ts', null, /export const HORIZON_DAYS = 366 \* 9[\s\S]*function hasPossibleDate\(parsed: ParsedCron\): boolean[\s\S]*if \(!hasPossibleDate\(parsed\)\) return null[\s\S]*while \(at < end\) \{[\s\S]*at = Math\.max\(next, at \+ MINUTE_MS\)[\s\S]*if \(nextRuns\.length === 0\) \{/, CRON_PARITY],
  ['src/renderer/src/lib/cron.test.ts', null, /crates\/orca-lite-core\/tests\/fixtures\/cron-parity\.json[\s\S]*matches Rust next_n_after[\s\S]*0 0 30 2 \*/, CRON_PARITY],
  [COMPONENTS + 'bots/Schedules.tsx', null, /const invalidCron = kind === 'cron' && \(!cronValid \|\| !cronValidation\?\.ok\)[\s\S]*if \(!invalidCron\) save\(fields\)[\s\S]*disabled=\{busy \|\| invalidCron\}/, CRON_PARITY],
  [BROWSER_VIEW, null, /useEffect\(\(\) => \(\) => window\.clearTimeout\(timer\.current\), \[\]\)/, WAVE_A_HYGIENE],
  [PAGE_CHAT, null, /const skillLocked = current\.confirm \? '[^'\n]+' : current\.pending \? '[^'\n]+' : locked[\s\S]*useSkills\(\{[^\n]*locked: skillLocked\s*\}\)/, WAVE_A_HYGIENE],
  [PICKER, null, /useEffect\(\(\) => browser\.onActionsChanged\(\(\) => \{ void list\.reload\(\) \}\), \[list\.reload\]\)/, WAVE_A_HYGIENE],
  [COMPONENTS + 'skills/SkillsPage.tsx', null, /useEffect\(\(\) => browser\.onActionsChanged\(\(\) => \{ void picked\.reload\(\) \}\), \[picked\.reload\]\)/, WAVE_A_HYGIENE],
  [COMPONENTS + 'settings/SettingsPage.tsx', null, /await refreshAgents\(\)\s*await onSaved\(\)[\s\S]*void refreshAgents\(\)\s*void defaults\.reload\(\)/, WAVE_A_HYGIENE],
  [COMPONENTS + 'chat/ChatPane.tsx', null, /^(?![\s\S]*<(?:Agent|Mode|Model)Picker [^\n]*(?:disabled|locked)=\{[^}\n]*\bkind\b)[\s\S]*const locked = thread\?\.fenced \? '[^'\n]+' : running \? '[^'\n]+' : undefined\n[\s\S]*<AgentPicker value=\{agentId\} disabled=\{!!locked\}[^\n]*\n\s*<ModePicker value=\{mode\} disabled=\{!!locked\}[\s\S]*<ModelPicker [^\n]*locked=\{locked\} save=\{setModel\} \/>\n\s*\{skillPicker\.button\}/, CHOICES],
  ['src/renderer/src/lib/kept.ts', null, /const registry = new Map<string, KeptMap<unknown>>\(\)[\s\S]*export const rereadKept = \(\): void => \{[\s\S]*for \(const slot of slots\.values\(\)\) slot\.entries = undefined[\s\S]*const existing = registry\.get\(name\)[\s\S]*if \(existing\) \{/, 'keptMap shares one module-scope cache per name and rereadKept resets all slots'],
  ['src/renderer/src/lib/shortcuts.ts', null, /^(?![\s\S]*'CmdOrCtrl\+Enter')[\s\S]*\{ keys: 'Ctrl\+Enter', label: 'Steer the running reply now' \}/, 'Steer shortcut in shortcuts.ts stays Ctrl+Enter to match chatEnter'],
  [COMPONENTS + 'chat/ChatPane.tsx', null, /placeholder=\{running \? \(queue\.data\?\.target \? 'Enter waits for this reply · Ctrl\+Enter steers it now' : 'Enter waits for this reply'\) : placeholder\}/, 'ChatPane composer placeholder advertises Ctrl+Enter steer only when a live Steer target exists'],
  ['src/renderer/src/App.tsx', null, /^(?![\s\S]*\b(?:useChatQueue|flushChatQueue)\b)/, 'waiting requests have a single backend dispatcher'],
  [COMPONENTS + 'chat/ChatPane.tsx', null, /^(?![\s\S]*\b(?:enqueue|flush|useQueue)\b)[\s\S]*call\('chat_submit'/, 'chat submissions use the backend queue'],
  [COMPONENTS + 'chat/ChatPane.tsx', null, /text=\{\(text, key\) => <Markdown key=\{key\} text=\{text\} find=\{find\} \/>\}[\s\S]*<Markdown text=\{message\.content\} find=\{find\} \/>/, 'chat Progress and fallback Markdown render through the unified Markdown code copy path'],
  [COMPONENTS + 'chat/SideChatPanel.tsx', null, /<Markdown text=\{message\.content\} \/>/, 'side chat Markdown renders through the unified Markdown code copy path'],
  [COMPONENTS + 'bots/GroupChat.tsx', null, /<DeferredMarkdown text=\{message\.content\} \/>/, 'group chat Markdown renders through the unified Markdown code copy path'],
  [COMPONENTS + 'chat/Markdown.tsx', null, /^(?![\s\S]*(?:function CodeBlock\b|<CodeBlock\b))[\s\S]*0xfeff[\s\S]*collectCodeSources[\s\S]*<BlockCode[\s\S]*<ChatCodeBlock/, 'Markdown uses ChatCodeBlock unconditionally with BOM offsets, exact code sources, and syntax highlighting (no duplicate CodeBlock)'],
  ['src/renderer/src/assets/markdown-preview.css', null, /^(?![\s\S]*\.code-block\b)[\s\S]*\.markdown-body \.chat-code-block/, 'markdown-preview.css keeps only .chat-code-block and forbids duplicate .code-block styles'],
  ['src/renderer/src/assets/sidecar.css', null, /@source '\.\.\/components\/chat\/\{Markdown,DeferredMarkdown,ChatCodeBlock\}\.tsx';/, 'sidecar.css @source includes ChatCodeBlock.tsx for unified Markdown code blocks'],
  [CORE + 'agents.rs', null, /^(?![\s\S]*if partial\.content\.is_empty\(\) \{ text\.trim_start\(\))[\s\S]*fn stored_reply/, 'completed agent replies preserve leading Markdown indentation and plain-text LF rules'],
  ['src-tauri/src/lib.rs', null, /fn webview_store_for[\s\S]*if qa_scene\.is_some\(\) \{\s*return WebviewStore::Incognito;[\s\S]*WebviewStore::Incognito => window\.incognito\(true\)[\s\S]*window = window\.profile_identifier\(id\)[\s\S]*fn open_window[\s\S]*window = apply_webview_store\(window,/, 'QA scenes and custom ORCA_LITE_DATA_DIR isolate WebKit data stores from the host default store'],
  [PAGE_CHAT, null, /const locked = running \? '[^'\n]+' : undefined\n[\s\S]*<ModePicker value=\{mode\} disabled=\{!selected \|\| !!locked\}[\s\S]*<ModelPicker [^\n]*locked=\{locked\}[\s\S]*\{skills\.button\}/, CHOICES],
  [COMPONENTS + 'shell/Floating.tsx', null, /createPortal\([\s\S]*role="dialog"[\s\S]*className="fixed z-\[60\] [^"]*"[\s\S]*document\.body\)/, CHOICES],
  [PICKER, null, /^(?![\s\S]*(?:className="[^"]*\babsolute\b|pointer-events-none))[\s\S]*<Floating anchor=\{mode === 'word' \? field : trigger\} label="Skills"[\s\S]*aria-label="Skills"[^>]*\n\s*disabled=\{!!locked\}/, CHOICES],
  [COMPONENTS + 'chat/ModelEffort.tsx', null, /<Floating anchor=\{trigger\} label="Model and effort"/, CHOICES],
  ['src/renderer/src/lib/skill-mention.ts', null, /export function mentionAt\b[\s\S]*?\/\(\?:\^\|\\s\)@\(\[[^\]]*\]\*\)\$\/u\.exec\(text\.slice\(0, caret\)\)/, MENTION],
  ['src/renderer/src/lib/skill-mention.ts', null, /function wordsOf\b[\s\S]*?\(at === 0 \|\| \/\\s\/\.test\(text\[at - 1\]\)\) && !\/\^\(\?:/, MENTION],
  [REGISTRY, 'mentions', /next_back\(\)\.is_none_or\(char::is_whitespace\)/, MENTION],
  [PICKER, null, /insertMention\(text, skill\.name, word\.start,[\s\S]*idsIn: \(message\) => skillsIn\(message, all, chosen\)\.map\(\(skill\) => skill\.id\)/, MENTION],
  [COMPONENTS + 'chat/ChatPane.tsx', null, /const skills = skillPicker\.idsIn\(message\)\n[\s\S]*\.\.\.\(skills\.length > 0 && \{ skills \}\)[\s\S]*submit\(target\.id, requestId, message, options, steer, targetTurn\)/, MENTION],
  [COMPONENTS + 'chat/ChatPane.tsx', null, /call\('chat_submit', \{ threadId, input: \{ requestId, message, options, steer, target, approved \} \}\)/, MENTION],
  [CORE + 'codex_steer.rs', null, /"method":"turn\/steer","params":\{\s*"threadId":thread,"expectedTurnId":turn/, 'every steer names the active Codex thread and turn'],
  [PAGE_CHAT, null, /const ids = skills\.idsIn\(question\)\n[^\n]*\{ agentId, mode, \.\.\.\(ids\.length > 0 && \{ skills: ids \}\) \}/, MENTION],
  ['src/renderer/src/lib/skill-mention.ts', null, /export function skillsIn\b[\s\S]*?text\.split\('"untrusted_web_content"'\)[\s\S]*mentions\(own, skill\.name\)/, OWN_WORDS],
  [REGISTRY, 'bind', /message\.split\("\\"untrusted_web_content\\""\)\.next\(\)[^\n]*\n\s*let words = mentions\(own\);/, OWN_WORDS],
  [`${CORE}agents.rs`, 'efforts', /\bKind::Gemini \| Kind::Custom => &\[\]/, NO_EFFORT],
  [`${CORE}agents.rs`, 'choose_model', /!efforts\(kind\)\.contains\(&effort\) => \(None, Some\(effort\)\)[\s\S]*Kind::Gemini => args\.extend\(model\.[^\n]*\),\n/, NO_EFFORT],
  [DEFAULTS, 'set', /!supported\.contains\(&effort\) && !custom_takes_effort\(db, agent\)\?/, NO_EFFORT],
  [COMPONENTS + 'chat/ModelEffort.tsx', null, /const none = settings\?\.supportsEffort === false\n[\s\S]*disabled=\{disabled \|\| none \|\| !settings\}[\s\S]*\{none \? null : efforts\.map/, NO_EFFORT],
  [COMPONENTS + 'bots/BotForm.tsx', null, /^(?![\s\S]*'xhigh')[\s\S]*<EffortSelect [^\n]*settings=\{settings\}/, NO_EFFORT],
  [DEFAULTS, 'validate_model_id', /model\.len\(\) > 128 \|\| model\.starts_with\('-'\) \|\| climbs \|\| !model\.bytes\(\)\.all\(allowed\)/, NO_FLAGS],
  [DEFAULTS, 'validate_effort', /EFFORTS\.iter\(\)\.any\(/, NO_FLAGS],
  [DEFAULTS, 'get', /field\("model", validate_model_id\), effort: field\("effort", validate_effort\)/, NO_FLAGS],
  [DEFAULTS, 'set', /model\.map_or\(Ok\(\(\)\), validate_model_id\)\?;[\s\S]*validate_effort\(effort\)\?;/, NO_FLAGS],
  [`${CORE}storage.rs`, 'set_thread_model', /agent_defaults::validate_model_id\)\?;[\s\S]*agent_defaults::validate_effort\)\?;/, NO_FLAGS],
  [`${CORE}fallback.rs`, 'check', /agent_defaults::validate_model_id\)\?;[\s\S]*agent_defaults::validate_effort\)/, NO_FLAGS],
  [REGISTRY, 'validate_skill_id', /id\.starts_with\('-'\) \|\| !id\.bytes\(\)\.all\(allowed\)/, NO_FLAGS],
  [REGISTRY, 'bind', /ids\.iter\(\)\.try_for_each\(\|id\| validate_skill_id\(id\)\)\?;/, NO_FLAGS],
  ['src/renderer/src/lib/sidecar.ts', null, /export async function askBot\b[\s\S]*?call\('sidecar_ask_bot', \{ bot, prompt, \.\.\.view \}\)/, SEEN],
  [COMPONENTS + 'sidecar/SidecarAskBar.tsx', null, /included \? \{ context: await view\.read\(\), includeContext: true \} : \{ includeContext: false \}/, SEEN],
  [COMPONENTS + 'sidecar/SidecarAskBar.tsx', null, /<ContextChip key=\{view\.label\}/, SEEN],
  [COMPONENTS + 'sidecar/SidecarDock.tsx', null, /<SidecarAskBar [^\n]*view=\{panel \? panelView : sidecarView\(sidecar\)\}/, SEEN],
  [COMPONENTS + 'sidecar/SidecarWindowApp.tsx', null, /<SidecarAskBar [^\n]*view=\{sidecarView\(sidecar\)\}/, SEEN],
  [COMPONENTS + 'terminal/TerminalPane.tsx', null, /content: screenText\(screen\)[\s\S]*<SidecarAskBar [^\n]*view=\{terminalView\(current\)\}/, SEEN],
  ['src/renderer/src/App.tsx', null, /on\('sidecar:\/\/ask-bot', \(\{ bot, prompt, context, includeContext \}\) =>\s*receiveHandoff\(prompt, \(\) => askInChat\(bot, prompt, \{ context, includeContext \}\)\)\)/, SEEN],
  ['src/renderer/src/store/app-store.ts', null, /export function askInChat\b[\s\S]*?if \(view\.includeContext && !context\) \{\n\s*report\([\s\S]*\breturn\n[\s\S]*ask: \{[^}\n]*\bcontext \}/, SEEN],
  [COMPONENTS + 'chat/ChatPane.tsx', null, /\.\.\.\(context && \{ context, includeContext: true \}\)[\s\S]*void send\(asked\.prompt, asked\.context \?\? null\)/, SEEN],
  ['src-tauri/src/commands.rs', 'ask_handoff', /handoff\["context"\] = json!\(context\.normalize\(config\)\?\.0\);\s*handoff\["includeContext"\] = json!\(true\);[\s\S]*include == Some\(true\) => return Err\(/, SEEN],
  [VIEW, 'attach', /if include == Some\(true\) \{ Err\(/, SEEN],
  [VIEW, 'block', /self\.kind == ViewKind::Browser \|\| self\.url\.is_some\(\)[\s\S]*untrusted_web_content\(/, MASKED],
  [VIEW, 'live_page', /page\["untrusted_web_content"\]\["untrusted"\] != true/, MASKED],
  [VIEW, 'normalize', /let named = self\.hides_names\(\);[\s\S]*let content = clean\([^\n]*, named\);[\s\S]*\bcut\(/, MASKED],
  [VIEW, 'hides_names', /ViewKind::Diff && [\s\S]*\bpatched \|\| !matches!\(self\.kind, ViewKind::File \| ViewKind::Diff \| ViewKind::Browser\)/, MASKED],
  [REGISTRY, 'line', /redact\(text, true\) != text/, MASKED],
  [REGISTRY, 'check', /vault_refs\.iter\(\)\.try_for_each\(\|reference\| reference\.parse::<VaultRef>\(\)/, MASKED],
  [`${CORE}config.rs`, null, /const OWN_ENTRIES: [^=]*= \[[^\]]*"user-skills\.json",[^\]]*\];/, OWN_FILE],
  [REGISTRY, null, /const FILE: &str = "user-skills\.json";[\s\S]*store::load\(config, FILE\)[\s\S]*store::save\(config, FILE, &own\)/, OWN_FILE],
  [STORE, 'save', /config::write_private\(/, OWN_FILE],
  [`${CORE}platform.rs`, 'check_private', /\[user, SYSTEM, ADMINISTRATORS\]\.contains\(&sid\.as_str\(\)\)[\s\S]*=> return Err\(/, OWN_FILE],
  [`${CORE}platform_windows.rs`, null, /\bcheck_private\(&user_sid\(me\)\?/, OWN_FILE],
  ['scripts/check-windows-types.sh', null, /^set -euo pipefail\n[\s\S]*cargo clippy --locked --target x86_64-pc-windows-gnu --workspace --all-targets -- -D warnings\s*$/m, TYPES],
  [VAULT, null, /#\[serde\(deny_unknown_fields\)\]\s*pub struct VaultEntryMeta \{(?:\s*(?:(?:\/\/\/[^\n]*\s*)?#\[serde\(default, skip_serializing_if = "Option::is_none"\)\]\s*)?pub (?:id|name|username|origin|action_origin|username_selector|password_selector|submit_selector|created_at|updated_at|last_used_at): (?:String|Option<String>|i64|Option<i64>),)+\s*\}/, 'Phase 10A vault metadata only'],
  [VAULT, null, /^(?![\s\S]*impl\s+(?:\w+::)?Serialize for VaultSecret)[\s\S]*const MAX_SECRET:[^;]+;\s*#\[derive\(Clone\)\]\s*pub struct VaultSecret\(Zeroizing<String>\);[\s\S]*f\.write_str\("\[REDACTED\]"\)/, 'Phase 10A opaque secret'],
  ['src/renderer/src/assets/main.css', null, /\[data-shell-card\],\s*\[data-shell-card\] \.break-words \{\s*overflow-wrap: anywhere;/, NO_SIDEWAYS],
  ['src/renderer/src/assets/main.css', null, /@layer base \{\s*\[data-shell-card\] \.grid > \* \{\s*min-width: 0;/, NO_SIDEWAYS],
  ['src/renderer/src/assets/markdown-preview.css', null, /\.markdown-body pre \{[^}]*max-width: 100%;\s*overflow-x: auto;/, NO_SIDEWAYS],
  [COMPONENTS + 'chat/Markdown.tsx', null, /table: [^\n]*<div className="max-w-full overflow-x-auto"><table>/, NO_SIDEWAYS],
  [COMPONENTS + 'chat/ChatPane.tsx', null, /role="log"[\s\S]{0,160}min-w-0 flex-1 overflow-x-hidden overflow-y-auto/, NO_SIDEWAYS],
  [COMPONENTS + 'chat/SideChatPanel.tsx', null, /aria-label="사이드 챗" className="[^"]*\bmin-w-0\b[^"]*\boverflow-x-hidden\b[\s\S]*aria-label="사이드 챗 대화"[\s\S]{0,160}\bmin-w-0\b[^"]*\boverflow-x-hidden\b/, NO_SIDEWAYS],
  [COMPONENTS + 'shell/Frame.tsx', null, /<main data-workspace-shell-content className="[^"]*\bmin-w-0\b[^"]*\boverflow-hidden\b/, NO_SIDEWAYS],
  [CORE + 'chat_search.rs', 'safe_fts5_match_expr', /format!\("\\"\{\}\\"\*", tok\.replace\('"', "\\"\\""\)\)/, WAVE_B_SEARCH],
  [CORE + 'chat_search.rs', 'escape_like_pattern', /'\\\\' \| '%' \| '_' => \{\s*out\.push\('\\\\'\);\s*out\.push\(ch\);/, WAVE_B_SEARCH],
  [CORE + 'chat_search.rs', 'query_fts_candidates', /WHERE chat_search_fts MATCH \?1[\s\S]*params!\[fts_expr, speaker, chat_kind, scope, limit\]/, WAVE_B_SEARCH],
  [CORE + 'chat_search.rs', 'query_like_candidates', /t\.title LIKE \?1 ESCAPE '\\\\'[\s\S]*m\.content LIKE \?1 ESCAPE '\\\\'[\s\S]*m\.tools LIKE \?1 ESCAPE '\\\\'[\s\S]*m\.tool_calls_json LIKE \?1 ESCAPE '\\\\'[\s\S]*params!\[like_pattern, speaker, chat_kind, scope, limit\]/, WAVE_B_SEARCH],
  [CORE + 'chat_search.rs', 'build_snippet', /^(?![\s\S]*<mark)[\s\S]*encode_utf16\(\)\.count\(\)/, WAVE_B_SEARCH],
  [CORE + 'wave_b.sql', null, /CREATE VIRTUAL TABLE chat_search_fts USING fts5[\s\S]*CREATE TABLE chat_turn_pins[\s\S]*CREATE TABLE side_chat_threads[\s\S]*CREATE TABLE side_chat_messages/, WAVE_B_SIDE_CHAT],
  [CORE + 'side_chat.rs', null, /pub const MAX_SIDE_CHAT_QUOTES: usize = 5;\s*pub const MAX_SIDE_CHAT_QUOTE_CHARS: usize = 4_000;\s*pub const MAX_SIDE_CHAT_SNAPSHOT_TURNS: usize = 6;\s*pub const MAX_SIDE_CHAT_SNAPSHOT_CHARS: usize = 6_000;/, WAVE_B_SIDE_CHAT],
  [CORE + 'side_chat.rs', 'build_reference_context', /let redacted = redact\(&cleaned, true\);\s*let \(kept, was_cut\) = truncate_chars\(&redacted, MAX_SIDE_CHAT_QUOTE_CHARS\);[\s\S]*untrusted_web_content\([\s\S]*MAX_SIDE_CHAT_SNAPSHOT_TURNS[\s\S]*MAX_SIDE_CHAT_SNAPSHOT_CHARS/, WAVE_B_SIDE_CHAT],
  [CORE + 'side_chat.rs', 'begin_side_turn', /^(?![\s\S]*(?:INTO messages\b|UPDATE threads\b))[\s\S]*INSERT INTO side_chat_messages/, WAVE_B_SIDE_CHAT],
  [CORE + 'side_chat.rs', 'side_chat_reset', /^(?![\s\S]*FROM (?:threads|messages)\b)[\s\S]*DELETE FROM side_chat_threads WHERE main_thread_id = \?1/, WAVE_B_SIDE_CHAT],
  [CORE + 'side_chat.rs', 'side_chat_promote', /let promoted_mode = if mode == "full" \{ "read" \} else \{ mode\.as_str\(\) \};/, WAVE_B_SIDE_CHAT],
  [CORE + 'side_chat.rs', 'cancel_and_wait', /run\.cancel\.notify_one\(\);[\s\S]*tree\.kill\(\);/, WAVE_B_SIDE_CHAT],
  [CORE + 'side_chat.rs', 'shutdown', /run\.db\.interrupt_side_message\(run\.message_id\);[\s\S]*tree\.kill\(\);/, WAVE_B_SIDE_CHAT],
  ['src-tauri/src/lib.rs', 'shutdown', /self\.side_chats\.shutdown\(\);/, WAVE_B_SIDE_CHAT],
  ['src-tauri/src/lib.rs', 'open_core', /db\.cleanup_stale_side_chats\(\)\?/, WAVE_B_SIDE_CHAT],
  ['src-tauri/src/lib.rs', 'allowed_command', /^(?![\s\S]*(?:side_chat_|chat_search|turn_pin))[\s\S]*label == "main" \|\| label == "sidecar"/, WAVE_B_SIDE_CHAT],
  ['src-tauri/src/commands.rs', 'side_chat_send', /^(?![\s\S]*app\.send\()[\s\S]*skill_opts\.run_skills\([\s\S]*app\.send_side_chat\(/, WAVE_B_SIDE_CHAT],
  ['src-tauri/src/commands.rs', 'side_chat_reset', /app\.side_chats\.cancel_and_wait\(main_thread_id\)\.await;\s*app\.db\.side_chat_reset\(main_thread_id\)\?;/, WAVE_B_SIDE_CHAT],
  [COMPONENTS + 'chat/SideChatPanel.tsx', null, /\?\? 'read'[\s\S]*const skillLocked = confirm \? '[^'\n]+' : sending \? '[^'\n]+' : locked[\s\S]*locked: skillLocked/, WAVE_B_SIDE_CHAT],
  [COMPONENTS + 'chat/ChatPane.tsx', null, /data-slot="popover-content"\s*role="menu"\s*aria-label="선택 텍스트 인용"/, WAVE_B_SIDE_CHAT],
  [COMPONENTS + 'chat/ChatRail.tsx', null, /^(?![\s\S]*from '\.\/(?:ChatNavigator|SideChatPanel)')[\s\S]*lazy\(\(\) => import\('\.\/ChatNavigator'\)\)[\s\S]*lazy\(\(\) => import\('\.\/SideChatPanel'\)\)/, 'the panels of the rail load when they are opened'],
  ['src/renderer/src/assets/sidecar.css', null, /^(?![\s\S]*@source '\.\.\/components\/chat';)[\s\S]*@source not '\.\.\/components\/sidecar\/SidecarBrowser\*\.tsx'/, 'Phase 10A lazy browser styles'],
  ['src/renderer/src/assets/sidecar.css', null, /@source not '\.\.\/components\/sidecar\/SidecarCmd\*\.tsx'/, 'Phase 12 lazy CMD tab'],
  [COMPONENTS + 'sidecar/SidecarPanels.tsx', null, /^(?![\s\S]*from '\.\/SidecarCmdPane')[\s\S]*lazy\(\(\) => import\('\.\/SidecarCmdPane'\)\)/, 'Phase 12 lazy CMD tab'],
  [COMPONENTS + 'sidecar/SidecarCmdPane.tsx', null, /^(?![\s\S]*sidecarCmd\.(?:exec|close)\b[\s\S]*sidecarCmd\.close\b)[\s\S]*const end = useCallback\(async \(again: boolean\)[\s\S]{0,120}await sidecarCmd\.close\(\)/, 'Phase 12 session outlives its tab'],
  [COMPONENTS + 'chat/ChatMenu.tsx', null, /data-slot="popover-content" role="menu"/, 'Phase 12 chat menu over the browser'],
  // Phase 12 Pillar 1: Reveal path/command injection blocking, macOS bundle reveal safety, & safe CMD paste sanitization
  [CORE + 'reveal.rs', 'check_malicious_input', /raw\.contains\('\\0'\)/, P12_INJECTION],
  [CORE + 'reveal.rs', 'check_malicious_input', /trimmed\.contains\('`'\) \|\| trimmed\.contains\("\$\("\)/, P12_INJECTION],
  [CORE + 'reveal.rs', 'check_malicious_input', /matches!\(c, ';' \| '\|' \| '&' \| '>' \| '<'\)/, P12_INJECTION],
  [CORE + 'reveal.rs', 'check_malicious_input', /trimmed\.starts_with\('-'\)/, P12_INJECTION],
  [CORE + 'reveal.rs', 'check_malicious_input', /trimmed\.starts_with\(r"\\\\"\) \|\| trimmed\.starts_with\("\/\/"\)/, P12_INJECTION],
  [CORE + 'reveal.rs', 'check_malicious_input', /"javascript:"/, P12_INJECTION],
  [CORE + 'reveal.rs', 'check_malicious_input', /has_parent_traversal\(trimmed\)/, P12_INJECTION],
  [CORE + 'reveal.rs', 'is_macos_bundle', /MACOS_BUNDLE_EXTENSIONS/, P12_INJECTION],
  [CORE + 'reveal.rs', 'is_macos_bundle', /path\.join\("Contents"\)\.join\("Info\.plist"\)\.exists\(\)/, P12_INJECTION],
  [CORE + 'reveal.rs', 'macos_open_args', /if is_file \|\| is_macos_bundle\(path\) \{\s*vec!\["-R", "--", path_str\]/, P12_INJECTION],
  [CORE + 'reveal.rs', 'resolve_reveal_target', /check_malicious_input\(fallback_dir\)/, P12_INJECTION],
  [CORE + 'reveal.rs', 'resolve_reveal_target', /platform::canonicalize\(fallback_raw\)/, P12_INJECTION],
  [CORE + 'reveal.rs', 'resolve_reveal_target', /check_malicious_input\(raw_candidate\)/, P12_INJECTION],
  [CORE + 'reveal.rs', 'resolve_reveal_target', /!real\.starts_with\(&home\)/, P12_INJECTION],
  [CORE + 'reveal.rs', 'resolve_reveal_target', /!real\.starts_with\(&canonical_fallback\)/, P12_INJECTION],
  [CORE + 'reveal.rs', 'resolve_reveal_target', /^(?![\s\S]*real\.is_file\(\);)[\s\S]*real\.is_file\(\) \|\| is_macos_bundle\(&real\);/, P12_INJECTION],
  [CORE + 'sidecar_cmd.rs', 'sanitize_paste_text', /strip_ansi_sequences\(raw\)/, P12_INJECTION],
  [CORE + 'sidecar_cmd.rs', 'sanitize_paste_text', /code <= 0x1F \|\| code == 0x7F \|\| \(0x80\.\.=0x9F\)\.contains\(&code\)/, P12_INJECTION],
  ['src-tauri/src/sidecar_cmd.rs', 'paste', /^(?![\s\S]*(?:\\r|\\n|build_sentinel_command))[\s\S]*let sanitized = sanitize_paste_text\(raw_text\);[\s\S]*active\.session\.write_raw\(sanitized\.text\.as_bytes\(\)\)\?;/, P12_INJECTION],
  ['src/renderer/src/lib/chat-selection.ts', null, /export function webAddress\(text: string\): string \| null \{\s*const address = text\.trim\(\)\s*return httpAddress\(address\) \? address : null\s*\}/, P12_INJECTION],
  // Phase 12 Pillar 2: TPS zero-division / NaN / Infinity / error / fake-number blocking
  [CORE + 'usage.rs', 'safe_tps', /if tokens == 0 \|\| ms == 0 \{\s*return None;\s*\}/, P12_PERF],
  [CORE + 'usage.rs', 'safe_tps', /if !rate\.is_finite\(\) \|\| rate <= 0\.0 \{\s*return None;\s*\}/, P12_PERF],
  [CORE + 'usage.rs', 'compute_perf', /if !succeeded && !streaming \{\s*return TurnPerfMetrics \{/, P12_PERF],
  [CORE + 'usage.rs', 'compute_perf', /\(Some\(read\), Some\(total\)\) if total > 0 =>/, P12_PERF],
  [CORE + 'usage.rs', 'compute_perf', /rounded\.is_finite\(\)\.then_some\(rounded\.clamp\(0\.0, 100\.0\)\)/, P12_PERF],
  ['src/renderer/src/lib/perf.ts', null, /const isCount = \(value: unknown\): value is number => typeof value === 'number' && Number\.isFinite\(value\) && value >= 0/, P12_PERF],
  ['src/renderer/src/lib/perf.ts', null, /Number\(text\) === 0 \? null : `\$\{text\} t\/s`/, P12_PERF],
  ['src/renderer/src/lib/perf.ts', null, /isCount\(cached\) && isCount\(percent\) && percent <= 100/, P12_PERF],
  // Phase 12 Pillar 3: Sidecar CMD AccessMode, CLI anti-spoofing, user-only approval, stale-dir strip, 0 orphans, main-only IPC
  ['crates/orca-lite-cli/src/cmd.rs', 'env_context', /std::env::var\("ORCA_LITE_SIDE_CHAT"\)/, P12_CMD_SAFETY],
  ['crates/orca-lite-cli/src/cmd.rs', 'parse_cmd_args', /arg == "--mode" \|\| arg\.starts_with\("--mode="\) \|\| arg == "--access-mode" \|\| arg\.starts_with\("--access-mode="\)/, P12_CMD_SAFETY],
  [CORE + 'sidecar_cmd.rs', null, /#\[serde\(tag = "action", rename_all = "snake_case", deny_unknown_fields\)\]\s*pub enum CmdRpcRequest \{\s*Status,\s*Run \{/, P12_CMD_SAFETY],
  [CORE + 'sidecar_cmd.rs', 'classify_command', /extract_command_segments\(trimmed\)/, P12_CMD_SAFETY],
  [CORE + 'sidecar_cmd.rs', 'classify_command', /git_subcommands\(seg\)/, P12_CMD_SAFETY],
  [CORE + 'sidecar_cmd.rs', 'collect_command_segments', /MAX_QUOTE_DEPTH/, P12_CMD_SAFETY],
  [CORE + 'sidecar_cmd.rs', 'collect_command_segments', /nested_fragments\.push\(frag\);/, P12_CMD_SAFETY],
  [CORE + 'sidecar_cmd.rs', 'git_subcommands', /arg == "-C"/, P12_CMD_SAFETY],
  [CORE + 'sidecar_cmd.rs', 'git_subcommands', /arg == "-c"/, P12_CMD_SAFETY],
  [CORE + 'sidecar_cmd.rs', 'git_subcommands', /"--git-dir"/, P12_CMD_SAFETY],
  [CORE + 'sidecar_cmd.rs', 'git_subcommands', /"--work-tree"/, P12_CMD_SAFETY],
  [CORE + 'sidecar_cmd.rs', 'build_sentinel_command', /encode_base64\(normalized\.as_bytes\(\)\)/, P12_CMD_SAFETY],
  [CORE + 'sidecar_cmd.rs', 'build_sentinel_command', /FromBase64String\('\{b64\}'\)/, P12_CMD_SAFETY],
  [CORE + 'sidecar_cmd.rs', 'build_sentinel_command', /Test-Path -LiteralPath '\{sq_dir\}' -PathType Container/, P12_CMD_SAFETY],
  [CORE + 'sidecar_cmd.rs', 'build_sentinel_command', /Set-Location -LiteralPath '\{sq_dir\}' -ErrorAction Stop/, P12_CMD_SAFETY],
  [CORE + 'sidecar_cmd.rs', 'build_sentinel_command', /if cd -- \{sq_dir\}; then \{eval_expr\}; __olc_rc=\$\?; else __olc_rc=\$\?; fi;/, P12_CMD_SAFETY],
  [CORE + 'sidecar_cmd.rs', 'bind', /stream\.peer_cred\(\)/, P12_CMD_SAFETY],
  [CORE + 'sidecar_cmd.rs', 'bind', /libc::geteuid\(\)/, P12_CMD_SAFETY],
  [CORE + 'sidecar_cmd.rs', 'append_audit_log', /sanitized\.command = redact::redact\(&sanitized\.command, true\);/, P12_CMD_SAFETY],
  [CORE + 'sidecar_cmd.rs', 'append_audit_log', /platform::open_private\(/, P12_CMD_SAFETY],
  [CORE + 'config.rs', null, /const OWN_ENTRIES: [^=]*= \[[^\]]*"cmd-audit\.jsonl",[^\]]*\];/, P12_CMD_SAFETY],
  ['src-tauri/src/sidecar_cmd.rs', 'start_rpc', /tauri::async_runtime::handle/, P12_CMD_SAFETY],
  ['src-tauri/src/sidecar_cmd.rs', 'approve', /orca_lite_core::require_user\(\)\?;/, P12_CMD_SAFETY],
  ['src-tauri/src/sidecar_cmd.rs', 'reject', /orca_lite_core::require_user\(\)\?;/, P12_CMD_SAFETY],
  ['src-tauri/src/sidecar_cmd.rs', 'exec', /\.is_none_or\(\|root\| !is_within_workspace\(Path::new\(&exec_cwd\), root\)\)/, P12_CMD_SAFETY],
  ['src-tauri/src/sidecar_cmd.rs', 'exec', /if access_mode == AccessMode::Read \{\s*let result = SidecarCmdExecResult \{\s*status: "permission_denied"\.into\(\)/, P12_CMD_SAFETY],
  ['src-tauri/src/sidecar_cmd.rs', 'exec', /if !Path::new\(&exec_cwd\)\.is_dir\(\) \{/, P12_CMD_SAFETY],
  ['src-tauri/src/sidecar_cmd.rs', 'exec', /Working directory does not exist:/, P12_CMD_SAFETY],
  ['src-tauri/src/sidecar_cmd.rs', 'exec', /AccessMode::Ask => true,\s*AccessMode::Edit => danger\.dangerous \|\| out_of_workspace,\s*AccessMode::Full => false,/, P12_CMD_SAFETY],
  ['src-tauri/src/sidecar_cmd.rs', 'run_in_live_pty', /^(?![\s\S]*needs_cd)[\s\S]*active\.cwd = exec_cwd\.to_string\(\);/, P12_CMD_SAFETY],
  ['src-tauri/src/sidecar_cmd.rs', 'run_in_live_pty', /Some\(PathBuf::from\(exec_cwd\)\)/, P12_CMD_SAFETY],
  ['src-tauri/src/sidecar_cmd.rs', 'resolve_authoritative_access', /if is_side_chat \{\s*return \(AccessMode::Read, None\);\s*\}/, P12_CMD_SAFETY],
  ['src-tauri/src/sidecar_cmd.rs', 'resolve_authoritative_access', /if is_agent && thread_id\.is_none\(\) && bot\.is_none\(\) \{\s*return \(AccessMode::Read, None\);\s*\}/, P12_CMD_SAFETY],
  ['src-tauri/src/sidecar_cmd.rs', 'resolve_authoritative_access', /let active_floor = self\.agents\.most_restrictive_active_access\(\);/, P12_CMD_SAFETY],
  ['src-tauri/src/sidecar_cmd.rs', 'resolve_authoritative_access', /min_restrictive\(mode, floor\)/, P12_CMD_SAFETY],
  ['src-tauri/src/sidecar_cmd.rs', 'clamped_ui_mode', /Some\(mode @ \(AccessMode::Read \| AccessMode::Ask \| AccessMode::Edit\)\) => mode,\s*_ => AccessMode::Read,/, P12_CMD_SAFETY],
  ['src-tauri/src/sidecar_cmd.rs', 'build_sidecar_pty_env', /vars\.retain\(\|\(k, _\)\| !child_env::is_stale_dir\(k\)\);/, P12_CMD_SAFETY],
  ['src-tauri/src/sidecar_cmd.rs', 'stop_active_session', /libc::SIGTERM[\s\S]*libc::SIGKILL[\s\S]*drain_pending_dispose_escalations/, P12_CMD_SAFETY],
  ['src-tauri/src/lib.rs', 'shutdown', /self\.sidecar_cmd\.shutdown\(\);/, P12_CMD_SAFETY],
  ['src-tauri/src/lib.rs', 'allowed_command', /^(?![\s\S]*(?:sidecar_cmd_|reveal_path_in_file_manager|get_session_perf_metrics))[\s\S]*label == "main" \|\| label == "sidecar"/, P12_CMD_SAFETY],
  // Phase 12 Pillar 4: Main/bot header Sidecar toggle icon & 900px 0px overflow
  [COMPONENTS + 'shell/SidecarToggle.tsx', null, /PanelRight, PanelRightClose[\s\S]*data-testid="header-sidecar-toggle"[\s\S]*aria-label=\{label\}[\s\S]*aria-pressed=\{open\}/, P12_TOGGLE_LAYOUT],
  [COMPONENTS + 'workspace/WorkspacePage.tsx', null, /<SidecarToggle \/>/, P12_TOGGLE_LAYOUT],
  [COMPONENTS + 'bots/BotsPage.tsx', null, /<SidecarToggle \/>/, P12_TOGGLE_LAYOUT],
  [COMPONENTS + 'shell/StatusBar.tsx', null, /data-testid="perf-metrics" className="min-w-0 shrink-\[0\.1\] truncate tabular-nums"[\s\S]*flex h-4 items-center gap-4 overflow-hidden whitespace-nowrap/, P12_TOGGLE_LAYOUT],
  // Phase 12 Pillar 5: macOS/Windows shell & file-manager compatibility
  [CORE + 'sidecar_cmd.rs', null, /pub const POWERSHELL_UTF8_INIT:[\s\S]*resolve_windows_shell_from[\s\S]*"pwsh\.exe"[\s\S]*"-NoLogo"[\s\S]*"powershell\.exe"/, P12_COMPAT],
  [CORE + 'reveal.rs', null, /Command::new\("\/usr\/bin\/open"\)[\s\S]*child_env::drop_stale_dirs\(&mut cmd\)[\s\S]*Command::new\("explorer\.exe"\)[\s\S]*child_env::drop_stale_dirs\(&mut explorer\)/, P12_COMPAT],
  // Phase 12 R3: Built-in browser close race guardrails
  [BROWSER_VIEW, null, /const close = async \(\) => \{\s*setAsking\(false\)\s*closing\.current = true\s*ending\.current = true\s*setState\(\(prev\) => \(prev \? \{ \.\.\.prev, open: false \} : prev\)\)\s*try \{\s*await browser\.close\(\)\s*browserClosed\(\)/, P12_BROWSER_CLOSE_RACE],
  [BROWSER_VIEW, null, /if \(\(closing\.current \|\| ending\.current\) && text === CLOSED_ERROR\) return\s*log\('warn', 'browser_ui_failed'/, P12_BROWSER_CLOSE_RACE],
  [BROWSER_VIEW, null, /if \(ending\.current && value\.open\) return\s*closing\.current = !value\.open/, P12_BROWSER_CLOSE_RACE],
  [BROWSER_VIEW, null, /function Comments\([\s\S]*?if \(!open \|\| closing\.current\) return\s*let active = true/, P12_BROWSER_CLOSE_RACE],
  [BROWSER_CHILD, 'set_bounds_if_open', /let Some\(browser\) = current\(\) else \{\s*return Ok\(None\);\s*\};/, P12_BROWSER_CLOSE_RACE],
  [BROWSER_CHILD, 'set_visible_if_open', /let Some\(browser\) = current\(\) else \{\s*return Ok\(false\);\s*\};/, P12_BROWSER_CLOSE_RACE],
  [BROWSER_CHILD, 'browser_set_bounds', /let Some\(browser\) = set_bounds_if_open\(x, y, width, height, scale_factor\)\? else \{\s*return Ok\(\(\)\);\s*\};/, P12_BROWSER_CLOSE_RACE],
  [BROWSER_CHILD, 'browser_set_visible', /if !set_visible_if_open\(visible\)\? \{\s*return Ok\(\(\)\);\s*\}/, P12_BROWSER_CLOSE_RACE],
  [BROWSER_CHILD, 'annotations_or_closed', /if current\(\)\.is_none\(\) \{\s*return Ok\(State::default\(\)\.wrap\(json!\(\{"annotations": \[\]\}\), false\)\);\s*\}/, P12_BROWSER_CLOSE_RACE],
  [BROWSER_CHILD, 'browser_annotations_list', /annotations_or_closed\(\|\| match start\(handle, Request::Annotations \{ all \}, None\)\?/, P12_BROWSER_CLOSE_RACE],
  ['src/renderer/src/lib/browser.ts', null, /call<number>\('browser_chat_send', \{ threadId, message, includeContext, maxChars, options \}\)/, 'Phase 10A typed chat endpoint'],
  [COMPONENTS + 'sidecar/SidecarBrowserVault.tsx', null, /^(?![\s\S]*(?:console\.|localStorage|sessionStorage|indexedDB|JSON\.stringify|setPassword\(|(?:log|call|report)\([^\n]*(?:password|field\.value)|browser\.chatSend))[\s\S]*const password = field\.value\s+field\.value = ''[\s\S]*browser\.vaultUpdate\(initial.id, entry, password \|\| undefined\)[\s\S]*browser\.vaultAdd\(entry, password\)[\s\S]*type="password"[^>]*autoComplete="new-password"/, 'Phase 10A private credential input'],
  [COMPONENTS + 'sidecar/SidecarBrowserChat.tsx', null, /^(?![\s\S]*(?:browser\.(?:pageContext\b|snapshot|vault\w+)|document\.|innerHTML|innerText|textContent|chat_send['"]|dangerouslySetInnerHTML))[\s\S]*const question = current\.draft\?\.trim\(\)[\s\S]*await browser\.chatSend\(id, question, includeContext, options\)/, 'Phase 10A page chat boundary'],
  [COMPONENTS + 'sidecar/SidecarBrowserBookmarks.tsx', null, /validate\(url\)\s+await browser\.saveBookmark\([\s\S]*validate\(item.url\)\s+await browser\.openBookmark\(item.id\)[\s\S]*validate\(url\)\s+await browser\.saveBookmark\(/, 'Phase 10A bookmark commands'],
  [CORE + 'browser_login.js', null, /const destinationSafe = [^\n]*getAttribute\('formaction'\)[^\n]*\.origin === entry\.origin[\s\S]*const submitStep2 = [\s\S]*getAttribute\('formmethod'\)[\s\S]*destinationSafe\(pwForm, pwSubmit\) && \(event\.defaultPrevented \|\| method\.toLowerCase\(\) === 'post'\)\s*if \(!submitted\) event\.preventDefault\(\)\s*\}\s*if \(pwForm\) window\.addEventListener\('submit', guard\)[\s\S]*set\.call\(pwEl, ''\)[\s\S]*const safeDestination = [^\n]*getAttribute\('formaction'\)/, 'Phase 10A safe form submission'],
  [CORE + 'browser_login.js', null, /getAttribute\('formaction'\)[\s\S]*\.origin === entry.origin[\s\S]*if \(!safeDestination\(\)\) return mismatch[\s\S]*getAttribute\('formmethod'\)[\s\S]*method\.toLowerCase\(\) === 'post'[\s\S]*if \(!submitted\) event\.preventDefault\(\)[\s\S]*addEventListener\('submit', guard\)[\s\S]*set\.call\(password, ''\)/, 'Phase 10A safe form submission'],
  [VAULT, 'validate_vault_origin', /browser_policy::validate_navigation_url\(raw\)\?;[\s\S]*authority\.contains[\s\S]*!normalized\.starts_with\("https:\/\/"\)[\s\S]*Some\("localhost" \| "127\.0\.0\.1"\)/, 'Phase 10A vault origin'],
  [VAULT, 'origins_strictly_match', /validate_vault_origin\(a\),\s*validate_vault_origin\(b\)[\s\S]*if left\s*==\s*right/, 'Phase 10A exact origin'],
  [VAULT, null, /#\[cfg\(target_os = "macos"\)\]\s*#\[path = "browser_keychain.rs"\]\s*mod native;\s*#\[cfg\(windows\)\]\s*#\[path = "browser_credentials.rs"\]\s*mod native;[\s\S]*#\[cfg\(not\(test\)\)\]\s*use native as backend;[\s\S]*#\[cfg\(test\)\]\s*mod backend/, 'Phase 10A native storage'],
  [KEYCHAIN, 'sibling_executable', /"orca-lite" => "OrcaLite",\s*"OrcaLite" => "orca-lite",\s*_ => return None,[\s\S]*current\.parent\(\)\?\.join\(sibling\)[\s\S]*fs::symlink_metadata\(&path\)\.ok\(\)\?\.is_file\(\)\.then_some\(path\)/, 'Phase 10A Keychain sibling must be a regular file'],
  [KEYCHAIN, 'access', /SecTrustedApplicationCreateFromPath\(\s*ptr::null\(\),\s*&mut self_app[\s\S]*vec!\[owned\(self_app\)\?\][\s\S]*sibling_executable\(&current\)[\s\S]*SecTrustedApplicationCreateFromPath\(\s*path\.as_ptr\(\),\s*&mut twin[\s\S]*apps\.push\(owned\(twin\)\?\)[\s\S]*CFArray::from_CFTypes\(&apps\)[\s\S]*SecAccessCreate\(\s*label\.as_concrete_TypeRef\(\),\s*trusted\.as_concrete_TypeRef\(\),/, 'Phase 10A Keychain ACL for the GUI and CLI'],
  [KEYCHAIN, 'write', /wrap_under_get_rule\(kSecAttrAccess\), access\(\)\?[\s\S]*let add = CFDictionary::from_CFType_pairs\(&pairs\)[\s\S]*SecItemAdd\(add\.as_concrete_TypeRef\(\)/, 'Phase 10A Keychain ACL on creation'],
  [KEYCHAIN, 'query', /wrap_under_get_rule\(kSecUseAuthenticationUI\),\s*CFString::wrap_under_get_rule\(kSecUseAuthenticationUIFail\)/, 'Phase 10A Keychain noninteractive authentication'],
  [KEYCHAIN, 'write', /let mut pairs = query\(ns, id\);\s*let filter = CFDictionary::from_CFType_pairs\(&pairs\)[\s\S]*-25299 => status\(SecItemUpdate\(\s*filter\.as_concrete_TypeRef\(\),\s*CFDictionary::from_CFType_pairs\(&\[value_data\]\)/, 'Phase 10A Keychain noninteractive add and data-only update'],
  [KEYCHAIN, 'read', /let mut pairs = query\(ns, id\);[\s\S]*let lookup = CFDictionary::from_CFType_pairs\(&pairs\)[\s\S]*SecItemCopyMatching\(\s*lookup\.as_concrete_TypeRef\(\)/, 'Phase 10A Keychain noninteractive lookup'],
  [KEYCHAIN, 'remove', /CFDictionary::from_CFType_pairs\(&query\(ns, id\)\)[\s\S]*SecItemDelete\(filter\.as_concrete_TypeRef\(\)/, 'Phase 10A Keychain noninteractive deletion'],
  [KEYCHAIN, 'disable_ui_prompts', /status\(unsafe \{ SecKeychainSetUserInteractionAllowed\(0\) \}\)/, 'Phase 10A Keychain owner disables file keychain prompts'],
  [KEYCHAIN, 'write', /\{\s*disable_ui_prompts\(\)\?;\s*if let Some\(sibling\) = gui_owner\(\)\? \{\s*return delegate\(&sibling, ns, id, Some\(value\)\);/, 'Phase 10A Keychain owner stores'],
  [KEYCHAIN, 'remove', /\{\s*disable_ui_prompts\(\)\?;\s*if let Some\(sibling\) = gui_owner\(\)\? \{\s*return delegate\(&sibling, ns, id, None\);/, 'Phase 10A Keychain owner removes'],
  [KEYCHAIN, 'read', /^(?![\s\S]*delegate\()[\s\S]*\{\s*disable_ui_prompts\(\)\?;\s*let mut pairs = query\(/, 'Phase 10A Keychain owner reads locally without prompts'],
  [KEYCHAIN, 'gui_owner', /std::env::current_exe\(\)[\s\S]*current\.file_name\(\)[^\n]* == Some\("orca-lite"\) \{\s*return Ok\(sibling_executable\(&current\)\);/, 'Phase 10A Keychain owner is the GUI sibling'],
  [KEYCHAIN, 'delegate', /crate::require_user\(\)\?;\s*let flag = if value\.is_some\(\) \{ STORE \} else \{ REMOVE \};\s*let mut frame = Zeroizing::new[\s\S]*let keys = \["HOME", "CFFIXED_USER_HOME", "TMPDIR", "USER", "PATH"\];\s*let mut child = Command::new\(sibling\)\s*\.env_clear\(\)\s*\.envs\(\s*keys\.into_iter\(\)\s*\.filter_map\(\|key\| std::env::var_os\(key\)\.map\(\|v\| \(key, v\)\)\),?\s*\)\s*\.arg\(flag\)\s*\.stdin\(Stdio::piped\(\)\)\s*\.stdout\(Stdio::null\(\)\)\s*\.stderr\(Stdio::null\(\)\)\s*\.spawn\(\)/, 'Phase 10A Keychain owner stdin only'],
  [KEYCHAIN, 'delegate', /pipe\.write_all\(&frame\)[\s\S]*drop\(frame\);[\s\S]*Instant::now\(\) < deadline[\s\S]*child\.try_wait\(\)[\s\S]*child\.kill\(\)[\s\S]*child\.wait\(\)/, 'Phase 10A Keychain owner timeout and cleanup'],
  [KEYCHAIN, 'internal_frame', /Zeroizing::new[\s\S]*\.take\(FRAME_LIMIT as u64 \+ 1\)[\s\S]*frame\.len\(\) > FRAME_LIMIT[\s\S]*!hex\(ns, 32\)[\s\S]*VaultRef::from_id\(id\)\?;[\s\S]*match flag \{\s*STORE => \{[\s\S]*REMOVE if blob\.is_empty\(\) => None,\s*_ => return Err/, 'Phase 10A Keychain owner bounded frame'],
  [KEYCHAIN, 'run_internal_keychain_op', /\{\s*crate::require_user\(\)\?;\s*let \(ns, id, value\) = internal_frame\(flag, input\)\?;\s*match value \{\s*Some\(value\) => write\(&ns, id\.id\(\), &value\),\s*None => remove\(&ns, id\.id\(\)\),\s*\}\s*\}$/, 'Phase 10A Keychain owner accepts only user writes and removals'],
  [CORE + 'lib.rs', 'require_user', /if \[config::AGENT_ENV, "ORCA_LITE_SENDER"\]\s*\.iter\(\)\s*\.any\(\|key\| std::env::var_os\(key\)\.is_some\(\)\)\s*\{\s*return Err/, 'Phase 10A Keychain owner excludes agents and senders'],
  ['src-tauri/src/main.rs', 'main', /^(?![\s\S]*(?:--internal-vault-(?:read|get)|\bread\(|\bprintln!))[\s\S]*!matches!\(flag, "--internal-vault-store" \| "--internal-vault-remove"\)\s*\|\| args\.next\(\)\.is_some\(\)\s*\|\| orca_lite_core::require_user\(\)\.is_err\(\)\s*\|\| orca_lite_core::browser_vault::run_internal_keychain_op\(flag, std::io::stdin\(\)\.lock\(\)\)\.is_err\(\)[\s\S]*std::process::exit\(1\);[\s\S]*return;[\s\S]*orca_lite_lib::run\(\)/, 'Phase 10A Keychain owner user-only entry point'],
  [KEYCHAIN, null, /const STORE: &str = "--internal-vault-store";\s*const REMOVE: &str = "--internal-vault-remove";\s*const FRAME_LIMIT: usize = 8192;/, 'Phase 10A Keychain owner operations'],
  [KEYCHAIN, null, /^(?![\s\S]*Command::[\s\S]*Command::)[\s\S]*Command::new\(sibling\)[\s\S]*match SecItemAdd\([\s\S]*SecItemUpdate\([\s\S]*SecItemCopyMatching\([\s\S]*SecItemDelete\(/, 'Phase 10A native Keychain'],
  [CORE + 'browser_credentials.rs', null, /^(?![\s\S]*Command::)[\s\S]*CRED_PERSIST_LOCAL_MACHINE[\s\S]*CredWriteW\([\s\S]*CredReadW\([\s\S]*CredFree\([\s\S]*CredDeleteW\(/, 'Phase 10A native Credential Manager'],
  [STORE, 'checked_url', /browser_policy::validate_navigation_url\(url\)\?;[\s\S]*browser_policy::destination\(url\)/, 'Phase 10A safe bookmark URLs'],
  [STORE, 'save_bookmark', /let url = checked_url\(&url\)\?;[\s\S]*persist_bookmarks\(/, 'Phase 10A bookmark save'],
  [STORE, 'bookmark_url', /checked_url\(&item.url\)/, 'Phase 10A bookmark open'],
  [BROWSER_CHILD, 'fill_login', /!vault::origins_strictly_match\(&entry.origin, &expected\)[\s\S]*!login_origin\([\s\S]*vault::preflight\([\s\S]*if status != "ready"[\s\S]*login_origin\([\s\S]*vault::prepare_submission\([\s\S]*!login_origin\([\s\S]*submission.evaluate\(/, 'Phase 10A preflight before keychain'],
  [BROWSER_CHILD, 'login_origin', /!session\.sync_url\(&browser.view\)[\s\S]*vault::origins_strictly_match\(&current, &entry.origin\)/, 'Phase 10A live origin'],
  [BROWSER_CHILD, 'login_eval', /^(?![\s\S]*(?:print\w*!|format!|json!|log)\s*\([^)]*script)[\s\S]*view\.evaluate_script_with_callback\(script[\s\S]*\.map_err\(\|_\|/, 'Phase 10A private evaluation'],
  [BROWSER_CHILD, 'finish_context', /!session\.sync_url\([\s\S]*\.wrap\(json!\(\{"text":excerpt.text,"annotations":pins\}/, 'Phase 10A wrap page context'],
  ['src-tauri/src/commands.rs', 'browser_chat_send', /browser_page_context\([\s\S]*data\["untrusted_web_content"\]\["untrusted"\] != true[\s\S]*app.send\(&thread, &message, false, None,/, 'Phase 10A chat context'],
  [CORE + 'browser_login.js', null, /^(?![\s\S]*console\.)[\s\S]*window === window\.top && window\.location.origin === entry.origin[\s\S]*if \(!secret\) return 'ready'[\s\S]*!topOrigin\(\)[\s\S]*set.call\(password, secret\(\)\)/, 'Phase 10A top document'],
  ['crates/orca-lite-cli/src/browser.rs', 'vault', /^(?![\s\S]*\("password",)[\s\S]*\("password-stdin", "stdin", Switch\)[\s\S]*require_user\(\)[\s\S]*VaultSecret::from_stdin\(/, 'Phase 10A stdin only'],
  [BROWSER_CHILD, null, /window !== window\.top[\s\S]*addEventListener\('keydown'[\s\S]*if \(!e\.isTrusted \|\|[\s\S]*addEventListener\('wheel'[\s\S]*if \(!e\.isTrusted \|\|[\s\S]*with_initialization_script_for_main_only\(keys\.script\(\), true\)[\s\S]*if let Some\(direction\) = keys\.direction\(message\.body\(\)\)[\s\S]*emit\(&ih, "browser:zoom-key"/, 'Phase 10A trusted child shortcuts'],
  [BROWSER_CHILD, 'sync_url', /match view\.url\(\) \{\s*Ok\(live\) => self\.accept_engine_url\(live\)/, 'Phase 9 read the engine URL'],
  [BROWSER_CHILD, 'accept_engine_url', /if browser_policy::validate_navigation_url\(&live\)\.is_err\(\) \{[\s\S]*return false;[\s\S]*state\.url = live;\s*self\.draft\.take\(\);\s*self\.refs\.borrow_mut\(\)\.clear\(\)/, 'Phase 9 validate live URLs and expire stale selections'],
  [BROWSER_CHILD, 'accepts_pin', /state\.picker_enabled && pin\.url == state\.url\s*\}$/, 'Phase 9 verify pin origin'],
  [BROWSER_CHILD, 'receive', /Message::PinSelect[\s\S]*if self\.sync_url\(&view\) \{\s*if self\.state\.borrow\(\)\.url != previous \{\s*self\.publish\(handle\);\s*\}\s*if self\.accepts_pin\(&pin\) \{\s*emit\(handle, "browser:pin-selected"/, 'Phase 9 synchronize before pin selection'],
  [BROWSER_CHILD, 'publish', /self\.sync_url\(&view\);[\s\S]*emit\(handle, "browser:state"/, 'Phase 9 publish the live URL'],
  [BROWSER_CHILD, 'start', /let synced = session\.sync_url\(view\);\s*if !synced && matches!\(request, Request::Zoom \{ \.\. \} \| Request::PageContext \{ \.\. \}\)[\s\S]*if synced && session\.state\.borrow\(\)\.url != previous[\s\S]*Request::Annotations \{ all \}[\s\S]*\.wrap\(/, 'Phase 9 refresh RPC origin'],
  [BROWSER_CHILD, 'finish_dom', /if !session\.sync_url\(&view\)[\s\S]*\.wrap\(/, 'Phase 9 refresh snapshot origin'],
  [BROWSER_CHILD, 'render_picker', /!session\.sync_url\(&browser\.view\) && enabled[\s\S]*a\.pin\.url == url/, 'Phase 9 refresh picker origin'],
  [BROWSER_CHILD, 'browser_picker_set', /session\.sync_url\(&browser\.view\);\s*render_picker\(&browser, enabled\)\?;\s*session\.draft\.take\(\);/, 'Phase 9 drop discarded drafts'],
  [BROWSER_RPC, 'call', /let status = matches!\(request, Request::Status\);[\s\S]*PlatformClient::connect\(&endpoint\(config\)\)\.map_err\(error\)\? else \{\s*return if status \{\s*closed\(\)/, 'Phase 9 stale browser token only means closed for status'],
  [CORE + 'config.rs', null, /const OWN_ENTRIES:[^=]*= \[[^\]]*"browser-profile",\s*"browser-captures",/, 'Phase 9 recognize browser data directories'],
  [BROWSER_VIEW, null, /setPin\(\(prev\) => \(prev && prev\.url === state\?\.url \? prev : null\)\)/, 'Phase 9 keep matching SPA drafts'],
  [BROWSER_VIEW, null, /closing\.current = !value\.open/, 'Phase 9 reset the close flag'],
  [BROWSER_VIEW, null, /label="Discard draft"[\s\S]*await browser\.picker\(true\)\s*dismiss\(\)/, 'Phase 9 redraw saved pins on discard'],
  [BROWSER_VIEW, null, /await Promise\.race\(\[\s*browser\.screenshot\(\)[\s\S]*window\.setTimeout\([\s\S]*if \(current !== revision\) return\s*visible = false\s*await browser\.setVisible\(false\)/, 'Phase 9 capture before hiding and ignore stale results'],
  [BROWSER_CHILD, 'finish_dom', /Ok\(session\.state\.borrow\(\)\.wrap\(json!\(\{"elements":elements\}\), truncated\)\)/, 'Phase 9 wrap snapshots'],
  [BROWSER_CHILD, 'start', /session\.state\.borrow\(\)\.wrap\(json!\(\{"annotations":list\}\), false\)[\s\S]*if key\.is_some\(\) \{\s*state\.wrap\(json!\(\*state\), false\)/, 'Phase 9 wrap RPC state and comments'],
  [BROWSER_CHILD, 'save', /root\.join\("browser-captures"\)[\s\S]*platform::is_link\(&folder\)[\s\S]*platform::open_private\([^\n]*\.create_new\(true\)/, 'Phase 9 private annotation capture'],
  ['crates/orca-lite-cli/src/browser.rs', 'run', /request\.validate\(&browser_rpc::caller_mode\(\)\).map_err\(invalid\)\?;[\s\S]*browser_rpc::call\(&config, request\)/, 'Phase 9 check CLI access'],
  [BROWSER_CHILD, null, /use wry::\{[^}]*WebViewBuilder\}/, 'Phase 9 direct wry child only'],
  [BROWSER_CHILD, 'build', /WebViewBuilder::new_with_web_context\(&mut web_context\)[\s\S]*\.build_as_child\(&parent_window\)[\s\S]*let server = Server::bind\(&app.config[\s\S]*_server: server/, 'Phase 9 create child and RPC on demand'],
  [BROWSER_CHILD, 'shutdown', /BROWSER\.take\(\)[\s\S]*annotations\.borrow_mut\(\)\.clear\(\)/, 'Phase 9 destroy the child and unsent captures'],
  [BROWSER_CHILD, 'start', /if matches!\(request, Request::Close\) \{\s*shutdown\(\);/, 'Phase 9 honor the close request'],
  [BROWSER_POLICY, 'blocked_v4', /ip\.octets\(\)\[0\] == 0\s*\|\| ip\.is_link_local\(\)\s*\|\| ip == Ipv4Addr::new\(100, 100, 100, 200\)[\s\S]*dev && ip\.is_loopback\(\)/, 'Phase 9 reserved IPv4 destinations'],
  [BROWSER_POLICY, 'destination', /if !matches!\(url\.scheme\(\), "http" \| "https"\)[\s\S]*url\.port\(\) == Some\(5183\)[\s\S]*name\.trim_end_matches\('\.'\)[\s\S]*"tauri\.localhost",\s*"ipc\.localhost",\s*"metadata\.google\.internal",\s*"metadata\.goog"[\s\S]*dev && \(name == "localhost"[\s\S]*Host::Ipv4\(ip\) => blocked_v4\(ip, dev\)[\s\S]*ip\.is_unicast_link_local\(\)[\s\S]*dev && ip\.is_loopback\(\)[\s\S]*0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254[\s\S]*ip\.to_ipv4\(\)\.is_some_and\(\|v4\| blocked_v4\(v4, dev\)\)[\s\S]*if blocked \|\| url\.as_str\(\)\.len\(\) > 4096 \{\s*return Err/, 'Phase 9 destination policy'],
  [BROWSER_POLICY, 'validate_navigation_url', /if raw == "about:blank" \{\s*Ok\(\(\)\)\s*\} else \{\s*destination\(raw\)\.map\(drop\)/, 'Phase 9 validate every navigation'],
  [BROWSER_POLICY, 'untrusted_web_content', /len\(\) > MAX_CONTENT[\s\S]*"untrusted_web_content":\{\s*"untrusted": true[\s\S]*"content":if overflow/, 'Phase 9 bound and label external data'],
  [BROWSER_RPC, 'bind', /crate::random_hex\(32\)[\s\S]*tokio::net::UnixListener::bind[\s\S]*platform::browser_pipe\(&name, true\)[\s\S]*platform::make_private_file\(&server.run.join\("browser.sock"\)\)[\s\S]*config::write_private\(&server.run.join\("browser.token"\), token.as_bytes\(\)\)/, 'Phase 9 private local RPC'],
  [CORE + 'platform_unix.rs', 'make_private_file', /Permissions::from_mode\(0o600\)/, 'Phase 9 browser file permissions'],
  [CORE + 'platform_windows.rs', 'browser_pipe', /D:P\(A;;GA;;;\{sid\}\)[\s\S]*\.reject_remote_clients\(true\)[\s\S]*\.create_with_security_attributes_raw/, 'Phase 9 private browser pipe'],
  [BROWSER_RPC, 'caller_mode', /if crate::require_user\(\)\.is_ok\(\)[\s\S]*else \{\s*std::env::var\("ORCA_LITE_ACCESS_MODE"\).unwrap_or_default\(\)/, 'Phase 9 fail closed on missing agent mode'],
  [BROWSER_RPC, 'validate', /if !matches!\(\s*self,\s*Self::Status \| Self::Snapshot \{ \.\. \} \| Self::Screenshot \| Self::Annotations \{ \.\. \}\s*\) && !AccessMode::parse\(mode\).is_ok_and\(\|m\| m.can_edit\(\)\)\s*\{\s*return Err[\s\S]*Self::Navigate \{ url \} => destination\(url\)/, 'Phase 9 read-only agent and navigation filter'],
  [BROWSER_RPC, 'call', /request\.validate\(&mode\)\?;[\s\S]*sidecars::ask_app\(config, sidecars::BROWSER/, 'Phase 9 check access before wake'],
  [COMPONENTS + 'sidecar/SidecarPanels.tsx', null, /lazy\(\(\) => import\('\.\/SidecarBrowser'\)\)[\s\S]*tab: ':browser'/, 'Phase 9 lazy browser tab'],
  [BROWSER_VIEW, null, /browser\.screenshot\(\)[\s\S]*browser\.setVisible\(false\)[\s\S]*browser\.setBounds\([\s\S]*browser\.setVisible\(true\)[\s\S]*new ResizeObserver[\s\S]*new MutationObserver[\s\S]*<img [^>]*src=\{image\}/, 'Phase 9 mask the native browser with a still'],
  [BROWSER_VIEW, null, /^(?![\s\S]*browser\.close\(\)[\s\S]*browser\.close\(\))[\s\S]*return \(\) => \{\s*active = false\s*changed\(\)\s*selected\(\)\s*if \(!closing\.current\) hiding = browser\.hide\(\)[\s\S]*const close = async \(\) => \{[\s\S]*?await browser\.close\(\)\s*browserClosed\(\)/, KEEPS_PAGE],
  [BROWSER_VIEW, null, /state\?\.activeRecording \|\| state\?\.activeReplay \|\| recorder\.active\) setAsking\(true\)/, 'Phase 11A closing the browser asks before it ends a recording or a replay'],
  [APP_STORE, null, /^(?![\s\S]*settings\.sidecarTab === ':browser'\) \{)[\s\S]*maxBrowserWidth = \(\): number => Math\.max\(560, window\.innerWidth - MIN_BROWSER_WIDTH\)[\s\S]*clamp\(width, MIN_BROWSER_WIDTH, maxBrowserWidth\(\), DEFAULT_BROWSER_WIDTH\)/, WIDE_DOCK],
  [COMPONENTS + 'sidecar/SidecarDock.tsx', null, /style=\{maximized \? \{ flex: '1 1 0%'[\s\S]*calc\(\$\{browserWidth\}px [\s\S]*max=\{maxBrowserWidth\(\)\} onResize=\{setBrowserWidth\}[\s\S]*min=\{260\} max=\{560\}[\s\S]*maximized && <div className="titlebar-traffic-light-pad/, WIDE_DOCK],
  ['src/renderer/src/App.tsx', null, /on\('browser:reveal',[\s\S]*showBrowser\(\)/, 'Phase 11A CLI browser open and run reveal a hidden browser tab'],
  [BROWSER_CHILD, 'start', /let is_open_request = matches!\(request, Request::Open \{ \.\. \}\);[\s\S]*if is_open_request \{\s*reveal\(handle\);/, 'Phase 11A CLI browser open reveals a hidden browser tab'],
  [BROWSER_REPLAY, 'serve', /Request::RunAction \{[\s\S]*?super::reveal\(app\);\s*Ok\(run_action_inner\(/, 'Phase 11A CLI browser run reveals a hidden browser tab'],
  [COMPONENTS + 'sidecar/SidecarBrowserRecorder.tsx', null, /aria-label="액션 재개"[\s\S]{0,120}browser\.actionResume\(play\.runId!\)\)\}[\s\S]*browser\.actionResume\(play\.runId!, true\)\)\}[\s\S]*aria-label="스텝 다시 시도"[\s\S]{0,120}browser\.actionResume\(play\.runId!, false\)\)\}/, RESUME_CHOICE],
  [COMPONENTS + 'settings/BrowserActionSettings.tsx', null, /resumeTest = async \(actionId: string, runId: string, skip\?: boolean\)[\s\S]*resumeTest\(action\.id, run\.result!\.runId\)\}\s*>\s*<Play [^>]*\/>\s*재개/, RESUME_CHOICE],
  [COMPONENTS + 'sidecar/SidecarBrowserRecorder.tsx', null, /play\.status === 'failed' && play\.resumable && play\.runId && \(\s*<ResumeChoices /, FAILED_GOES_ON],
  [COMPONENTS + 'settings/BrowserActionSettings.tsx', null, /run\.result\?\.status === 'failed' && run\.result\.resumable && \([\s\S]{0,160}<ResumeChoices /, FAILED_GOES_ON],
  [COMPONENTS + 'sidecar/SidecarBrowserRun.tsx', null, /const hard = reasons\.some\(\(reason\) => reason !== SENSITIVE\)[\s\S]*disabled=\{busy \|\| hard \|\| \(sensitive && !sure\)\}[\s\S]{0,140}actionApplyPatch\(actionId, patch\.id, sensitive \? true : undefined\)/, PATCH_BOUNDARY],
  ['src/renderer/src/lib/action-results.ts', null, /\(status === 'failed' && resumable\)\) return[\s\S]*known\.some\(\(one\) => one\.result\.runId === runId\)\) return/, RESULT_ONCE],
  [BROWSER_REPLAY, 'execute_engine', /if ctx\.cancelled\.load\(Ordering::Acquire\) \{[\s\S]{0,260}finish_with\("cancelled"[\s\S]{0,1000}if state\.autonomous_used && !state\.recovery_segments\.is_empty\(\) \{\s*if let Some\(patch\) = synthesize_recovery_patch\(/, P11B_SUCCESS_GATE],
  [BROWSER_REPLAY, 'execute_engine', /ActionStep::Wait \{[\s\S]*?if ctx\.cancelled\.load\(Ordering::Acquire\) \{\s*let live = ctx\.driver\.page_info\(\)\.await\.unwrap_or\(info\);[\s\S]{0,220}finish_with\("cancelled"/, P11B_SUCCESS_GATE],
  [BROWSER_REPLAY, 'execute_engine', /browser_actions::apply_recovery_patch\(ctx\.config, &state\.action\.id, patch, &\[\]\)/, P11B_SUCCESS_GATE],
  [BROWSER_REPLAY, 'resume_action_inner', /^(?![\s\S]*apply_recovery_patch)[\s\S]*if mode == Some\(ResumeMode::Abort\)/, P11B_SUCCESS_GATE],
  [BROWSER_REPLAY, 'browser_action_cancel', /^(?![\s\S]*apply_recovery_patch)[\s\S]*cancel_playback_internal\(\)/, P11B_SUCCESS_GATE],
  ['crates/orca-lite-cli/src/browser.rs', 'run', /cmd == "versions"[\s\S]{0,700}untrusted_web_content\([\s\S]{0,700}cmd == "rollback"[\s\S]{0,220}require_user\(\)[\s\S]{0,500}cmd == "recovery-mode"[\s\S]{0,220}require_user\(\)[\s\S]{0,700}cmd == "patch-apply"[\s\S]{0,300}require_user\(\)[\s\S]{0,700}cmd == "patch-dismiss"[\s\S]{0,200}require_user\(\)/, P11B_PATCH_GUARD],
  [BROWSER_ACTIONS, 'validate_recovery_patch', /if orig_vaults != next_vaults \{\s*push_reason\("vault_step_modification_blocked"\);/, P11B_PATCH_GUARD],
  [BROWSER_ACTIONS, 'validate_recovery_patch', /no_secret\(&steps_json\)\.is_err\(\) \|\| contains_forbidden_secret\(&steps_str, forbidden_secrets\)[\s\S]{0,80}push_reason\("secret_leak_blocked"\);/, P11B_PATCH_GUARD],
  [BROWSER_ACTIONS, 'validate_recovery_patch', /ActionStep::Navigate \{ url, \.\. \} => \{[\s\S]{0,300}original\.allowed_origins\.contains\(&origin\)[\s\S]{0,120}push_reason\("origin_expansion_blocked"\)/, P11B_PATCH_GUARD],
  [BROWSER_ACTIONS, 'validate_recovery_patch', /anchor\.url_pattern\.as_deref\(\)[\s\S]{0,600}origin_expansion_blocked/, P11B_PATCH_GUARD],
  [BROWSER_ACTIONS, 'validate_recovery_patch', /matches!\(step, ActionStep::FileInput \{ \.\. \}\)[\s\S]{0,80}push_reason\("file_input_blocked"\)/, P11B_PATCH_GUARD],
  [BROWSER_ACTIONS, 'validate_recovery_patch', /has_dangerous_scheme\(url\)[\s\S]{0,120}push_reason\("dangerous_scheme_blocked"\)/, P11B_PATCH_GUARD],
  [BROWSER_ACTIONS, 'validate_recovery_patch', /anchor\.is_password\(\)[\s\S]{0,80}push_reason\("password_field_blocked"\)/, P11B_PATCH_GUARD],
  [BROWSER_ACTIONS, 'validate_recovery_patch', /is_sensitive_action_text\(&candidate_text\)[\s\S]{0,80}push_reason\("sensitive_action_blocked"\);/, P11B_PATCH_GUARD],
  [BROWSER_ACTIONS, 'apply_recovery_patch', /let validation = validate_recovery_patch\(&original, &patch\.proposed_steps, patch\.guide_entry\.as_ref\(\), forbidden_secrets\);/, P11B_PATCH_GUARD],
  [BROWSER_ACTIONS, 'apply_recovery_patch', /if !validation\.allowed \{[\s\S]{0,360}has_secret_or_scheme_hazard/, P11B_PATCH_GUARD],
  [BROWSER_ACTIONS, 'apply_recovery_patch', /if original\.recovery_mode == RecoveryMode::Manual \{[\s\S]{0,420}applied: false,[\s\S]{0,450}pending_review: true,/, P11B_PATCH_GUARD],
  [BROWSER_ACTIONS, 'apply_pending_patch', /let validation = validate_recovery_patch\(&original, &patch\.proposed_steps, patch\.guide_entry\.as_ref\(\), &\[\]\);/, P11B_PATCH_GUARD],
  [BROWSER_ACTIONS, 'apply_pending_patch', /HARD_BLOCKED_REASONS\.contains[\s\S]{0,120}if !hard_blocked\.is_empty\(\) \{\s*return Err\(/, P11B_PATCH_GUARD],
  [BROWSER_ACTIONS, 'apply_pending_patch', /if !confirm_sensitive \{\s*return Err\(/, P11B_PATCH_GUARD],
  [BROWSER_ACTIONS, null, /pub const DEFAULT_MAX_AI_ACTIONS_PER_STEP: usize = 8;\s*pub const HARD_MAX_AI_ACTIONS_PER_STEP: usize = 12;\s*pub const DEFAULT_MAX_AI_ACTIONS_PER_RUN: usize = 20;\s*pub const HARD_MAX_AI_ACTIONS_PER_RUN: usize = 30;/, P11B_AUTONOMOUS],
  [BROWSER_ACTIONS, 'reserve_turn', /\*count >= self\.max_per_step \|\| self\.total >= self\.max_per_run[\s\S]{0,80}return Err\(LOOP_GUARD_EXCEEDED\);/, P11B_AUTONOMOUS],
  [BROWSER_ACTIONS, 'record_action', /if \*seen >= 2 \{\s*return Err\(LOOP_GUARD_EXCEEDED\);/, P11B_AUTONOMOUS],
  [BROWSER_ACTIONS, 'record_action', /self\.history\[len - 4\] == self\.history\[len - 2\] && self\.history\[len - 3\] == self\.history\[len - 1\][\s\S]{0,80}return Err\(LOOP_GUARD_EXCEEDED\);/, P11B_AUTONOMOUS],
  [BROWSER_REPLAY, 'build_autonomous_prompt', /<untrusted_web_content>\\n\{\}\\n<\/untrusted_web_content>/, P11B_AUTONOMOUS],
  [BROWSER_REPLAY, 'parse_observation', /st\.remove\("value"\);[\s\S]*?redact_value\(&mut raw\);\s*let wrapped = untrusted_web_content\(&info\.url, &info\.title, raw, truncated\);/, P11B_AUTONOMOUS],
  [BROWSER_REPLAY, 'execute_engine', /while next_step_after_ai\.is_none\(\) && !ai_completed_whole_run \{[\s\S]{0,480}verify_origin\(&state\.action\.allowed_origins, &live\)[\s\S]{0,900}ctx\.driver\.challenge\(\)/, P11B_AUTONOMOUS],
  [BROWSER_REPLAY, 'execute_engine', /AutonomousAction::DismissPopup \{[\s\S]{0,1600}is_sensitive_action_text\(&sens_text\)[\s\S]{0,4200}ctx\.driver\.dismiss_popup[\s\S]{0,2000}verify_origin\(&state\.action\.allowed_origins, &after\)/, P11B_AUTONOMOUS],
  [BROWSER_REPLAY, 'execute_engine', /state\.autonomous_guard\.reserve_turn\(i\)/, P11B_AUTONOMOUS],
  [BROWSER_REPLAY, 'execute_engine', /if !obs\.has_password_field \{[\s\S]{0,120}capture_temp_screenshot/, P11B_AUTONOMOUS],
  [BROWSER_REPLAY, 'execute_engine', /ParsedAiReply::Legacy\(proposal\) => \{[\s\S]{0,2000}Proposal::Selector\(selector\) => \{[\s\S]{0,1200}is_sensitive_action_text\(&sens_text\)[\s\S]{0,400}"sensitive_action_confirmation"/, P11B_AUTONOMOUS],
  [BROWSER_REPLAY, 'execute_engine', /AutonomousAction::Click \{[\s\S]{0,2000}is_sensitive_action_text\(&sens_text\)[\s\S]{0,400}"sensitive_action_confirmation"/, P11B_AUTONOMOUS],
  [BROWSER_REPLAY, 'execute_engine', /state\.autonomous_guard\.record_action\(/, P11B_AUTONOMOUS],
  [BROWSER_DOM, null, /const rankInteractive = \(maxElements\) => \{[\s\S]{0,360}if \(!strictVisible\(el\)\) continue/, P11B_OBSERVE_ROLLBACK],
  [BROWSER_DOM, null, /const tier = inModal && inViewport \? 0 : inViewport \? 1 : nearViewport \? 2 : 3/, P11B_OBSERVE_ROLLBACK],
  [BROWSER_DOM, null, /if \(sensitive\) \{\s*st\.sensitive = true\s*\} else/, P11B_OBSERVE_ROLLBACK],
  [BROWSER_DOM, null, /const hasPasswordField = Array\.from\(document\.querySelectorAll\('input,textarea,\[contenteditable\],\[data-sensitive\]'\)\)\.some\(\(el\) => strictVisible\(el\) && isSensitiveField\(el\)\)/, P11B_OBSERVE_ROLLBACK],
  [BROWSER_ACTIONS, 'save_backup_snapshot', /no_secret\(&json!\(&backup\)\)\?;/, P11B_OBSERVE_ROLLBACK],
  [BROWSER_ACTIONS, 'save_backup_snapshot', /per_action\.len\(\) > MAX_BACKUPS_PER_ACTION/, P11B_OBSERVE_ROLLBACK],
  [BROWSER_ACTIONS, 'rollback', /action\.allowed_origins = backup\.allowed_origins;\s*action\.steps = backup\.steps;\s*action\.troubleshooting_guide = backup\.troubleshooting_guide;\s*action\.recorded_viewport = backup\.recorded_viewport;\s*action\.version = backup\.version;\s*action\.pending_recovery_patch = None;[\s\S]{0,120}action\.check\(\)\?;/, P11B_OBSERVE_ROLLBACK],
  ['scripts/qa-launch.py', null, /if size > 30 \* MB:/, P11B_LIGHTWEIGHT],
  ['scripts/qa-launch.py', null, /if middle\["memory"\]\["footprintMb"\] > 130:/, P11B_LIGHTWEIGHT],
  ['scripts/qa-sidecar.py', null, /LIMIT_MB = 135/, P11B_LIGHTWEIGHT],
  [APP_STORE, null, /browserPageContext: true,/, PAGE_GOES_ALONG],
  [PAGE_CHAT, null, /^(?![\s\S]*browserPageContext: false)[\s\S]*const includeContext = useApp\(s => s\.browserPageContext\)[\s\S]*browser\.pageContextSummary\(\)/, PAGE_GOES_ALONG],
  [BROWSER_VIEW, null, /untrusted_web_content: \{\s*untrusted: true[\s\S]*if \(await askBot\(target \|\| null, prompt\)\) await browser.markSent\(id\)/, 'Phase 9 only mark a successful handoff'],
  [`${CORE}autostart.rs`, 'configure', /action != "status" \{\s*crate::require_user\(\)\?/, 'Phase 7 only the user changes login registration'],
  [`${CORE}automation.rs`, 'approve_automation', /crate::require_user\(\)\?;[\s\S]*?sha256\.as_deref\(\) != Some\(hash\)/, 'Phase 7 approval must bind the current command to the user'],
  ['crates/orca-lite-daemon/src/scheduler.rs', 'execute', /if !automation\.approved \|\| cancelled\(\)/, 'check trust and cancellation before launch'],
  ['native/orca-terminal-host/src/server.rs', null, /let event = OwnedEvent::new\(\)\?;\s*let handle = \{[\s\S]*?\.pending_first/, 'acquire the event before taking the pipe'],
  ['native/orca-terminal-host/src/windows_conpty.rs', null, /if job\.is_none\(\) \{[\s\S]*?TerminateProcess[\s\S]*?return Err[\s\S]*?ResumeThread/, 'never resume an uncontained ConPTY child'],
  [`${CORE}storage.rs`, 'forget_bot_rows', /DELETE FROM settings[^"]*'skills:bot:' \|\| \?1/, 'a new bot with the name of a deleted one would get its skill switches'],
  [`${COMPONENTS}skills/SkillsPage.tsx`, null, /\bskillContext\('bot', /, SKILL_ROOT],
  [`${COMPONENTS}chat/ChatPane.tsx`, null, /\buseSkills\(\{ context: skillContext\(kind, scope\),/, SKILL_ROOT],
  ['src/renderer/src/lib/local.ts', null, /\bskillContext = [^\n]*kind === 'bot' \? \{ bot: scope \}/, SKILL_ROOT],
  ['src-tauri/src/commands.rs', 'skill_root', /\bbots::workspace\(/, SKILL_ROOT],
  ['src-tauri/src/commands.rs', 'skill_catalog', /\bskill_root\([^\n]*\bbot\b/, SKILL_ROOT],
  [`${CORE}context.rs`, 'for_workspace', /\bresumed: Resumed \{ prompt: message\.to_owned\(\),/, RESUME],
  [`${CORE}context.rs`, 'for_bot', /\bknown\.get\(name\) != documents\.get\(name\)/, RESUME],
  [`${CORE}agents.rs`, null, /\bself\.resumed\.as_ref\(\)\.filter\(\|_\| session\.is_some\(\)\)/, RESUME],
  [`${CORE}statusline.rs`, 'state', /\bapproved = sha256\.is_some\(\) && db\.setting\(APPROVED\)[^;]* == sha256\.as_deref\(\);/, APPROVAL],
  [`${CORE}statusline.rs`, 'approve', /\bstate\(db\)\?\.sha256\.as_deref\(\) != Some\(sha256\)/, APPROVAL],
  [`${CORE}statusline.rs`, 'run', /\bif !state\.approved \{\s*return\b[\s\S]*\bCommand::new\(/, APPROVAL],
  [`${CORE}statusline.rs`, 'execute', /\bbefore\.kill\(\);[\s\S]*\bProcessTree::spawn\([\s\S]*\bfinish\(&mut child, &tree\)/, KILL],
  [`${CORE}statusline.rs`, 'finish', /\btree\.kill\(\);[\s\S]*\bchild\.wait\(\)/, KILL],
  [`${CORE}statusline.rs`, 'stop', /\btree\.kill\(\);/, KILL],
  [`${CORE}statusline.rs`, 'save', /\bif config\.map\(StatusLine::sha256\) != state\(db\)[^{]*\{\s*db\.set_setting\(APPROVED, &Value::Null\)\?;\s*\}\s*db\.set_setting\(SETTING, /, AGAIN],
  [`${CORE}interrupted.rs`, 'take_origin', /\bstate='resumed'[^"]*WHERE message_id=\?1 AND thread_id=\?2 AND state='interrupted'"[\s\S]*\bif taken == 1 \{ Ok\(\(\)\) \} else \{ Err\(/, ONCE],
  [`${CORE}storage.rs`, 'begin_owned_turn', /TransactionBehavior::Immediate[\s\S]*\btake_origin\(&tx, thread_id, origin\)\?;[\s\S]*INSERT INTO messages[\s\S]*\btx\.commit\(\)/, ONCE],
  [`${CORE}interrupted.rs`, 'resumption', /\bif work\.state != "interrupted" \{\s*return Ok\(None\);/, ONCE],
  [`${CORE}interrupted.rs`, 'dismiss_interruption', /\bstate='dismissed'[^"]* AND state='interrupted'"/, GONE],
  [`${CORE}interrupted.rs`, 'interruptions', /"i\.state='interrupted' /, GONE],
  [`${CORE}interrupted.rs`, 'mark', /\bSET status='interrupted' WHERE id=\?1 AND status='running'"/, LIVE],
  [`${CORE}interrupted.rs`, 'instance_alive', /\btry_lock\(&path\)[\s\S]*\bOk\(free\) => free\.is_none\(\)[\s\S]*\bErr\(e\) => \{[\s\S]*\btrue\b/, LIVE],
  [`${CORE}interrupted.rs`, 'interrupt_stale_messages', /\(Some\(instance\), _\) => self\.instance_alive\(&instance\)[\s\S]*\bif !alive && self\.interrupt_message\([\s\S]*\bif !self\.instance_alive\([^\n]* && self\.interrupt_queued\(/, LIVE],
  [`${CORE}storage.rs`, 'finish_message', / WHERE id = \?1 AND status = 'running'"/, 'a killed agent must not overwrite its interrupted reply'],
  [`${CORE}agents.rs`, 'shutdown', /\bstopping\.store\(true[\s\S]*\.interrupt_message\([\s\S]*\btree\.kill\(\)/, 'a shutdown marks a reply as interrupted before it kills the agent'],
  [`${CORE}opencode.rs`, 'own_address', /url::Url::parse\(url\)[\s\S]*\(parsed\.host_str\(\) == Some\("127\.0\.0\.1"\) && parsed\.port\(\)\.is_some\(\)\)\.then/, OWN_SERVER],
  [`${CORE}opencode.rs`, 'start', /\bown_address\(/, OWN_SERVER],
  [`${CORE}opencode.rs`, 'connect', /^(?!(?:[\s\S]*\bureq::Agent::config_builder\(){2})[\s\S]*\.proxy\(None\)\.max_redirects\(0\)/, OWN_SERVER],
  [`${CORE}config.rs`, null, /\bAGENT_ENV: &str = "ORCA_LITE_AGENT";/, ALONE],
  [`${CORE}agents.rs`, 'attempt', /\.envs\(self\.extra_env\.clone\(\)\)\s*\.env\("ORCA_LITE_ACCESS_MODE", self\.access\.as_str\(\)\)\s*\.env\(AGENT_ENV, "1"\)/, 'Phase 9 ' + ALONE],
  [BROWSER_CHILD, 'build', /^(?![\s\S]*\.add_child\()(?![\s\S]*\.with_download_started_handler\(\|_, _\| true\))[\s\S]*\.with_permission_handler\(\|_\| wry::PermissionResponse::Deny\)[\s\S]*\.with_new_window_req_handler\([\s\S]*wry::NewWindowResponse::Deny[\s\S]*\.with_navigation_handler\(move \|url\| match browser_policy::validate_navigation_url\(&url\)[\s\S]*\.build_as_child\(&parent_window\)[\s\S]*browser_native::install\(&view, callbacks\)/, 'Phase 9 isolated child and navigation policy'],
  [CORE + 'browser_login.js', null, /(?:if \(!submitted\) event\.preventDefault\(\)[\s\S]*window\.addEventListener\('submit', guard\)[\s\S]*){2}/, 'Phase 11A React 17+ bubble submit guard and GET secret leak block'],
  [BROWSER_NATIVE, null, /frame\.isMainFrame\(\)[\s\S]*validate_subframe_navigation_url\(&url\)[\s\S]*add_FrameNavigationStarting\(\s*&NavigationStartingEventHandler::create\([\s\S]*validate_subframe_navigation_url\(&uri\)/, 'Phase 11A main-frame-only blocked_reason and subframe protocol filter'],
  [BROWSER_NATIVE, null, /impl Drop for DialogResponder[\s\S]*complete_default_cancel\(\)[\s\S]*impl Drop for DownloadResponder[\s\S]*reply\.complete\(None\)[\s\S]*impl Drop for NativeHooks[\s\S]*NSEvent::removeMonitor/, 'Phase 11A Drop-safe native completion, deferral, and monitor cleanup guards'],
  [BROWSER_NATIVE, null, /validate_download_url\(&url\)[\s\S]*sanitize_download_filename\(&raw_name\)[\s\S]*add_DownloadStarting\([\s\S]*validate_download_url\(&url\)[\s\S]*sanitize_download_filename\(&raw_name\)/, 'Phase 11A confirmed download URL and filename sanitization on macOS and Windows'],
  [BROWSER_REPLAY, 'verify_page_health', /info\.load_error[\s\S]*info\.loading[\s\S]*info\.http_status\.filter\(\|&s\| s >= 400\)/, 'Phase 11A replay load error and HTTP 4xx/5xx failure detection'],
  [BROWSER_REPLAY, 'apply_resume_choice', /if skip\.unwrap_or\(paused\.stopped_on_vault\)/, 'Phase 11A resume skip defaults cleanly for completed vault takeover'],
  [BROWSER_REPLAY, 'run_state', /impl Drop for RunningGuard[\s\S]*ctl\.running = false;[\s\S]*browser\.session\.publish\(&h\)/, 'Phase 11A replay completion re-publishes browser:state to clear activeReplay'],
  [BROWSER_REPLAY, 'browser_action_cancel', /cancel_playback_internal\(\)[\s\S]*browser\.session\.publish\(&h\)/, 'Phase 11A replay cancel re-publishes browser:state to clear activeReplay'],
  [BROWSER_CHILD, 'wrap', /untrusted_web_content\(&self.url, &self.title, value, truncated\)/, 'Phase 9 untrusted web content'],
  ['src-tauri/src/lib.rs', 'shutdown', /sidecar_browser::shutdown\(\);/, 'Phase 9 drop the child at shutdown'],
  ['src-tauri/src/lib.rs', 'allowed_command', /^(?![\s\S]*"browser_)[\s\S]*label == "main" \|\| label == "sidecar" && \[[\s\S]*\]\.contains\(&name\)\s*\}$/, 'Phase 9 only main can control the browser'],
  [BROWSER_RPC, 'exchange', /!bool::from\(env\.token\.as_bytes\(\)\.ct_eq\(token\.as_bytes\(\)\)\) \|\| !live\.load[\s\S]*env\.request\.validate\(&env\.mode\)/, 'Phase 9 authenticate before dispatch'],
  [BROWSER_RPC, 'drop', /self\.task\.abort\(\);[\s\S]*remove\(&self\.run\.join\("browser.token"\)\);[\s\S]*remove\(&self\.run\.join\("browser.sock"\)\);/, 'Phase 9 remove the endpoint on close'],
  [`${CORE}orca_yaml.rs`, 'run_script', /\.envs\(env\)\s*\.env\(crate::config::AGENT_ENV, "1"\)/, ALONE],
  [`${CORE}statusline.rs`, 'run', /\.envs\(env\.vars\(\)\)\.env\(AGENT_ENV, "1"\)/, ALONE],
  [`${CORE}mcp_http.rs`, 'stdio', /\.envs\(&s\.env\)\s*\.env\(crate::config::AGENT_ENV, "1"\)/, ALONE],
  ['crates/orca-lite-daemon/src/scheduler.rs', 'execute', /\.envs\(daemon\.env\.vars\(\)\)[\s\S]*\.env\(AGENT_ENV, "1"\)/, ALONE],
  ['crates/orca-lite-cli/src/main.rs', 'only_the_user', /\["ORCA_LITE_SENDER", AGENT_ENV\]\.iter\(\)\.any\([^\n]*\bvar_os\(mark\)\.is_some\(\)\)/, USER],
  ['crates/orca-lite-cli/src/main.rs', 'run', /\barea == "statusline" && [^\n]*"approve"\) \{\s*only_the_user\([^\n]*\)\?;[\s\S]*\blocal::run\(/, USER],
  ['crates/orca-lite-cli/src/main.rs', 'interrupted', /\bmatches!\(command, "resume" \| "dismiss"\) \{\s*only_the_user\([^\n]*\)\?;[\s\S]*\bmatch command \{/, USER],
  ['crates/orca-lite-cli/src/sidecar.rs', 'run', /\bchanges = matches!\(command, "install" \| "uninstall" \| "remove" \| "enable" \| "disable" \| "reorder" \| "run-action"\);\s*if changes \|\| \(command == "trust" && args\.params\.contains_key\("approve"\)\) \{\s*only_the_user\([^\n]*\)\?;[\s\S]*\bmatch command \{/, PACKAGE],
  ['crates/orca-lite-cli/src/sidecar.rs', 'run', /\bif sidecar\.needs_trust\(\) \{\s*only_the_user\([^\n]*\)\?;\s*\}\s*sidecars::add\(/, PACKAGE],
  [`${CORE}sidecars.rs`, 'approval', /\bread_tree\([\s\S]*\bsha256 = tree_hash\(&files\);[\s\S]*\bSome\(approved\) if approved == sha256 => Reason::Approved,/, TREE],
  [`${CORE}sidecars.rs`, 'approved', /\bif !state\.sidecar\.enabled \{\s*return Err\([\s\S]*\bReason::Approved => Ok\(state\),\s*Reason::Unapproved => Err\([\s\S]*\bReason::Changed => Err\(/, TREE],
  [`${CORE}sidecars.rs`, 'refresh_within', /\bstate = approved\(config, db, id\)[^;]*\?;[\s\S]*\brun\(/, TREE],
  [`${CORE}sidecars.rs`, 'run_action_for', /\bstate = approved\(config, db, id\)[^;]*\?;\s*let action = state\.sidecar\.allowed_action\(action\)\?;[\s\S]*\brun\(/, TREE],
  [`${CORE}sidecars.rs`, 'panel', /\bstate = approved\(config, db, id\)\?;[\s\S]*\bsidecar_panel::build\(&state\.sidecar, &state\.files\)/, TREE],
  [`${CORE}sidecars.rs`, 'install', /\bpackage::open\(source\)\?;[\s\S]*\bforget\(config, db, id\)\?;\s*package::unpack\(/, TREE],
  [`${CORE}sidecars.rs`, 'run', /\.envs\(child_vars\(env, sidecar\)\)[\s\S]*\.env\(AGENT_ENV, "1"\);/, ALONE],
  [`${CORE}sidecars.rs`, 'child_vars', /\bvars\.retain\(\|\(key, _\)\| BASE\.iter\(\)\.any\([^\n]*\) \|\| allowed\.iter\(\)\.any\(/, FEW],
  [`${CORE}sidecar_package.rs`, 'read_zip', /\bsafe_name\(folder\.unwrap_or\(name\)\)\?;[\s\S]*\b0o120_000 => return Err\([\s\S]*\bbudget\.next_file\(\)\?;[\s\S]*\bbudget\.read\(name, DeflateDecoder::new\(data\), room\)\?/, CONFINED],
  [`${CORE}sidecar_package.rs`, 'read_tree', /\bif is_link\(&path\) \{\s*return Err\([\s\S]*\bbudget\.next_file\(\)\?;/, CONFINED],
  [`${CORE}sidecar_package.rs`, 'write_files', /\bsafe_name\(name\)\?;[\s\S]*\bcreate_new\(true\)/, CONFINED],
  [`${CORE}sidecar_panel.rs`, null, /\bPANEL_POLICY: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";/, SEALED],
  [`${CORE}sidecar_panel.rs`, 'build', /\bformat!\("<!doctype html><meta http-equiv=[^\n]*\{PANEL_POLICY\}/, SEALED],
  ['src-tauri/src/sidecar_watch.rs', 'wanted', /\bsidecars::enabled\(config\)/, 'a sidecar that is off is neither refreshed nor followed'],
  ['src-tauri/src/sidecar_watch.rs', 'follow_folders', /\bsidecars::watched\(config\)[\s\S]*\.unwatch\(/, 'a sidecar that is off is neither refreshed nor followed'],
  [`${CORE}interrupted.rs`, 'mark', /\bSET wake_pending=0 WHERE wake_pending=1 AND wake_body=\?2\s+AND \(chat [^\n]*\s+AND COALESCE\([^\n]*recipient\) IN\b/, 'an interruption settles only the mail of its own chat'],
  [`${CORE}agents.rs`, 'run', /\bif self\.session\.is_some\(\) \|\| attempt\.session\.is_some\(\) \{[^}]*\bset_session_ref\(self\.thread_id, None\)/, 'the session of a failed attempt outlives no fallback'],
  ['src/renderer/src/test-fixture.tsx', null, /\bafterEach\(\(\) => \{[^}]*\btoast\.dismiss\(\)/, 'a toast of one test shows up in the next'],
  ['crates/orca-lite-daemon/src/lib.rs', 'run', /\bclaim\(&config\)[\s\S]*\bclaim_instance\("daemon"\)\?;[\s\S]*\binterrupt_stale_messages\(\)\?;/, LIVE],
  ['src-tauri/src/lib.rs', 'open_core', /\bclaim_instance\("app"\)\?;[\s\S]*\binterrupt_stale_messages\(\)\?;/, LIVE],
  [`${CORE}child_env.rs`, 'is_stale_dir', STALE_NAMES, STALE],
  [`${CORE}child_env.rs`, 'clean_vars', /\bvars\.retain\(\|k, _\| \{\s*!\([^;]*\|\| is_stale_dir\(k\)/, STALE],
  [`${CORE}child_env.rs`, 'drop_stale_dirs', /\bis_some_and\(is_stale_dir\) \{\s*command\.env_remove\(/, STALE],
  [`${CORE}computer_use_windows.rs`, 'start', /\bdrop_stale_dirs\(command\);[\s\S]*\bProcessTree::spawn\(command\)/, STALE],
  ['native/orca-terminal-host/src/lib.rs', 'is_stale_dir', STALE_NAMES, STALE],
  ['native/orca-terminal-host/src/unix_pty.rs', 'build_unix_env_pairs', /\bpairs\.retain\(\|\(k, _\)\| !crate::is_stale_dir\(k\)\);/, STALE],
  ['native/orca-terminal-host/src/windows_conpty.rs', 'build_windows_env_pairs', /\bpairs\.retain\(\|\(k, _\)\| !crate::is_stale_dir\(k\) &&/, STALE],
  [`${CORE}access.rs`, 'approved', /\bif approved && self == Self::Ask \{ Self::Edit \} else \{ self \}/, FULL],
  [`${CORE}bots.rs`, 'read_mode', /"read"\.into\(\)/, FULL],
  [`${CORE}operations.rs`, null, /\bmode: p\["mode"\]\.as_str\(\)\.unwrap_or\("read"\)/, FULL],
  [`${CORE}orchestration.rs`, 'start', /\bAccessMode::parse\(p\["mode"\]\.as_str\(\)\.unwrap_or\("edit"\)\)\?/, FULL],
  ['crates/orca-lite-daemon/src/agent_jobs.rs', null, /\bp\["mode"\]\.as_str\(\)\.unwrap_or\("edit"\)/, FULL],
  ['crates/orca-lite-cli/src/main.rs', 'run', /"bot" \| "orchestration" \| "orchestrate"\) && [^\n]*\["--mode", "full"\]\) \{\s*only_the_user\([^\n]*\)\?;[\s\S]*\blocal::run\(/, FULL],
  ['src/renderer/src/store/app-store.ts', null, /\bmode: pick\(raw\.mode, \['read', 'ask', 'edit'\] as const, d\.mode\)/, FULL],
  ['src/renderer/src/store/app-store.ts', null, /\bDEFAULT_SETTINGS\b[^}]*\bmode: 'read'/, FULL],
  [`${COMPONENTS}settings/SettingsPage.tsx`, null, /<ModePicker offerFull=\{false\}/, FULL],
  [`${COMPONENTS}chat/ChatPane.tsx`, null, /\bupdateSettings\(next\.mode === 'full' \? \{ agentId: next\.agentId \} : next\)/, FULL],
  [`${COMPONENTS}chat/AgentPicker.tsx`, null, /\bchoose: \(mode\) => \(mode === 'full' \? setAsking\(true\) : onChange\(mode\)\)/, FULL],
  [`${CORE}agents.rs`, 'full_access', /\bKind::Codex => &\["--dangerously-bypass-approvals-and-sandbox"\],/, 'Codex refuses this flag together with --sandbox or -a, so it stands alone'],
  [`${CORE}agents.rs`, 'opencode_rules', /\blocked = skills\.locked\(\)\.into_iter\(\)\.map\(\|path\| \(path, deny\(\)\)\);\s*rule\("edit", if edit \{ object\(writes\.into_iter\(\)\.chain\(locked\)\.collect\(\)\)/, LOCKED],
  [`${CORE}agents.rs`, 'opencode_rules', /\brule\("external_directory", but_for\(&skills\.readable\(\)\)\)/, LOCKED],
  [`${CORE}agents.rs`, 'locked', /\bself\.dirs\.iter\(\)\.flat_map\(\|dir\| \[Some\(dir\.clone\(\)\), inside\(dir\)\]\)[^\n]*\[format!\("\{dir\}\/\*"\), dir\]/, LOCKED],
  [`${CORE}agents.rs`, 'find', /\bonce\(config\.skills_dir\(\)\)\.chain\(own\)\.chain\(shared\)/, LOCKED],
  [`${CORE}agents.rs`, 'attempt', /^(?=[\s\S]*\bopencode_rules\()(?![\s\S]*\bopencode_rules\((?![^\n]*&self\.skill_folders\(\)\)))/, LOCKED],
  ['src-tauri/src/commands.rs', null, /\bskills = agents::SkillFolders::find\([^\n]*\n[^\n]*\bagents::resume_env\([^\n]*, &skills\)/, LOCKED],
  [`${CORE}skills.rs`, 'shared_dir', /\bif db\.setting\("sharedSkills"\)\? == Some\(json!\(false\)\) \{\s*return Ok\(None\);/, 'shared skills that are switched off are neither listed nor readable'],
  [`${CORE}bots.rs`, 'import_with_slug', /\bfor name in \[SOUL, MEMORY, "memory", "skills"\] \{/, 'an import ignores the bot.json of its source, or a shared folder could bring full access along'],
  [`${COMPONENTS}bots/Orchestration.tsx`, null, /<Field label="Access" action=\{mode === 'full' \? <FullAccessBadge \/> : null\}/, 'the import says when the copy gets full access'],
  [`${CORE}agents.rs`, 'start_chain', /\brecord_access\(message_id, access\)[\s\S]*\bspawn\(/, RECORD],
  [`${CORE}agents.rs`, 'run', /\bcooling = if targets\.len\(\) > 1 \{\s*match crate::cooldown::active\([\s\S]*\bif let Some\(\(why, ms\)\) = cooling \{[\s\S]*?\} else \{\s*let attempt = self\.attempt\(/, WAITS],
  [`${CORE}agents.rs`, 'attempt', /\blet envelope = match [\s\S]*?\(Kind::Claude, Some\("result"\)\) if value\["is_error"\] == true && value\["parent_tool_use_id"\]\.is_null\(\) =>[\s\S]*?_ => None,\s*\};\s*if let Some\(error\) = envelope \{\s*signals\.error\(error, /, CHANNEL],
  [`${CORE}fallback/signals.rs`, 'classify', /\{\s*if self\.blocked \|\| matches!\(exit, None \| Some\([^)]*\)\) \{\s*return None;/, VETO],
  [`${CORE}fallback/signals.rs`, 'note', /\bREFUSED\s*\.iter\(\)\s*\.chain\(&AUTH\)[\s\S]*\bself\.blocked = true;/, VETO],
  [`${CORE}agents.rs`, 'reason', /\bif self\.ran && \(\(edit && \(blind \|\| self\.midway\)\) \|\| changed \|\| denied\) \{\s*return None;[\s\S]*\bself\.signals\.classify\(/, VETO],
  [`${CORE}accounts.rs`, 'home', /\bcanonical = validate\(agent, path\)\?;\s*if &canonical != path \{\s*return Err\(/, HOME],
  [`${CORE}accounts.rs`, 'validate', /for part in home\.ancestors\(\) \{[\s\S]*\bm\.is_symlink\(\) \{\s*return Err\([\s\S]*\bif platform::is_reparse\(m\.file_attributes\(\)\) \{\s*return Err\([\s\S]*#\[cfg\(windows\)\]\s*platform::check_account_owner\(home\)\.map_err\([^;]*\)\?;/, PRIVATE],
  [`${CORE}platform.rs`, 'is_reparse', /\{\s*attributes & 0x400 != 0\s*\}$/, PRIVATE],
  [`${CORE}platform.rs`, 'check_private', /const SYSTEM: &str = "S-1-5-18";\s*const ADMINISTRATORS: &str = "S-1-5-32-544";[\s\S]*\bif owner != user && !\(owner == ADMINISTRATORS && default_owner == ADMINISTRATORS\) \{\s*return Err\([\s\S]*\bin aces\.ok_or\([^\n]*\)\? \{\s*match ace \{\s*Ace::Deny => \{\}\s*Ace::Allow \{ sid, \.\. \} if \[user, SYSTEM, ADMINISTRATORS\]\.contains\(&sid\.as_str\(\)\) => \{\}\s*Ace::Allow \{ sid, mask \} => return Err\([^\n]*\s*Ace::Other\(kind\) => return Err\(/, PRIVATE],
  [`${CORE}platform_windows.rs`, 'check_account_owner', /\bif code != 0 \{\s*return Err\([\s\S]*\bif owner\.is_null\(\) \{\s*return Err\([\s\S]*\bcheck\(GetAce\([^\n]*\)\)\?;[\s\S]*\b0 => \{[\s\S]*\bAce::Allow \{[^\n]*\s*\}\s*1 => Ace::Deny,\s*kind => Ace::Other\(kind\),[\s\S]*\(!acl\.is_null\(\)\)\.then_some\([\s\S]*\bcheck_private\(&user_sid\(me\)\?, &token_sid\(me, TokenOwner\)\?, &sid_string\(owner\)\?, aces\)/, PRIVATE],
  [`${CORE}child_env.rs`, 'is_stale_dir', /\|\| cfg!\(windows\) && key\.eq_ignore_ascii_case\("PSModulePath"\)/, MODULES],
  [`${CORE}child_env.rs`, 'apply_profile', /\bvars\.retain\(\|\(k, _\)\| !k\.eq_ignore_ascii_case\("CODEX_HOME"\) && !k\.eq_ignore_ascii_case\("CLAUDE_CONFIG_DIR"\)\);\s*if let Some\(home\) = profile\.home\(agent\)\? \{\s*let key = crate::accounts::variable\(agent\)/, HOME],
  [`${CORE}agents.rs`, 'attempt', /\bvars\.extend\(call\.env\);\s*if let Err\(error\) = crate::child_env::apply_profile\(&mut vars, &target\.agent_id, profile\) \{[\s\S]*?\breturn\b[\s\S]*\bCommand::new\(&program\)/, HOME],
  ['crates/orca-lite-daemon/src/terminals.rs', null, /\bif supplied != profile\.home\(agent\)\? \{\s*return Err\([\s\S]*?\bchild_env::apply_profile\(&mut launch\.env, agent, &profile\)\?;/, HOME],
  ['src-tauri/src/commands.rs', null, /\bprofile = orca_lite_core::accounts::selected\(&app\.db, &id, None\)\?;\s*child_env::apply_profile\(&mut env, &id, &profile\)\?;/, HOME],
  ['crates/orca-lite-cli/src/main.rs', null, /\bif area == "account" && action != "list" \{\s*only_the_user\([^\n]*\)\?;\s*\}\s*if area == "cooldown" && action == "reset" \{\s*only_the_user\(/, OWNER],
  ['crates/orca-lite-cli/src/workspace.rs', null, /\("hook", "add" \| "remove" \| "trust"\) => only_the_user\([^\n]*\)\?,\s*\("notifications", "on" \| "off"\) => only_the_user\([\s\S]*\bConfig::from_env\(\)/, OWNER],
  [`${CORE}hooks.rs`, 'command', /^[^\n]*\{\s*if matches!\(name, "add" \| "remove" \| "trust"\) \{\s*crate::require_user\(\)\?;/, OWNER],
  [`${CORE}events.rs`, 'set_enabled', /\{\s*crate::require_user\(\)\?;/, OWNER],
  ['src-tauri/src/commands.rs', 'account_change', /\{\s*orca_lite_core::require_user\(\)\?;/, OWNER],
  ['src-tauri/src/commands.rs', 'cooldown_reset', /\{\s*orca_lite_core::require_user\(\)\?;/, OWNER],
  ['src-tauri/src/lib.rs', 'allowed_command', /^(?=[\s\S]*\blabel == "main" \|\| label == "sidecar" && \[)(?![\s\S]*"(?:account|cooldown|event_hook|notifications|reference|ports|models|fs|pty|mcp|statusline|settings|daemon|automation)_)/, 'Phase 8 the sidecar window gets only the commands of its own page'],
  [`${CORE}mcp_http.rs`, 'stdio', /\.stderr\(Stdio::null\(\)\);/, QUIET],
  [`${CORE}agents.rs`, 'configure_mcp', /\.env_vars=\{\}", json!\(names\)\)[\s\S]*\benv\.extend\(server\.env\.iter\(\)/, QUIET],
  [`${CORE}references.rs`, 'plain', /"ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"[\s\S]*\bif secret\(&word\) \{ "\[hidden\]" \}/, QUIET],
  [`${CORE}references.rs`, 'ask_gh', /\.env_remove\("GH_DEBUG"\)[\s\S]*\breturn Err\(failed\(plain\(&run\.stderr\)\)\);/, QUIET],
  [`${CORE}file_request.rs`, 'check', /\bplatform::canonicalize\(&path\)[\s\S]*\.containing\(db, &real\)\.await\?\s*\.ok_or_else\([\s\S]*\breal\.strip_prefix\(&workspace\)/, INSIDE],
  [`${CORE}file_request.rs`, 'answer', /\bcheck\(db, target\.kind, [\s\S]*\bif checked != target \{\s*return Err\([\s\S]*\bshow\(&checked\)/, INSIDE],
  [`${CORE}ports.rs`, 'list', /\bSome\(path\) => Some\(workspaces\.authorize\(db, path\)\.await\?\),[\s\S]*\broots: workspaces\.roots\(db\)\.await\?/, INSIDE],
  [`${CORE}ports.rs`, 'report', /\bmatch self\.place\(process, &parents\)[\s\S]*\bsockets\(&inside\.iter\(\)/, INSIDE],
  [`${CORE}hooks.rs`, 'check', /\blocal_unlinked\(path\)[\s\S]*\bINTERPRETERS\.contains\([\s\S]*\bopen_no_follow\(path\)[\s\S]*\bdigest\(json!\(\[event, command, path, digest\(&bytes\)\]\)/, HOOK],
  [`${CORE}hooks.rs`, 'trust', /\bif check\(&hook\.event, &hook\.command\)\?\.sha256 != sha256 \{\s*return Err\(/, HOOK],
  [`${CORE}hooks.rs`, 'run', /\bnow = check\(&hook\.event, &hook\.command\)[\s\S]*\bSome\(hash\) if \*hash == now\.sha256 => \{\}\s*Some\(_\) => return Err\([\s\S]*\bNone => return Err\([\s\S]*\bcopy = self\.copy\(&now\)[\s\S]*\bCommand::new\(&copy\)/, HOOK],
  [`${CORE}hooks.rs`, 'copy', /\bopen_private\([^\n]*create_new\(true\), &copy\)\?;\s*file\.write_all\(&program\.bytes\)\?;/, HOOK],
  [`${CORE}hooks.rs`, 'run', /\.env\(AGENT_ENV, "1"\)\.env\(HOOK_ENV, "1"\)[\s\S]*\brunner\.execute\(command, payload\.to_string\(\), timeout\)/, BOUNDED],
  [`${CORE}hooks.rs`, null, /\bconst TIMEOUT: Duration = Duration::from_secs\(30\);/, BOUNDED],
  [`${CORE}statusline.rs`, 'execute', /\bOutput::read\(child\.stdout\.take\(\), MAX_STDOUT_BYTES\);\s*let stderr = Output::read\(child\.stderr\.take\(\), MAX_STDERR_BYTES\);[\s\S]*\bstarted\.elapsed\(\) >= timeout;[\s\S]*\bfinish\(&mut child, &tree\)\?;[\s\S]*\bInstant::now\(\) < deadline/, BOUNDED],
  [`${CORE}hooks.rs`, 'run_due_within', /\bUPDATE events SET hooked_at=\?1[\s\S]*\bif from_hook \|\| created < now_ms\(\) - EXPIRY_MS \{[\s\S]*?\bcontinue;[\s\S]*\bINSERT OR IGNORE INTO hook_runs/, LOOP],
  [`${CORE}hooks.rs`, 'mark_connection', /\bUPDATE events SET from_hook=1[\s\S]*\bUPDATE orch_messages SET wake_pending=0/, LOOP],
  [`${CORE}hooks.rs`, 'test', /\{\s*if in_hook\(\) \{\s*return Err\(/, LOOP],
  [`${CORE}storage.rs`, null, /\bif crate::hooks::in_hook\(\) \{\s*crate::hooks::mark_connection\(&conn\)/, LOOP],
  [`${CORE}daemon_proto.rs`, 'connect', /\{\s*if crate::hooks::in_hook\(\) \{\s*return Err\([\s\S]*\bPlatformClient::connect\(/, LOOP],
  [`${CORE}events.rs`, null, /\bcommand\.args\(\["-e", "on run argv", (?:"(?:[^"\\]|\\.)*",? ?)+\]\);\s*command\.args\(\["--", head, body\]\);/, NOTICE],
  [`${CORE}events.rs`, null, /\bconst SCRIPT: &str = "[^"]*";[\s\S]*"-Command", SCRIPT\]\);\s*command\.env\("ORCA_LITE_NOTICE_HEAD", [^\n]*\.env\("ORCA_LITE_NOTICE_BODY", body\);/, NOTICE],
  [`${CORE}git.rs`, 'git_dir', /"rev-parse", "--absolute-git-dir"/, LINKED],
  ['src-tauri/src/fs_watch.rs', 'start', /\bgit_dir\.as_deref\(\)\.filter\(\|d\| !d\.starts_with\(root\)\) \{\s*watcher\.watch\(dir, /, LINKED],
  ['src-tauri/src/fs_watch.rs', 'classify', /\bgit_dirs = \[Some\(root\.join\("\.git"\)\), git_dir\.map\(/, LINKED],
  [`${CORE}automation.rs`, 'git_dirs', /\bstrip_prefix\("gitdir:"\)[\s\S]*\bown\.join\("commondir"\)/, LINKED],
  [`${CORE}automation.rs`, 'head', /\(own, dir\) = git_dirs\(root\)\?;[\s\S]*\bown\.join\("HEAD"\)[\s\S]*\bdir\.join\(name\)[\s\S]*\bdir\.join\("packed-refs"\)/, LINKED],
  [`${CORE}autostart.rs`, 'registered', /\bbefore == "@echo off[^\n]*" && after == " --resident\\r\\n";[\s\S]*\bif string_after\("Label"\)\? != LABEL \{\s*return None;[\s\S]*\brsplit\(\['\/', '\\\\'\]\)\.next\(\) == Some\(name\)/, LOGIN],
  [`${CORE}autostart.rs`, 'register', /\bregistered\(&s, windows\)\.map\(Some\)\.ok_or\([\s\S]*\bfound = inspect\(\)\?;\s*match action \{/, LOGIN],
  [`${CORE}autostart.rs`, 'login_dir', /\bvar_os\("ORCA_LITE_AUTOSTART_DIR"\)/, LOGIN],
  ['crates/orca-lite-cli/src/main.rs', null, /\bor_else\(orca_lite_core::autostart::login_dir\)/, LOGIN],
  ['src-tauri/src/commands.rs', 'daemon_autostart_set', /\blogin_dir\(\)\.as_deref\(\)/, LOGIN],
  [`${CORE}worktrees.rs`, 'busy', /\bqueued_turns\b[\s\S]*\bif busy \{[\s\S]*\breturn Err\(/, BUSY],
  [`${CORE}worktrees.rs`, 'remove', /\bbusy\(db, &cwd\)\?;[\s\S]*\barchive[\s\S]*\bbusy\(db, &cwd\)\?;/, BUSY]
]
/** The tests of bugs that were fixed once. Taking one away would let its bug back in unseen. */
const REGRESSIONS = {
  rust: [
    'browser_navigation_checks_the_parsed_host_even_for_full_access',
    'browser_mutation_requires_an_explicit_grant',
    'browser_external_data_has_a_bounded_untrusted_envelope',
    'browser_authenticated_roundtrip_and_teardown',
    'browser_same_document_routes_keep_only_engine_verified_pins',
    'browser_stale_token_reports_closed_only_for_status',
    'every_entry_we_ever_wrote_still_counts_as_our_own',
    'browser_wire_authenticates_and_authorizes_before_dispatch',
    'browser_captures_are_private_and_unsent_files_are_temporary',
    'browser_bridge_rejects_unknown_nested_fields_and_extra_commands',
    'browser_snapshot_cannot_smuggle_fields_or_install_invalid_refs',
    'browser_replies_are_consumed_only_once',
    'browser_action_files_hold_references_and_no_secret',
    'browser_action_steps_never_type_or_read_a_password',
    'browser_action_loop_guard_ends_every_circle',
    'browser_action_outputs_always_say_they_are_untrusted',
    'browser_replay_deterministic_extracts_wrapped_outputs_and_regex',
    'browser_replay_blocks_cross_origin_redirect_and_pauses_on_2fa_and_captcha',
    'browser_recorder_masks_passwords_and_never_stores_secrets',
    'browser_action_outputs_reach_the_turn_wrapped_as_untrusted',
    'browser_url_normalization_completes_domains_and_blocks_dangerous_schemes',
    'browser_subframe_policy_allows_benign_embedded_frames_and_blocks_dangerous_protocols',
    'browser_download_filename_sanitizes_and_blocks_executables_and_traversal',
    'browser_last_url_persists_only_safe_urls_and_survives_pref_updates',
    'browser_replay_adaptive_polling_waits_for_delayed_dom_and_spa_login_modal',
    'browser_replay_detects_load_error_and_http_500_failures',
    'browser_replay_resume_skip_defaults_to_skipping_completed_vault_takeover',
    'browser_action_autonomous_loop_guard_enforces_caps_and_cycle_detection',
    'browser_action_korean_slug_generation_is_safe_and_collision_free',
    'browser_action_recovery_patch_validator_blocks_all_unsafe_mutations',
    'browser_action_recovery_auto_apply_backup_and_lossless_rollback',
    'browser_replay_autonomous_multistep_recovers_hardens_replays_at_zero_cost_and_rolls_back',
    'browser_replay_blocks_sensitive_autonomous_action_with_forced_takeover_and_never_patches_failed_run',
    'browser_replay_cancelled_and_failed_autonomous_runs_never_mutate_saved_action',
    'browser_replay_failed_run_is_resumable_and_supports_expectation_verification',
    'browser_ai_claude_headless_flags_apply_only_to_browser_ai_claude_calls',
    'browser_replay_autonomous_prompt_includes_readiness_selector_trace_and_excludes_password_probes',
    'browser_store_lock_retries_brief_contention_and_times_out_when_busy',
    'browser_cli_rejects_agent_mutations_unknown_flags_and_wraps_versions',
    'browser_action_file_input_hardening_blocks_sensitive_paths_symlinks_app_dirs_and_import',
    'browser_action_recovery_patch_blocks_url_pattern_origin_and_hygiene_regressions',
    'browser_replay_parse_observation_scrubs_revealed_password_value_and_sets_flag',
    'browser_replay_autonomous_sensitive_and_origin_guards_cover_dismiss_legacy_key_wait_and_resume',
    'browser_replay_wait_cancellation_after_autonomous_recovery_never_mutates_action',
    'browser_replay_p1_hardening_escapes_tags_isolates_shots_sanitizes_vault_guide_and_checks_redirect_login_outcome',
    'every_agent_is_told_that_it_is_one_whatever_its_chat',
    'scenes_require_a_hidden_throwaway_profile',
    'phase8_a_broken_project_file_is_a_limit_and_still_stops_a_launch',
    'phase8_a_choice_can_be_taken_back',
    'phase8_a_damaged_list_switches_nothing_back_on',
    'phase8_a_descendant_that_left_the_group_does_not_hold_up_the_run',
    'phase8_a_file_that_vanishes_during_a_scan_is_no_failure',
    'phase8_a_hook_runs_once_across_restarts_and_beside_the_app',
    'phase8_a_page_never_saves_over_what_the_bot_wrote',
    'phase8_a_lost_account_home_is_a_problem_of_that_agent_only',
    'phase8_a_lost_account_home_keeps_the_models_of_the_others',
    'phase8_a_running_daemon_never_asks_gh',
    'phase8_a_turn_that_begins_during_the_archive_script_keeps_its_worktree',
    'phase8_a_waiting_turn_keeps_its_worktree',
    'phase8_accounts_are_owner_only_and_models_are_local',
    'phase8_an_entry_of_a_moved_app_is_recognized_replaced_and_removed',
    'phase8_an_item_changed_in_the_app_is_told_at_once',
    'phase8_autostart_uses_the_same_folder_as_the_app',
    'phase8_breaker_survives_restart_and_isolates_accounts',
    'phase8_changed_home_without_new_session_forgets_the_old_one',
    'phase8_codex_gives_its_servers_the_meaning_they_have_for_claude',
    'phase8_codex_mcp_restricts_tools_and_transports',
    'phase8_codex_says_how_to_get_a_server_back',
    'phase8_comments_are_found_with_their_item_and_follow_every_change',
    'phase8_completed_changes_and_tool_denials_veto_plain_limits',
    'phase8_concurrent_expirations_keep_the_later_reset',
    'phase8_cooling_skips_spawn_and_preserves_messages',
    'phase8_empty_sse_block_does_not_authorize_next_endpoint',
    'phase8_error_type_veto_beats_status_or_text',
    'phase8_limits_reach_read_even_without_a_fallback',
    'phase8_linked_worktrees_follow_head_branches_and_packed_refs',
    'phase8_only_consecutive_outages_count',
    'phase8_orphan_stdout_cannot_hold_a_finished_turn',
    'phase8_profile_switch_restarts_with_history_and_rechecks_home',
    'phase8_provider_wordings_give_the_right_wait',
    'phase8_rate_limit_event_uses_the_provider_reset',
    'phase8_retry_after_and_reset_are_bounded',
    'phase8_statusline_stderr_stays_out_of_logs',
    'phase8_stdio_secrets_are_private_and_cannot_override_profiles',
    'phase8_structured_failures_respect_safety',
    'phase8_structured_read_only_changes_and_auth_veto',
    'phase8_switching_a_schedule_on_again_never_runs_the_missed_time',
    'phase8_the_sidecar_window_gets_only_what_its_page_calls',
    'phase8_transcript_is_not_an_error_channel',
    'phase8_upgrades_from_v1_v8_and_v10_index_existing_comments',
    'phase8_what_belonged_to_a_deleted_item_or_worktree_goes_with_it',
    'a_file_that_is_swapped_after_the_check_never_runs',
    'a_hook_that_hangs_floods_or_fails_changes_nothing_else',
    'neither_an_agent_nor_a_hook_can_approve_a_hook',
    'one_changed_byte_or_argument_needs_a_new_approval',
    'only_a_refresh_runs_gh_and_a_failure_keeps_the_old_values',
    'only_real_files_and_places_in_a_workspace_pass',
    'only_registered_worktrees_are_answered',
    'the_texts_are_arguments_and_no_script',
    'what_a_hook_does_calls_no_hook_and_wakes_nobody',
    'an_effort_the_cli_does_not_know_never_reaches_it',
    'nothing_that_could_be_an_option_or_a_command_is_a_model_or_an_effort',
    'web_content_in_a_message_picks_no_skill',
    'a_recording_holds_no_secret_and_no_way_out',
    'a_question_never_goes_out_without_the_view_it_promised',
    'web_content_is_always_marked_as_untrusted',
    'matches_shared_cross_language_parity_fixtures',
    'browser_replay_deterministic_extracts_wrapped_outputs_and_regex',
    'browser_replay_blocks_cross_origin_redirect_and_pauses_on_2fa_and_captcha',
    'thread_delete_blocks_running_side_chat_and_cascades_cleanly_when_idle',
    'blocks_shell_injection_schemes_unc_flags_control_chars_and_traversal',
    'blocks_symlink_escaping_workspace_boundary',
    'reveals_macos_bundles_with_finder_r_flag_and_never_launches',
    'perf_metrics_blocks_zero_duration_negative_clock_nan_infinity_and_turn_errors',
    'perf_metrics_respects_provider_cache_accounting_and_never_exceeds_100_percent',
    'perf_metrics_prefers_exact_server_prefill_duration_and_handles_ollama_nanoseconds',
    'windows_shell_prefers_pwsh_then_falls_back_to_powershell_with_utf8',
    'safe_paste_strips_control_chars_newlines_ansi_and_bracketed_paste',
    'danger_classifier_catches_quote_wrapped_and_git_global_flag_bypasses',
    'sentinel_command_handles_semicolon_multiline_bad_cwd_and_single_line_powershell_base64',
    'parses_status_and_run_variants_and_rejects_mode_flag',
    'sidecar_cmd_enforces_read_deny_ask_approval_edit_danger_gate_and_full_audit',
    'sidecar_cmd_blocks_rpc_self_approval_and_recovers_after_command_timeout',
    'sidecar_cmd_safe_paste_never_executes_and_close_leaves_zero_orphans',
    'sidecar_cmd_start_rpc_enters_tauri_runtime_from_sync_setup_thread',
    'sidecar_cmd_edit_workspace_none_fails_closed_and_active_turn_clamps_spoofing',
    'sidecar_cmd_always_syncs_cwd_handles_semicolon_syntax_and_rejects_missing_cwd',
    'browser_closed_layout_visibility_and_annotations_are_idempotent_noops'
  ],
  'src/renderer/src/': {
    'App.test.tsx': [
      'never shows the preview of one view under the name of another',
      'selects the browser dock on CLI wake without reopening the child',
      'takes along what shows in $tab from the question to the chat, unless it is left out',
      'sends nothing when what shows cannot be read, or when a question lost it on the way'
    ],
    'components/chat/Composer.test.tsx': [
      'lets every choice be made in an idle $name and sends it with the next turn',
      'keeps the Skills button and its list outside anything that could clip or cover them in a $name',
      'finds a skill after @ by keyboard in a $name',
      'shows what a chat inherits and refuses a model name that would be a flag'
    ],
    'components/settings/AgentDefaults.test.tsx': [
      'gives every agent its own models and efforts, saves them and shows what the core refuses',
      'offers a bot only the efforts of its provider, also for its fallbacks'
    ],
    'lib/terminal-text.test.ts': [
      'gives a line the screen broke in one piece, so a secret in it is recognized'
    ],
    'components/sidecar/SidecarBrowser.test.tsx': [
      'keeps a matching SPA pin through URL sync and drops it on the next route',
      'redraws saved pins on discard and hides again after reopening',
      'waits for capture before hiding and ignores completion after restore',
      'still hides the native child when preview capture fails',
      'opens, navigates and only hides the child on tab change',
      'resizes and masks native content until every host overlay closes',
      'keeps untrusted pins outside the viewport and marks only successful handoffs'
    ],
    'lib/reasons.test.ts': [
      'shows %i ms as %s'
    ],
    'store/app-store.test.ts': [
      'keeps the agents of the latest look when an older one answers last'
    ],
    'components/chat/ChatPane.test.tsx': [
      'keeps what is typed while a message is being sent',
      'keeps what is typed while a decision is on its way',
      'offers to end the cooldowns of the candidates when all of them are waiting'
    ],
    'components/bots/BotsPage.test.tsx': [
      'shows what the bot has written since the page was opened',
      'refuses to save over what the bot wrote during an edit, and shows it on Revert'
    ],
    'components/files/FilesPane.test.tsx': [
      'keeps unsaved text when the open file is asked for again',
      'shows text whose draft was still being written when the view came back',
      'does not replace text typed while a change on disk was being read',
      'keeps a draft of what was typed while the file was being saved'
    ],
    'components/settings/Phase8Settings.test.tsx': [
      'approves a hook only after showing its event, command, real path and hash',
      'offers to replace or drop a login entry that starts another copy'
    ],
    'components/workspace/WorkspaceLinks.test.tsx': [
      'asks GitHub only after a click, whatever mounts, focuses or lists',
      'looks for ports when opened and on the button, and says what it could not see'
    ],
    'components/sidecar/SidecarBrowserRecorder.test.tsx': [
      'controls recording lifecycle, live step preview with vault:// masking, extract picker dialog, and stop-save',
      'shows explicit takeover controls without auto-bypass on 2FA/CAPTCHA/loop-guard and handles blocked state',
      'resumes after a manual login without asking for the login step again',
      'clears the pending page-chat resize debounce timer on unmount',
      'offers all four ways on from a failed step, and none from a run that cannot go on',
      'shows what the AI does while it goes on, and stops it at any time',
      'shows what a hardened recording learned and takes it back with one click',
      'never applies a patch over a hard boundary and asks before a sensitive one',
      'takes back single recorded steps, shows the viewport and saves a Korean name as it is',
      'runs a saved action from the toolbar, whose menu covers no page and follows the list'
    ],
    'components/chat/ActionResults.test.tsx': [
      'brings the result of a browser action that had stopped back to its chat, once and as plain text',
      'leaves out what the turn has itself, what may still go on and what belongs to no or another chat',
      'shows the result in a chat whose first message never went out'
    ],
    'components/sidecar/SidecarBrowserLifecycle.test.tsx': [
      'hides the page on a tab, dock or page change and shows the same one again, but never closes it',
      'asks before the close button ends what %s says is running',
      'maximizes over the sidebar and the page and restores them without touching the native page',
      'lets the dock of the browser grow past 560px and keeps its width apart from the other tabs',
      'keeps the browser tab over a restart, so its last page comes back',
      'opens the find bar of the page only for keys that belong to the page',
      'runs the shortcuts of the page once and leaves handled ones and zoom alone',
      'clears open state before closing and ignores close-race errors from in-flight viewport and annotation calls'
    ],
    'components/sidecar/SidecarBrowserTools.test.tsx': [
      'keeps the page attached from one question to the next until the user leaves it out',
      'shows what of the page goes along and warns when that is nothing',
      'handles rapid consecutive browser:zoom-key events without dropping steps',
      'shows how a stopped browser action ended in the page chat that started it'
    ],
    'components/settings/BrowserActionSettings.test.tsx': [
      'searches actions, shows agent_defaults inheritance vs override, renames, duplicates, deletes, and syncs on actions-changed',
      'edits mode, Agent/Model/Effort, step details, reordering, Vault dropdown, and Post-Action',
      'runs test preview with outputs JSON, copies CLI command, and handles JSON export/import validation',
      'resumes a stopped test run without forcing the finished login again',
      'goes on from a failed test run in every way and tells what the AI cost',
      'keeps the ways on when a resume fails and stops a run that is still going',
      'keeps the guide of an action by hand, chooses its recovery mode and restores an older version',
      'shows a waiting patch in the list without any run',
      'edits what a step has to lead to and loses nothing of a recorded step'
    ],
    'components/bots/Schedules.test.tsx': [
      'blocks saving with a friendly inline error for impossible or invalid Cron expressions'
    ],
    'components/settings/SettingsPage.test.tsx': [
      'reloads agent defaults immediately after adding or removing a custom agent'
    ],
    'assets/contrast.test.ts': [
      'keeps text at 4.5:1 and focus rings at 3:1 in %s',
      'keeps diff, warning badge, placeholder, and FindBar mark highlights at WCAG AA in %s'
    ],
    'components/chat/SideChatPanel.test.tsx': [
      'locks every control of the request while it waits for a yes, and keeps a quote made meanwhile for the next one',
      'closes open AgentPicker, ModePicker, and ModelPicker popovers immediately when locked becomes truthy'
    ],
    'lib/perf.test.ts': [
      'marks an estimate and says in the details what is in it',
      'shows the time of the server without the mark of an estimate',
      'treats a rate of zero, or one that rounds to it, as not measured'
    ],
    'components/shell/StatusBar.test.tsx': [
      'has the speed of the last turn again after a restart, and what a turn reports now over it',
      'leaves out each number that is turned off'
    ],
    'components/shell/SidecarToggle.test.tsx': [
      'opens and closes the sidecar from the header of a %s'
    ],
    'components/chat/ChatSelection.test.tsx': [
      'opens the folder of a path and says so when the core blocks one',
      'opens only a safe address in the browser of the sidecar'
    ],
    'components/sidecar/SidecarCmd.test.tsx': [
      'is a tab with an icon that joins the living session, and leaves it alone when another tab shows',
      'opens itself for an approval, shows what would run and why it is dangerous, and approves with one press'
    ]
  }
}
/** Starts a program for a caller that filters its environment; see REQUIRED_CODE. */
const FILTERED_BY_CALLER = { [`${CORE}computer_use_windows.rs`]: ['powershell'] }
/** Every shipped function, outer ones first. */
const rustFns = (source) => [...source.matchAll(/^( *)(?:pub(?:\([^)]*\))? )?(?:async )?(?:unsafe )?fn (\w+)\b[\s\S]*?\n\1\}/gm)].map((m) => ({ name: m[2], body: m[0] }))

/** Whatever goes on with interrupted work, and the only functions that may: each is a request of the user or part of one. */
const RESUMES = /\binterrupted_resume\b|\bresumption\s*\(|\bOrigin::Resume\b|\bresume_worker\b|\.\s*resume\s*\(\s*[^)\s]|"resume"\s*(?::|\])/
const MAY_RESUME = {
  [`${CORE}interrupted.rs`]: ['take_origin', 'link_resumed', 'resumption'],
  'crates/orca-lite-daemon/src/lib.rs': ['handle'],
  'crates/orca-lite-daemon/src/agent_jobs.rs': ['resume', 'submit', 'execute_turn'],
  'crates/orca-lite-cli/src/main.rs': ['interrupted'],
  'src-tauri/src/pty.rs': ['resume_worker'],
  'src-tauri/src/commands.rs': ['handler', 'send', 'interrupted_resume']
}
const BY_ITSELF = 'interrupted work resumes only when the user asks, never by itself'

const importsOf = (path, text) => {
  if (/\.(tsx?|mjs|js|css|html)$/.test(path)) {
    return [...text.matchAll(/(?:from|import\(|import|require\(|src=|href=)\s*['"]([^'"]+)['"]/g)].map((m) => m[1])
  }
  if (path.endsWith('.rs')) {
    return [...text.matchAll(/^\s*(?:pub(?:\([^)]*\))? )?(?:use|mod|extern crate) ([^;{]+)/gm)].map((m) => m[1])
  }
  return []
}

const dependenciesOf = (path, text) => {
  if (path === 'package-lock.json') {
    return Object.keys(JSON.parse(text).packages).filter(Boolean).map((key) => key.split('node_modules/').at(-1))
  }
  if (path.endsWith('package.json')) {
    const { dependencies, devDependencies, optionalDependencies, peerDependencies, scripts } = JSON.parse(text)
    return [dependencies, devDependencies, optionalDependencies, peerDependencies, scripts].flatMap((group) => Object.keys(group ?? {}))
  }
  if (path.endsWith('Cargo.lock')) {
    return [...text.matchAll(/^name = "([^"]+)"/gm)].map((m) => m[1])
  }
  if (path.endsWith('Cargo.toml')) {
    const table = text.split(/^(?=\[)/m).filter((part) => /^\[[^\]]*dependencies/.test(part))
    return table.flatMap((part) => [...part.matchAll(/^([\w-]+)(?:\.[\w-]+)* *=/gm)].map((m) => m[1]))
  }
  return []
}

/** RFC 7396, as Tauri merges its settings: null removes a key. */
const mergePatch = (base, patch) => {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch
  const merged = base !== null && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {}
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete merged[key]
    else merged[key] = mergePatch(merged[key], value)
  }
  return merged
}

function checkPhase7(files, text, fail) {
  const ui = 'src/renderer/src/'
  const settings = COMPONENTS + 'settings/SettingsPage.tsx'
  const commands = 'src-tauri/src/commands.rs'
  const requireCode = (path, pattern, reason) => {
    if (!pattern.test(text(path))) fail(path, 'Phase 7 ' + reason)
  }
  const requireRust = (path, name, pattern, reason) => {
    if (!pattern.test(rustFn(text(path), name))) fail(path, 'Phase 7 ' + reason)
  }
  requireRust('src-tauri/src/sidecar_window.rs', 'build', /work_area\(\)\.size\.to_logical[\s\S]*\.inner_size\([^\n]*available\.height\)/, 'build the sidecar at its docked size')
  requireRust(CORE + 'search.rs', 'search', /let literal = format!\("\\"\{\}\\"", term\.replace\('"', "\\"\\""\)\);[\s\S]*MATCH \?1[\s\S]*params!\[literal,/, 'bind a quoted FTS literal')
  requireCode(CORE + 'storage.rs', /include_str!\("phase7\.sql"\)[\s\S]*fn phase7_v1_backfill_and_sync[\s\S]*phase1-v1\.sql[\s\S]*search_fts MATCH/, 'retain v1 migration coverage')
  const migration = text(CORE + 'phase7.sql')
  for (const kind of ['messages', 'items', 'memory']) {
    if (!migration.includes("'" + kind + "',id FROM") ||
        ['insert', 'update', 'delete'].some((op) => !migration.includes('CREATE TRIGGER search_' + kind + '_' + op))) {
      fail(CORE + 'phase7.sql', 'Phase 7 backfill and synchronize ' + kind)
    }
  }
  requireRust(CORE + 'orchestration/controls.rs', 'fence', /status='abandoned',abandoned_at=\?2,abandon_reason=\?3[\s\S]*keep_open=0[\s\S]*wake_pending=0,wake_claimed_at=NULL/, 'fence delivery without claiming exit')
  requireRust(CORE + 'orchestration.rs', 'finish_dispatch', /status='starting' OR \(status='running' AND NOT \?5\)/, 'ignore completion after abandon')
  requireRust(commands, 'pty_create', /if app\.db\.fenced_threads\(\)\?\.contains\(&thread\) \{\s*return Err/, 'block fenced terminal resumes')
  requireRust('crates/orca-lite-daemon/src/jobs.rs', 'run_until', /if cancelled\(\) \{\s*tree\.kill\(\);[\s\S]*tree\.kill\(\);\s*lock[\s\S]*child\.wait\(\)/, 'cancel and reap the process tree')
  requireRust(CORE + 'automation.rs', 'validate', /!crate::bots::valid_slug\(s\)/, 'reject Windows paths as bot names')
  requireRust(CORE + 'automation.rs', 'edit_automation', /invalidate = a\.command != old\.command[\s\S]*approved_hash=CASE WHEN \?13 THEN NULL/, 'revoke approval after edits')
  requireRust(CORE + 'autostart.rs', 'configure', /Some\(dir\) => dir\.to_path_buf\(\),\s*None => default_dir\(\)\?/, 'never substitute host startup for a test directory')
  requireCode(CORE + 'lib.rs', /\[config::AGENT_ENV, "ORCA_LITE_SENDER"\][\s\S]*var_os\(key\)\.is_some\(\)/, 'deny agent settings changes')
  requireCode('crates/orca-lite-cli/src/main.rs', /only_the_user\("change daemon autostart"\)\?[\s\S]*only_the_user\("approve an automation"\)\?/, 'retain CLI user checks')
  requireCode(ui + 'App.tsx', /CommandPalette = lazy\(\(\) => import\('[^']+CommandPalette'\)[\s\S]*paletteOpen && <CommandPalette/, 'defer palette until opened')
  requireCode(ui + 'App.tsx', /pending\?\.add\(id\)[\s\S]*if \(active\)[^\n]*!pending\?\.has\(item.id\)/, 'ignore late terminal snapshots')
  requireCode(ui + 'lib/interrupted.ts', /if \(current === generation\) useApp\.setState/, 'ignore late interruption snapshots')
  requireCode(ui + 'test-fixture.tsx', /toast\.dismiss\(\)/, 'clear notifications between fixtures')
  requireCode(CORE + 'update.rs', /option_env!\("GITHUB_REPOSITORY"\)\.unwrap_or\("SeokMinKo\/orca"\)/, 'use the release repository')
  requireRust(commands, 'update_check', /\{\s*orca_lite_core::update::check\(None\)\s*\}/, 'manual release check only')
  const rest = text(commands).replace(rustFn(text(commands), 'update_check'), '')
  if (/\bupdate\s*::|\bupdate_check\s*\(/.test(rest)) fail(commands, 'Phase 7 checks require an explicit user action')
  requireCode(settings, /disabled=\{checking\} onClick=\{async \(\) => \{\s*setChecking\(true\)\s*setRelease\(undefined\)\s*try \{\s*setRelease\(await call<Release>\('update_check'\)\)/, 'only a button may check for updates')
  for (const [path, source] of files) {
    if (!path.startsWith(ui) || !/\.[jt]sx?$/.test(path) || /\.(test|spec)\./.test(path)) continue
    if (/^\s*(?:import|export)\s+[^;()]*?from\s*['"][^'"]*\/CommandPalette['"]/m.test(source)) {
      fail(path, 'Phase 7 palette must not be statically imported')
    }
    for (const [command, owner] of [['update_check', settings], ['daemon_autostart_set', settings],
      ['automation_approve', COMPONENTS + 'bots/Schedules.tsx']]) {
      if (source.split(command).length !== (path === owner ? 2 : 1)) {
        fail(path, 'Phase 7 requires a single user action for ' + command)
      }
    }
  }
  requireCode(settings, /const setLogin = async \(enabled: boolean\): Promise<void> => \{\s*setSaving\(true\)\s*try \{\s*await call\('daemon_autostart_set', \{ enabled \}\)/, 'login changes only on toggle')
  const handled = text(settings).replace(/const setLogin =|onClick=\{\(\) => void setLogin\(true\)\}|onCheckedChange=\{\(enabled\) => void setLogin\(enabled\)\}/g, '')
  if (/\bsetLogin\b/.test(handled)) fail(settings, 'Phase 7 login changes only on toggle')
  requireCode(COMPONENTS + 'bots/Schedules.tsx', /onClick=\{\(\) => void perform\(async \(\) => \{\s*await call\('automation_approve', \{ id: detail.id, sha256: detail.sha256 \}\)/, 'trust only the displayed hash on click')
  const proto = text(CORE + 'daemon_proto.rs')
  const protocol = Number(/pub const PROTOCOL: u32 = (\d+);/.exec(proto)?.[1])
  try {
    const schema = JSON.parse(text(CORE + 'daemon-v1.json'))
    const manual = JSON.parse(text('docs/DAEMON_API.md').split('```json')[1].split('```')[0])
    if (protocol !== 1 || !proto.includes('include_str!("daemon-v1.json")') ||
        !proto.includes('spec["protocol"] = json!(PROTOCOL)') || !isDeepStrictEqual({ ...schema, protocol }, manual)) {
      fail(CORE + 'daemon_proto.rs', 'Phase 7 public daemon contract drift')
    }
  } catch (e) {
    fail('docs/DAEMON_API.md', 'Phase 7 invalid daemon contract ' + e.message)
  }
}

function checkPhase8(files, text, fail) {
  const ui = 'src/renderer/src/'
  const links = COMPONENTS + 'workspace/WorkspaceLinks.tsx'
  const page = COMPONENTS + 'workspace/WorkspacePage.tsx'
  const wrappers = ui + 'lib/local.ts'
  // Who may ask GitHub or read ports, and with which exact words. Anything else is a timer or a mount.
  const uses = [
    [/\breferences\s*::\s*(?:refresh|command)\b/g, { 'src-tauri/src/commands.rs': 1, 'crates/orca-lite-cli/src/workspace.rs': 1 }],
    [/\bports\s*::\s*list\b/g, { 'src-tauri/src/commands.rs': 1, 'crates/orca-lite-cli/src/workspace.rs': 3 }],
    [/\bask_gh\s*\(/g, { [CORE + 'references.rs']: 2 }],
    [/\breference_refresh\b/g, { 'src-tauri/src/commands.rs': 2, [wrappers]: 1 }],
    [/\bports_list\b/g, { 'src-tauri/src/commands.rs': 2, [wrappers]: 1 }],
    [/\breferences\s*(?:\?\.|\.)\s*refresh\b|\breferences\s*\[/g, { [links]: 1 }],
    [/\blocal\s*(?:\?\.|\.)\s*ports\b/g, { [links]: 1 }]
  ]
  for (const [path, source] of files) {
    if (typeof source !== 'string' || !/^(?:src-tauri|crates\/[^/]+)\/src\/.*\.rs$|^src\/renderer\/.*\.tsx?$/.test(path) || /\.test\.tsx?$|\/tests\.rs$/.test(path)) continue
    const code = path.endsWith('.rs') ? shipped(source) : source
    for (const [pattern, allowed] of uses) {
      if ((code.match(pattern) ?? []).length > (allowed[path] ?? 0)) fail(path, ASKED)
    }
    // GitHub is reached through the user's gh and nowhere else.
    if (path.endsWith('.rs') && path !== CORE + 'references.rs' && /\bfind\("gh"\)|\bCommand::new\("gh"\)/.test(code)) fail(path, ASKED)
  }
  const strip = text(links)
  if (!/<IconButton label=\{`Refresh \$\{name\}`\}[^>]*\n\s*onClick=\{\(\) => void act\('[^']+', \(\) => local\.references\.refresh\(id\)\)\}>/.test(strip) ||
      !/\bconst look = async \(\): Promise<void> => \{[\s\S]{0,160}await local\.ports\(workspace\)/.test(strip) ||
      !/onSubmit=\{\(\) => void look\(\)\}/.test(strip) || (strip.match(/\blook\(\)|\(look\)/g) ?? []).length !== 2 || (strip.match(/\buseEffect\(/g) ?? []).length !== 1 ||
      /\bset(?:Interval|Timeout)\b|\baddEventListener\b|\blisten\(|\bon\('/.test(strip)) {
    fail(links, ASKED)
  }
  const opened = text(page)
  if (!/\{linking \? \(\s*<LinkDialog\b/.test(opened) || !/onClick=\{\(\) => setLinking\('ports'\)\}/.test(opened) || (opened.match(/setLinking\('ports'\)/g) ?? []).length !== 1 ||
      !/useState<'reference' \| 'ports' \| null>\(null\)/.test(opened)) {
    fail(page, ASKED)
  }
  // Only a dialog that shows the hash approves a hook, and with the hash it shows.
  const events = COMPONENTS + 'settings/EventSettings.tsx'
  if (!/\bconst facts = \[\['Event', eventName\(hook\.event\)\], \['Command', joinArgs\(hook\.command\)\], \['Program file', hook\.path [^\]]*\], \['SHA-256', hook\.sha256\]\]/.test(text(events)) ||
      !/local\.eventHooks\.trust\(hook\.id, hook\.sha256\)/.test(text(events)) || (text(events).match(/\btrust\(/g) ?? []).length !== 1) {
    fail(events, HOOK)
  }
  // The screens of the settings and of a worktree load when they are opened.
  for (const [path, module] of [[COMPONENTS + 'settings/SettingsPage.tsx', 'BrowserSettings'], [COMPONENTS + 'settings/SettingsPage.tsx', 'AccountSettings'], [COMPONENTS + 'settings/SettingsPage.tsx', 'EventSettings'], [page, 'WorkspaceLinks']]) {
    if (!new RegExp(`import\\('\\./${module}'\\)`).test(text(path)) || new RegExp(`^import .*'\\./${module}'`, 'm').test(text(path))) fail(path, `Phase 8 load ${module} only when it is opened`)
  }
  for (const [path, source] of files) {
    if (typeof source !== 'string' || !/^src\/renderer\/.*\.tsx?$/.test(path) || /\.test\.tsx?$/.test(path)) continue
    if (path !== COMPONENTS + 'settings/BrowserSettings.tsx' && /^\s*(?:import|export)\s+[^;()]*?from\s*['"][^'"]*BrowserActionSettings['"]/m.test(source)) {
      fail(path, `${WAVE_A_HYGIENE}: keep BrowserActionSettings lazy behind BrowserSettings`)
    }
  }

  const comments = text(CORE + 'phase8_events.sql')
  for (const op of ['insert', 'update', 'delete']) {
    if (!new RegExp(`CREATE TRIGGER search_comments_${op} AFTER ${op.toUpperCase()} ON item_comments BEGIN\\s+DELETE FROM search_fts[^;]*;\\s+INSERT INTO search_fts[^;]*FROM search_items`).test(comments)) {
      fail(CORE + 'phase8_events.sql', 'Phase 8 keep the comments of an item in its search row on ' + op)
    }
  }
  if (!/^DELETE FROM search_fts WHERE kind='items';\nINSERT INTO search_fts\(rowid,body,kind,target\) SELECT [^;]* FROM search_items;/m.test(comments)) {
    fail(CORE + 'phase8_events.sql', 'Phase 8 index the comments that were there before')
  }

  const rust = [...files].filter(([path]) => /\.rs$/.test(path)).map(([, source]) => source).join('\n')
  for (const name of REGRESSIONS.rust) {
    if (!new RegExp(`#\\[(?:tokio::)?test[^\\n]*\\]\\n(?:\\s*#\\[(?!ignore)[^\\n]*\\]\\n)*\\s*(?:async )?fn ${name}\\(`).test(rust)) fail('crates', `Phase ${name.startsWith('browser_') ? 9 : 8} lost the regression test ${name}`)
  }
  for (const [file, names] of Object.entries(REGRESSIONS[ui])) {
    for (const name of names) if (!new RegExp(`^(?:  )?it(?:\\.each\\([\\s\\S]*?\\))?\\('${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`, 'm').test(text(ui + file))) fail(ui + file, `Phase ${file.includes('Browser') || file === 'App.test.tsx' ? 9 : 8} lost the regression test "${name}"`)
  }
}

/** `files` maps every tracked path to its text, or to null for a binary file. */
function checkScenes(text, fail) {
  const named = Object.fromEntries([...text('src-tauri/src/qa.rs').matchAll(/\bpub const (\w+): u8 = (\d+);/g)].map(([, name, id]) => [`qa::${name}`, id]))
  const listed = /\bqa_scene, Some\(([^)]*)\)\) \{[^{}]*?"delete window\.IntersectionObserver;\s*window\.requestAnimationFrame = cb => setTimeout\(/.exec(text('src-tauri/src/lib.rs'))?.[1] ?? ''
  const timed = listed.split('|').map((one) => named[one.trim()] ?? one.trim())
  let scenes = []
  let labels = false
  for (const line of text('scripts/qa-scenes.js').split('\n')) {
    const label = /^\s*case (\d+):/.exec(line)?.[1]
    const block = /^\s*if \(scene === (\d+)\) \{$/.exec(line)?.[1]
    if (block) scenes = [block]
    else if (label) scenes = labels ? [...scenes, label] : [label]
    labels = !!label
    if (!line.includes("querySelector('.xterm-rows')")) continue
    for (const id of scenes) if (!timed.includes(id)) fail('src-tauri/src/lib.rs', `${DRAWN}: scene ${id}`)
  }
}

export function check(files) {
  const found = []
  const fail = (path, message) => found.push(`${path}: ${message}`)

  for (const [path, text] of files) {
    if (GENERATED_PATHS.test(path)) fail(path, 'generated files are not tracked')
    if (AGENT_FILES.test(path)) fail(path, 'agent files are not tracked')
    if (EXEMPT.has(path)) continue
    if (FORBIDDEN_PATHS.some((pattern) => pattern.test(path))) fail(path, 'belongs to a removed feature')
    // Checked by name, so a compiled helper is caught as well.
    if (/^native\/computer-use-(linux\/|windows\/(?!runtime\.ps1$))/i.test(path)) fail(path, 'unsupported computer helper')
    const inPath = forbiddenModule(path)
    if (inPath) fail(path, `file named after the removed "${inPath}"`)
    if (text === null) continue
    if (/^src\/renderer\/.*\.tsx$/.test(path)) checkSidecarFrames(path, text, fail)

    for (const [kind, names] of [['dependency', dependenciesOf(path, text)], ['import', importsOf(path, text)]]) {
      for (const name of names) {
        const module = forbiddenModule(name)
        if (module) fail(path, `${kind} "${name}" brings back "${module}"`)
      }
    }
    for (const [what, pattern] of SECRETS) {
      const hit = pattern.exec(text)
      if (hit) fail(path, `contains ${what} at line ${text.slice(0, hit.index).split('\n').length}`)
    }
    const lock = LOCK_SOURCES[path]
    if (lock) {
      for (const [, source] of text.matchAll(lock[0])) {
        if (!source.startsWith(lock[1])) fail(path, `installs from ${source}`)
      }
    } else {
      for (const [, host] of text.matchAll(/\b(?:https?|wss?):\/\/([a-z0-9.-]*[a-z0-9])/gi)) {
        if (path === 'crates/orca-lite-core/src/update.rs' && host === 'api.github.com') continue
        if (host.includes('.') && !ALLOWED_HOSTS.has(host.toLowerCase()) && !/^(example\.(com|org)|.*\.example)$/.test(host)) {
          fail(path, `names the external host ${host}`)
        }
      }
    }
    // Exempt only the single-path glob fallback (multiline changes its semantics).
    const code = path === 'native/orca-sidecar/src/filter.rs'
      ? text.replace(/RegexBuilder::new\(pattern\)\s*\.case_insensitive\(case_insensitive\)\s*\.build\(\)/, '')
      : text
    let limited = path === `${CORE}agents.rs` ? shipped(code).replace(rustFn(code, 'full_access'), '') : code
    if (path === `${CORE}codex_steer.rs`) {
      const sandbox = rustFn(code, 'sandbox')
      limited = code.replace(sandbox, sandbox.replace(/^\s*AccessMode::Full => "danger-full-access",\s*$/m, ''))
    }
    for (const [where, pattern, why] of BANNED_CODE) {
      if (where.test(path) && pattern.test(pattern === UNLIMITED ? limited : code)) fail(path, why)
    }
  }

  const text = (path) => {
    if (typeof files.get(path) !== 'string') fail(path, 'is missing')
    return files.get(path) ?? ''
  }
  const json = (path) => JSON.parse(text(path) || '{}')

  if (createHash('sha256').update(text('AGENTS.md')).digest('hex') !== AGENTS_MD_SHA256) fail('AGENTS.md', 'was changed')
  text('package-lock.json')
  text('Cargo.lock')
  for (const path of [KEYCHAIN, 'src-tauri/src/main.rs']) {
    if (/--internal-vault-(?!store"|remove")[^"]/.test(shipped(text(path)))) {
      fail(path, 'Phase 10A Keychain owner only accepts store and remove')
    }
  }
  checkSidecarPlatform(text, fail)
  checkSidecarStartup(files, fail)
  checkPhase7(files, text, fail)
  checkPhase8(files, text, fail)
  checkScenes(text, fail)
  try {
    const parity = JSON.parse(text('crates/orca-lite-core/tests/fixtures/cron-parity.json'))
    const impossible = Array.isArray(parity.valid) && parity.valid.some((c) => c.cron === '0 0 30 2 *' && Array.isArray(c.expected) && c.expected.length === 0)
    if (!Array.isArray(parity.valid) || parity.valid.length < 10 || !Array.isArray(parity.invalid) || parity.invalid.length < 5 || !impossible) {
      fail('crates/orca-lite-core/tests/fixtures/cron-parity.json', CRON_PARITY)
    }
  } catch (e) {
    fail('crates/orca-lite-core/tests/fixtures/cron-parity.json', `${CRON_PARITY}: ${e.message}`)
  }

  const permissions = [...files].filter(([path]) => /^src-tauri\/capabilities\//.test(path)).flatMap(([path]) => json(path).permissions)
  for (const permission of permissions) {
    if (!CAPABILITIES.includes(permission)) fail('src-tauri/capabilities', `grants ${JSON.stringify(permission)}`)
  }
  for (const [path] of files) {
    if (/^src-tauri\/capabilities\//.test(path) && !isDeepStrictEqual(json(path).windows, WINDOWS)) {
      fail(path, `must cover exactly the windows ${WINDOWS.join(' and ')}`)
    }
  }
  const base = json('src-tauri/tauri.conf.json')
  const checkConfig = (path, config) => {
    if (config.identifier !== 'com.seokminko.orca-lite') fail(path, 'must keep its own identifier')
    const csp = config.app?.security?.csp ?? ''
    if (!/default-src 'self'/.test(csp) || !/script-src 'self';/.test(csp) || !isDeepStrictEqual(csp.split(';').map((directive) => directive.trim()).filter((directive) => /^frame-src(?:\s|$)/i.test(directive)), ["frame-src 'none'"]) || /https:|\*|unsafe-eval/.test(csp)) {
      fail(path, 'the content security policy allows more than the app itself')
    }
    if (config.plugins?.updater || config.bundle?.createUpdaterArtifacts) fail(path, 'has an updater')
  }
  checkConfig('src-tauri/tauri.conf.json', base)
  // Tauri lays the file of a system over the main one, so what counts is the result.
  text('src-tauri/tauri.windows.conf.json')
  for (const path of files.keys()) {
    if (/^src-tauri\/(tauri\.[^/]+\.conf\.json5?|tauri\.conf\.json5|tauri(\.[^/]+)?\.toml)$/i.test(path) && path !== 'src-tauri/tauri.windows.conf.json') {
      fail(path, 'only Windows has settings of its own')
    }
  }
  const windows = mergePatch(base, json('src-tauri/tauri.windows.conf.json'))
  checkConfig('src-tauri/tauri.windows.conf.json', windows)
  if (!isDeepStrictEqual(windows.app, base.app)) {
    fail('src-tauri/tauri.windows.conf.json', 'must inherit the window and security settings unchanged')
  }

  const helper = 'native/computer-use-windows/runtime.ps1'
  if (createHash('sha256').update(text(helper)).digest('hex') !== RUNTIME_PS1_SHA256) fail(helper, 'differs from the original')

  // The script copies the portable archive together by hand, so it can fall behind the installer.
  const script = text('scripts/build-release-windows.ps1')
  const programs = [...(/^\$programs = (.*)$/m.exec(script)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => `src-tauri/windows-stage/${m[1]}`)
  const copied = [...script.matchAll(/^Copy-Item (?:-Recurse )?-LiteralPath '([^']+)'/gm)].map((m) => m[1])
  const installed = Object.keys(windows.bundle?.resources ?? {}).map((path) => posix.join('src-tauri', path).replace(/\/$/, ''))
  if (!isDeepStrictEqual([...programs, ...copied].sort(), installed.sort())) {
    fail('scripts/build-release-windows.ps1', 'the installer and the portable archive do not bundle the same files')
  }

  // Every command and feature adds to the three programs, and Windows CI ends at 30 MiB for all of them.
  const release = /^\[profile\.release\]\n([^[]*)/m.exec(text('Cargo.toml'))?.[1] ?? ''
  if (!['opt-level = "z"', 'lto = true', 'codegen-units = 1', 'strip = true'].every((line) => release.split('\n').includes(line))) {
    fail('Cargo.toml', 'keeps the release profile that builds small programs: opt-level "z", full LTO, one codegen unit, no symbols')
  }
  const smoke = text('scripts/windows-smoke.ps1').replace(/^\s*#.*\n/gm, '')
  if (!/^foreach \(\$name in 'OrcaLite\.exe', 'orca-lite\.exe', 'orca-lite-daemon\.exe', 'computer-use-windows\/runtime\.ps1'\) \{\n(?: .*\n)*? {2}\$bytes \+= \$item\.Length\n {2}Write-Host \('\{0\}: \{1\} bytes \(\{2:N2\} MiB\)' -f \$name, \$item\.Length, .*\n\}\nWrite-Host \('Portable programs: \{0\} bytes \(\{1:N2\} MiB\).*-f \$bytes, .*\nif \(\$bytes -gt 30MB\) \{ throw 'Portable programs exceed 30 MiB' \}$/m.test(smoke)) {
    fail('scripts/windows-smoke.ps1', 'prints the size of every program and the total, then holds them to 30 MiB')
  }
  if (!/\$file\.Length -gt 30MB\) \{ throw /.test(smoke)) fail('scripts/windows-smoke.ps1', 'holds the installer and the archive to 30 MiB')
  if (!/^\} catch \{\n {2}Write-Host .*\$_.*\n {2}throw\n\} finally \{\n {2}Invoke-Lite @\('daemon','stop'\)/m.test(smoke)) {
    fail('scripts/windows-smoke.ps1', 'names the first failure before the clean-up can hide it')
  }
  if (base.build?.removeUnusedCommands !== true) fail('src-tauri/tauri.conf.json', 'leaves out the commands of Tauri that no capability allows (removeUnusedCommands)')

  for (const [path, manifest] of files) {
    if (/.\/Cargo\.toml$/.test(path) && /^\[profile\./m.test(manifest)) fail(path, 'profiles only work in the root Cargo.toml')
  }

  // `cargo test` with a name that matches nothing succeeds, so a wrong one in the README looks like proof.
  const rust = [...files].filter(([path]) => /\.rs$/.test(path)).map(([, source]) => source).join('\n')
  for (const [, name] of text('README.md').matchAll(/`([a-z0-9]+(?:_[a-z0-9]+){2,})`/g)) {
    if (!rust.includes(`fn ${name}(`)) fail('README.md', `names the test "${name}", which does not exist`)
  }

  for (const [path, name, pattern, why] of REQUIRED_CODE) {
    if (!pattern.test(name ? rustFn(text(path), name) : text(path).replace(/^\s*\/\/.*\n/gm, ''))) fail(path, `${name ?? 'the file'} lost a check: ${why}`)
  }
  if (/\bbrowser_vault\b/.test(shipped(text(CORE + 'side_chat.rs')))) {
    fail(CORE + 'side_chat.rs', 'Wave B side chat never reads Vault credentials')
  }
  for (const [path, source] of files) {
    if (typeof source !== 'string') continue
    // Tests of Windows access lists run on Windows only, so their arguments are checked here.
    if (/\.rs$/.test(path) && /\bicacls\b/.test(source)) {
      for (const [, array] of source.matchAll(/\[((?:[^[\]"]|"(?:[^"\\]|\\.)*")*)\]/g)) {
        const stray = /"\/(?:grant|deny|remove|setowner)\b/i.test(array) && strayIcaclsArgument(array)
        if (stray) fail(path, `give every icacls user a switch of its own, and every switch its user: ${stray}`)
      }
    }
    // A program another test starts holds a copy of the lock until its exec, so the instance still looks alive.
    if (/^crates\/orca-lite-core\/src\/.*\.rs$/.test(path)) {
      for (const [, test] of source.matchAll(/^    fn (\w+)\(\)[^\n]*\{\n(?:(?!^    \}$)[^\n]*\n)*?[^\n]*\bclaim_instance\((?:(?!^    \}$)[^\n]*\n)*?[^\n]*\bdrop\(/gm)) {
        fail(path, `${test} ends an instance inside the test process; use a process of its own as in tests/interrupted_crash.rs`)
      }
    }
    if (/^(?:src-tauri|(?:crates|native)\/[^/]+)\/src\/.*\.rs$/.test(path) && !/\/tests\.rs$/.test(path)) {
      const rest = (MAY_RESUME[path] ?? []).reduce((left, name) => left.replace(rustFn(source, name), ''), shipped(source))
      if (RESUMES.test(rest)) fail(path, BY_ITSELF)
      // A filtered environment, or our own without the stale names.
      const bare = rustFns(shipped(source))
        .filter(({ name, body }) => /\benv_clear\(\)|\bdrop_stale_dirs\(/.test(body) || FILTERED_BY_CALLER[path]?.includes(name))
        .reduce((left, { body }) => left.replace(body, ''), shipped(source))
      if (/\bCommand::new\(/.test(bare) && path !== 'src-tauri/src/bench.rs') fail(path, `starts a program with our own environment: ${STALE}`)
    }
    if (/^src\/renderer\/.*\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path)) {
      const home = path === 'src/renderer/src/lib/interrupted.ts'
      // Elsewhere it is imported and put behind a click, nothing else.
      const rest = source.replace(home ? /^export const resumeWork = [\s\S]*?(?=\n\n)/m : /^import .*$|\bonClick=\{\(\) => void resumeWork\(work\.id\)\}/gm, '')
      if (/\bresumeWork\b|\binterrupted_resume\b/.test(rest)) fail(path, BY_ITSELF)
    }
  }
  // An agent that only some layers know is offered and then refused, or runs without its servers.
  const agents = shipped(text(`${CORE}agents.rs`))
  const builtIn = [.../\bconst BUILT_IN\b[^=]*= \[([\s\S]*?)\n\];/.exec(agents)?.[1].matchAll(/\bid: "([^"]+)", [^\n]*\bkind: Kind::(\w+)/g) ?? []].map(([, id, kind]) => ({ id, kind }))
  for (const id of ['claude', 'codex', 'antigravity', 'gemini', 'opencode']) {
    if (!builtIn.some((agent) => agent.id === id)) fail(`${CORE}agents.rs`, `BUILT_IN lost the agent "${id}"`)
  }
  const arms = new Set([...rustFn(text(`${CORE}skills.rs`), 'mcp_support').matchAll(/^ *((?:"\w+"(?: \| )?)+) =>/gm)].flatMap((m) => m[1].match(/\w+/g)))
  const native = new Set(/\bconst native = \[([^\]]*)\]/.exec(text(`${COMPONENTS}chat/AgentPicker.tsx`))?.[1].match(/\w+/g))
  const guests = /!matches!\(kind_of\(id\), ([^)]*)\)/.exec(rustFn(agents, 'asks_natively'))?.[1].match(/(?<=Kind::)\w+/g) ?? []
  const guide = text('docs/access-modes.md')
  for (const { id, kind } of builtIn) {
    if (!arms.has(id)) fail(`${CORE}skills.rs`, `mcp_support does not say what "${id}" supports`)
    if (native.has(id) === guests.includes(kind)) fail(`${COMPONENTS}chat/AgentPicker.tsx`, `disagrees with asks_natively about "${id}"`)
    if (!guide.includes(`| \`${id}\` |`)) fail('docs/access-modes.md', `does not say what full access means for "${id}"`)
  }
  if (!/\bbuilt_in\(id\)\.is_some\(\)/.test(rustFn(agents, 'known')) || !/\{\s*agents::known\(&self\.db, id\)\s*\}/.test(rustFn(text('src-tauri/src/commands.rs'), 'known_agent'))) {
    fail('src-tauri/src/commands.rs', 'known_agent must accept exactly the agents of BUILT_IN and the custom ones')
  }

  // A hint that names one agent of two makes the other one's permissions a surprise.
  const named = (path, pattern, kinds) => {
    const hint = pattern.exec(text(path))?.[1] ?? ''
    for (const kind of kinds) if (!hint.includes(kind)) fail(path, `its hint about permissions does not name ${kind}`)
  }
  const allows = [...rustFn(text(`${CORE}skills.rs`), 'mcp_support').matchAll(/^ *"(\w+)" => [^\n]*\ballow_tools: true/gm)].map((m) => m[1])
  named(`${COMPONENTS}skills/SkillsPage.tsx`, /without a prompt in ([^.<]*) Workspace Edit/, builtIn.filter(({ id }) => allows.includes(id)).map(({ kind }) => kind))
  named(`${COMPONENTS}settings/SettingsPage.tsx`, /hint="([^"]*) can run common tests/,
    /\bAccessMode::Edit && matches!\(kind, ([^)]*)\)/.exec(rustFn(agents, 'attempt'))?.[1].match(/(?<=Kind::)\w+/g) ?? [])

  // Each use stands behind a check for full access, and Codex never gets both flags.
  for (const { name, body } of rustFns(agents)) {
    if (name === 'full_access') continue
    const guarded = name === 'resume_args' && /\bif access == AccessMode::Full \{\n([\s\S]*?)\n    \}\n/.exec(body)?.[1]
    const loose = body.replace(guarded || /\bif full \{\s*args\.extend\(full_access\(kind\)\);\s*\} else \{|\bif full => full_access\(kind\)|\bif full_access\(Kind::Codex\)\.iter\(\)\.all\(\|flag\| args\.contains\(flag\)\)/g, '')
    if (/\bfull_access\(/.test(loose) || (name === 'invocation' && !/\bfull, can_edit\) = \(access == AccessMode::Full,/.test(body))) fail(`${CORE}agents.rs`, `${name}: ${ONLY_FULL}`)
    const codex = [...body.matchAll(/\bKind::Codex => (?:\{[\s\S]*?\n        \}|[^\n]*)/g)].map((m) => m[0]).filter((arm) => /\bfull_access\(/.test(arm))
    const both = codex.some((arm) => /"(?:--sandbox|-s|-a)"/.test(arm.replace(/\} else \{[^}]*\{[^}]*\}[^}]*\{[^}]*\}[^}]*\}/, '')))
    if (both || (guarded && /"(?:--sandbox|-s|-a|--allowedTools)"/.test(guarded))) fail(`${CORE}agents.rs`, `${name}: Codex refuses its bypass flag together with --sandbox or -a`)
  }

  // Only the prompt of a new session, the last expression, may hold the conversation.
  const [resumed] = rustFn(text(`${CORE}context.rs`), 'for_bot').replace(/^[^{]*/, '').split('Context { full:')
  if (/\bmessages\b|\bhistory\(|\bbots::prompt\(/.test(resumed)) fail(`${CORE}context.rs`, RESUME)

  // bot.json is plain text that a person may share.
  const bots = `${CORE}bots.rs`
  const kept = [...shipped(text(bots)).matchAll(/((?:^#\[.*\]\n)*)^pub struct (BotMeta|(?:Bot)?Mcp\w*) \{([\s\S]*?)^\}/gm)]
  for (const name of ['BotMeta', 'McpPolicy', 'McpRule']) if (!kept.some((m) => m[2] === name)) fail(bots, `has no struct ${name} to check for secrets`)
  for (const [, attributes, name, fields] of kept) {
    const secret = /\b(?:env|headers?|authorization|password|\w*(?:tokens?|secrets?|api_?keys?))\b/i.exec(fields)?.[0]
    if (secret) fail(bots, `${name} would keep "${secret}" as plain text in bot.json; name the server and leave its secrets in the registry`)
    if (name !== 'BotMeta' && !attributes.includes('deny_unknown_fields')) fail(bots, `${name} must refuse unknown fields, or a secret in bot.json goes unnoticed`)
  }

  // Each keptMap storage key must have a single shared definition to prevent stale cache overwrites.
  const keptOwners = new Map()
  for (const [path, source] of files) {
    if (typeof source !== 'string' || !/^src\/renderer\/src\/.*\.tsx?$/.test(path) || /\.test\.tsx?$/.test(path)) continue
    for (const [, name] of source.matchAll(/\bkeptMap(?:<[^()\n]*>)?\(\s*'([^']+)'/g)) {
      const owners = keptOwners.get(name) ?? []
      owners.push(path)
      keptOwners.set(name, owners)
    }
  }
  for (const [name, owners] of keptOwners) {
    if (owners.length > 1) {
      fail(owners.join(', '), `duplicate keptMap("${name}") definitions overwrite localStorage; share one helper`)
    }
  }

  // A button that calls a missing command is dead, and a command nobody calls is leftover.
  const page = [...files].filter(([path]) => /^src\/renderer\/.*\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path)).map(([, source]) => source).join('\n')
  const handler = /generate_handler!\[([^\]]*)\]/.exec(text('src-tauri/src/commands.rs'))?.[1] ?? ''
  const offered = new Set(handler.split(',').map((name) => name.trim()).filter(Boolean))
  const called = new Set([...page.matchAll(/\bcall(?:<[^(]*>)?\(\s*'(\w+)'/g)].map((m) => m[1]))
  for (const name of called) if (!offered.has(name)) fail('src/renderer', `calls "${name}", which the core does not offer`)
  for (const name of offered) if (!called.has(name)) fail('src-tauri/src/commands.rs', `offers "${name}", which nothing calls`)

  // A font that is declared but never named renders as boxes without any error.
  const styles = [...files].filter(([path]) => /^src\/.*\.css$/.test(path)).map(([, source]) => source).join('\n')
  for (const [face, family] of styles.matchAll(/@font-face \{\s*font-family: '([^']+)'[^}]*\}/g)) {
    if (!`${styles.replace(face, '')}${page}`.includes(`'${family}'`)) fail('src/renderer', `never uses its font "${family}"`)
  }
  return found
}

/** The UI without its translation calls, so that a check reads the text where it shows. */
function plainText(path, source) {
  if (!path.startsWith('src/renderer/src/') || !/\.tsx?$/.test(path)) return source
  return source
    .replace(/=\{t\('((?:[^'\\\n]|\\.)*)'\)\}/g, (_, text) => `="${text.replaceAll("\\'", "'")}"`)
    .replace(/\{t\('((?:[^'\\\n]|\\.)*)'\)\}/g, (_, text) => text.replaceAll("\\'", "'"))
    .replace(/\bt\(('(?:[^'\\\n]|\\.)*'|"[^"\n]*")\)/g, '$1')
    .replace(/\bt`/g, '`')
}

/** What a commit of everything here would hold: a new file counts before it is added, a deleted one no more. */
export function trackedFiles(root = process.cwd()) {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 }).split('\0').filter(Boolean)
  const paths = listed.filter((path) => lstatSync(`${root}/${path}`, { throwIfNoEntry: false }))
  return new Map(
    paths.map((path) => {
      if (!lstatSync(`${root}/${path}`).isFile()) return [path, null]
      const bytes = readFileSync(`${root}/${path}`)
      return [path, bytes.subarray(0, 8000).includes(0) ? null : plainText(path, bytes.toString('utf8'))]
    })
  )
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const files = trackedFiles()
  const found = check(files)
  for (const line of found) console.error(`✗ ${line}`)
  console.log(`${files.size} files checked, ${found.length} problems`)
  process.exit(found.length > 0 ? 1 : 0)
}
