#!/usr/bin/env node
// Fails when a removed feature, private data or a bug fixed once comes back into any tracked file.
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
  [/^src\/renderer\/src\/(?:.*\.(?:test|spec)|(?:.*\/)?test-[^/]+)\.tsx?$/, /\b(?:settle|sleep|delay)\s*\(\s*\d|\bsetTimeout\s*\([^,]*,\s*\d/, 'wait for a rendered condition with until() instead of sleeping through Suspense'],
  [/^src\/renderer\/src\/(?!components\/skills\/)/, /\blocal\s*\.\s*inspect\s*\(/, 'never invoke the inspector outside the explicit tools view'],
  [/^(?:crates\/orca-lite-(?:daemon|core)\/src\/(?!update\.rs$)|src-tauri\/src\/(?!commands\.rs$))/, /\bupdate\s*::\s*check\b|\buse\s+[^;]*\bupdate::|\bupdate_check\s*\(/, 'Phase 7 release checks require an explicit user action'],
  [/^(crates\/orca-lite-daemon\/|crates\/orca-lite-core\/src\/(?!skills\.rs$)|src-tauri\/src\/(?!commands\.rs$)|src\/renderer\/(?!src\/lib\/local\.ts$))/, /\bmcp_http\s*::|\binspect_mcp_server\s*\(|\b(?:invoke|call)(?:<[^>]+>)?\(\s*['"]inspect_mcp_server['"]/, 'never start the MCP inspector in a background loop'],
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
  [/^src\/renderer\//, /dangerouslySetInnerHTML|\b(?:inner|outer)HTML\b|\binsertAdjacentHTML\b/, 'text from a command, an agent or a file is never markup; render elements'],
  [/^(?!crates\/orca-lite-(?:daemon|cli)\/|crates\/orca-lite-core\/(?:src\/(?:lib|statusline)|tests\/stale_dirs)\.rs$|src-tauri\/src\/(?:lib|commands)\.rs$)(?:crates|src-tauri|native)\/.*\.rs$/, /status_?line/i, 'a repository must not bring a status line command; it comes only from the settings of the app'],
  [/^src\/renderer\//, /\bMap\.groupBy|Object\.groupBy/, 'missing before Safari 17.4; macOS 13 has 16'],
  [/^src\/renderer\//, /\bfetch\s*\(|XMLHttpRequest|WebSocket\s*\(|sendBeacon|EventSource\s*\(/, 'the page never talks to a network'],
  [/^(?!crates\/orca-lite-core\/src\/(?:mcp_http|update)\.rs$)(src-tauri|crates\/[^/]+|native\/(?:orca-terminal-host|orca-sidecar))\/src\//, /\breqwest|\bhyper::|\bureq\b|TcpStream|TcpListener|UdpSocket/, 'the core never talks to a network'],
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
    sidecar + 'SidecarCards.tsx', sidecar + 'SidecarPanelFrame.tsx', sidecar + 'SidecarTrustReview.tsx',
    COMPONENTS + 'chat/Markdown.tsx', COMPONENTS + 'ui/dialog.tsx',
    COMPONENTS + 'ui/tooltip.tsx', COMPONENTS + 'ui/sonner.tsx'
  ])
  const blockedPackage = /^(?:radix-ui\/(?:dialog|tooltip|popper)|@radix-ui\/react-(?:dialog|tooltip|popper)|sonner|tailwind-merge)(?:\/|$)|^@floating-ui\//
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
        if (blockedPackage.test(name) || blocked.has(local)) {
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
/** Lines that once were missing. A function is looked at alone; without one the whole file counts. */
const REQUIRED_CODE = [
  [`${CORE}autostart.rs`, 'configure', /action != "status" \{\s*crate::require_user\(\)\?/, 'Phase 7 only the user changes login registration'],
  [`${CORE}automation.rs`, 'approve_automation', /crate::require_user\(\)\?;[\s\S]*?sha256\.as_deref\(\) != Some\(hash\)/, 'Phase 7 approval must bind the current command to the user'],
  ['crates/orca-lite-daemon/src/scheduler.rs', 'execute', /if !automation\.approved \|\| cancelled\(\)/, 'check trust and cancellation before launch'],
  ['native/orca-terminal-host/src/server.rs', null, /let event = OwnedEvent::new\(\)\?;\s*let handle = \{[\s\S]*?\.pending_first/, 'acquire the event before taking the pipe'],
  ['native/orca-terminal-host/src/windows_conpty.rs', null, /if job\.is_none\(\) \{[\s\S]*?TerminateProcess[\s\S]*?return Err[\s\S]*?ResumeThread/, 'never resume an uncontained ConPTY child'],
  [`${CORE}storage.rs`, 'forget_bot_rows', /DELETE FROM settings[^"]*'skills:bot:' \|\| \?1/, 'a new bot with the name of a deleted one would get its skill switches'],
  [`${COMPONENTS}skills/SkillsPage.tsx`, null, /\bskillContext\('bot', /, SKILL_ROOT],
  [`${COMPONENTS}chat/ChatPane.tsx`, null, /\blocal\.skills\(skillContext\(kind, scope\)\)/, SKILL_ROOT],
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
  [`${CORE}config.rs`, null, /\bAGENT_ENV: &str = "ORCA_LITE_AGENT";/, ALONE],
  [`${CORE}agents.rs`, 'attempt', /\.envs\(self\.extra_env\.clone\(\)\)\s*\.env\(AGENT_ENV, "1"\)/, ALONE],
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
  [`${CORE}agents.rs`, 'start_chain', /\brecord_access\(message_id, access\)[\s\S]*\bspawn\(/, RECORD]
]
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
  requireCode(settings, /onCheckedChange=\{async \(enabled\) => \{\s*setSaving\(true\)\s*try \{\s*await call\('daemon_autostart_set', \{ enabled \}\)/, 'login changes only on toggle')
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

/** `files` maps every tracked path to its text, or to null for a binary file. */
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
    const limited = path === `${CORE}agents.rs` ? shipped(code).replace(rustFn(code, 'full_access'), '') : code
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
  checkSidecarPlatform(text, fail)
  checkSidecarStartup(files, fail)
  checkPhase7(files, text, fail)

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
  for (const [path, source] of files) {
    if (typeof source !== 'string') continue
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
  const native = new Set(/\bconst native = \[([^\]]*)\]/.exec(text(`${COMPONENTS}chat/ChatPane.tsx`))?.[1].match(/\w+/g))
  const guests = /!matches!\(kind_of\(id\), ([^)]*)\)/.exec(rustFn(agents, 'asks_natively'))?.[1].match(/(?<=Kind::)\w+/g) ?? []
  const guide = text('docs/access-modes.md')
  for (const { id, kind } of builtIn) {
    if (!arms.has(id)) fail(`${CORE}skills.rs`, `mcp_support does not say what "${id}" supports`)
    if (native.has(id) === guests.includes(kind)) fail(`${COMPONENTS}chat/ChatPane.tsx`, `disagrees with asks_natively about "${id}"`)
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
    const loose = body.replace(guarded || /\bif full \{\s*args\.extend\(full_access\(kind\)\);\s*\} else \{|\bif full => full_access\(kind\)/g, '')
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

export function trackedFiles(root = process.cwd()) {
  const paths = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 }).split('\0').filter(Boolean)
  return new Map(
    paths.map((path) => {
      if (!lstatSync(`${root}/${path}`).isFile()) return [path, null]
      const bytes = readFileSync(`${root}/${path}`)
      return [path, bytes.subarray(0, 8000).includes(0) ? null : bytes.toString('utf8')]
    })
  )
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const files = trackedFiles()
  const found = check(files)
  for (const line of found) console.error(`✗ ${line}`)
  console.log(`${files.size} tracked files checked, ${found.length} problems`)
  process.exit(found.length > 0 ? 1 : 0)
}
