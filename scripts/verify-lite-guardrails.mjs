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
  'ipc.localhost', '127.0.0.1', 'tauri.localhost', 'www.w3.org', 'schema.tauri.app', 'ui.shadcn.com', 'github.com', 'scripts.sil.org', 'ryanlmcintyre.com'
])
const LOCK_SOURCES = {
  'package-lock.json': [/"resolved": "([^"]+)"/g, 'https://registry.npmjs.org/'],
  'Cargo.lock': [/^source = "([^"]+)"/gm, 'registry+https://github.com/rust-lang/crates.io-index']
}

const CAPABILITIES = [
  'core:event:allow-listen', 'core:event:allow-unlisten', 'core:window:allow-start-dragging', 'core:window:allow-internal-toggle-maximize'
]
const WINDOWS = ['main', 'sidecar']
/** Each one was a real defect or a promise the app makes; see the message. */
const BANNED_CODE = [
  [/^src\/renderer\/src\/(?!components\/skills\/)/, /\blocal\s*\.\s*inspect\s*\(/, 'never invoke the inspector outside the explicit tools view'],
  [/^(crates\/orca-lite-daemon\/|crates\/orca-lite-core\/src\/(?!skills\.rs$)|src-tauri\/src\/(?!commands\.rs$)|src\/renderer\/(?!src\/lib\/local\.ts$))/, /\bmcp_http\s*::|\binspect_mcp_server\s*\(|\b(?:invoke|call)(?:<[^>]+>)?\(\s*['"]inspect_mcp_server['"]/, 'never start the MCP inspector in a background loop'],
  [/^(src-tauri|crates\/[^/]+|native\/[^/]+)\/src\//, /\bcmd(?:\.exe)?\b[\s\S]{0,60}?\/c\b[\s\S]{0,60}?\bstart\b/i, 'cmd reads an address as commands; open links with ShellExecuteW'],
  [/^scripts\/.*\.ps1$/, /['"](?:npm|npx)(?:\.ps1)?['"]/, "the PowerShell wrapper of npm parses the caller's source again to find the arguments; call npm.cmd or npx.cmd"],
  [/\.css$/, /--app-layout-modal-blur/, 'an inherited custom property left the window blurred after a dialog closed; use the plain rule'],
  [/^(src-tauri|crates\/[^/]+|native\/(?:orca-terminal-host|orca-sidecar))\/src\//, /"-D"|"--delete", "--force"/, 'force-deleting a branch drops unmerged commits; use -d'],
  [/^(src-tauri|crates\/[^/]+|native\/(?:orca-terminal-host|orca-sidecar))\/src\//, /dangerously|bypassPermissions|yolo|danger-full-access|--mode(?:=|["']\s*,\s*["'])auto\b/i, "never switch off an agent's own permission checks"],
  [/^(src-tauri|crates\/[^/]+|native\/(?:orca-terminal-host|orca-sidecar))\/src\//, /RegexBuilder::new\((?![\s\S]{0,200}multi_line\(true\))/, 'without multi_line, ^ and $ miss every line but the first'],
  [/^(?!crates\/orca-lite-core\/src\/platform_(?:unix|windows)\.rs$)(?:crates|src-tauri)\/.*\.rs$/, /(?<!\bplatform::)\bcanonicalize\b/, 'on Windows the plain call gives \\\\?\\C:\\x, which matches no other path; use orca_lite_core::platform::canonicalize'],
  [/^src\/renderer\/src\/(?:App\.tsx|components\/(?!ui\/))/, /\bmetaKey\b|⌘|this Mac\b|\bFinder\b/, 'other systems have other keys and names; ask lib/keyboard/shortcut-platform'],
  [/^src\/renderer\/src\/components\/git\/Review\.tsx$/, /\bmode\s*:\s*(['"])\s*read\s*\1/, 'use the selected review chat mode'],
  [/^src\/renderer\//, /<iframe(?![^>]*\bsandbox="")/, 'a sidecar page runs nothing; keep its sandbox empty'],
  [/^src\/renderer\//, /\bMap\.groupBy|Object\.groupBy/, 'missing before Safari 17.4; macOS 13 has 16'],
  [/^src\/renderer\//, /\bfetch\s*\(|XMLHttpRequest|WebSocket\s*\(|sendBeacon|EventSource\s*\(/, 'the page never talks to a network'],
  [/^(?!crates\/orca-lite-core\/src\/mcp_http\.rs$)(src-tauri|crates\/[^/]+|native\/(?:orca-terminal-host|orca-sidecar))\/src\//, /\breqwest|\bhyper::|\bureq\b|TcpStream|TcpListener|UdpSocket/, 'the core never talks to a network'],
  [/^crates\/orca-lite-daemon\//, /\bumask\(/, "the mask belongs to the whole process, so two threads changing it leave it wrong; give each file its mode"],
  [/^native\/computer-use-macos\//, /stablyai|github\.electron|isElectronSidecar|isBunSidecar/i, 'the helper trusts only the programs of this app']
]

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
        if (host.includes('.') && !ALLOWED_HOSTS.has(host.toLowerCase()) && !/^(example\.(com|org)|.*\.example)$/.test(host)) {
          fail(path, `names the external host ${host}`)
        }
      }
    }
    // Exempt only the single-path glob fallback (multiline changes its semantics).
    const code = path === 'native/orca-sidecar/src/filter.rs'
      ? text.replace(/RegexBuilder::new\(pattern\)\s*\.case_insensitive\(case_insensitive\)\s*\.build\(\)/, '')
      : text
    for (const [where, pattern, why] of BANNED_CODE) {
      if (where.test(path) && pattern.test(code)) fail(path, why)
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
    if (!/default-src 'self'/.test(csp) || !/script-src 'self';/.test(csp) || !/frame-src 'none'/.test(csp) || /https:|\*|unsafe-eval/.test(csp)) {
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
