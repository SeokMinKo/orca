import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { test } = process.env.VITEST ? await import('vitest') : createRequire(import.meta.url)('node:test')
const unixTest = process.platform === 'win32' ? test.skip : test

unixTest('Apple incomplete signing stops before build', () => {
  for (const env of [{ ORCA_REQUIRE_SIGNED:'1' }, { APPLE_ID:'test' }, { APPLE_SIGNING_IDENTITY:'test' }]) {
    const result = spawnSync('/bin/bash',['scripts/build-release-app.sh'],{env:{PATH:'/usr/bin:/bin', ...env}, encoding:'utf8'})
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr,/APPLE_NOTARY_PROFILE/)
  }
})
test('Windows release verifies signatures and runs the packaged CLI', () => {
  const ps = readFileSync('scripts/build-release-windows.ps1','utf8')
  assert.match(ps,/ORCA_REQUIRE_SIGNED/)
  assert.match(ps,/'verify', '\/pa'/)
  const workflow = readFileSync('.github/workflows/build-windows.yml','utf8')
  assert.match(workflow,/windows-smoke\.ps1/)
})

unixTest('workflow YAML gates upload on signatures and smoke', () => {
  const parsed = spawnSync('ruby', ['-ryaml','-rjson','-e','puts JSON.generate(YAML.load_file(ARGV[0]))','.github/workflows/build-windows.yml'], { encoding:'utf8' })
  assert.equal(parsed.status, 0, parsed.stderr)
  const job = JSON.parse(parsed.stdout).jobs.windows
  assert.equal(job['runs-on'], 'windows-latest')
  const build = job.steps.findIndex(s => s.env?.WINDOWS_CERT_PFX_BASE64)
  assert.ok(build > 0)
  for (const key of ['WINDOWS_CERT_PFX_BASE64','WINDOWS_CERT_PASSWORD','WINDOWS_TIMESTAMP_URL']) {
    assert.equal(job.steps[build].env[key], '${{ secrets.' + key + ' }}')
  }
  assert.equal(job.steps[build+1].run, 'scripts/windows-smoke.ps1')
  assert.match(job.steps[build+2].uses, /^actions\/upload-artifact@/)
  assert.ok(job.steps.every(s => !s['continue-on-error']))
})

test('signatures survive bundling and incomplete retries cannot publish', () => {
  const ps = readFileSync('scripts/build-release-windows.ps1', 'utf8')
  assert.match(ps, /'bundle', '--no-binary-patching'/)
  assert.match(ps, /Sign-Program \$installers\[0\]\.FullName/)
  assert.doesNotMatch(ps, /\$Arguments -join/)
  const mac = readFileSync('scripts/build-release-app.sh','utf8')
  assert.match(mac, /--options runtime --timestamp/)
  assert.match(mac, /notarytool submit[\s\S]*--wait[\s\S]*== Accepted[\s\S]*stapler staple[\s\S]*spctl --assess/)
})

unixTest('a failed signer or notary aborts the real release script', () => {
  const root = mkdtempSync(join(tmpdir(), 'sign-test-'))
  try {
    const bin = join(root, 'release/bundle/macos/OrcaLite.app/Contents/MacOS')
    mkdirSync(bin, { recursive: true })
    const script = (name, code) => writeFileSync(join(root, name), '#!/bin/bash\n' + code + '\n', { mode: 0o700 })
    script('release/bundle/macos/OrcaLite.app/Contents/MacOS/OrcaLite', 'exit 0')
    for (const name of ['cargo','swift','npm','install','strip','ditto','spctl']) script(name, 'exit 0')
    script('codesign', 'if [[ $FAIL == codesign ]]; then exit 37; fi')
    script('xcrun', 'if [[ $FAIL == notarytool && $1 == notarytool ]]; then exit 38; fi')
    for (const [FAIL, expected] of [['codesign',37],['notarytool',38]]) {
      const result = spawnSync('/bin/bash', ['scripts/build-release-app.sh'], {
        env: { PATH: root + ':/usr/bin:/bin', TMPDIR: root, CARGO_TARGET_DIR: root, FAIL,
          APPLE_SIGNING_IDENTITY: 'fixture', APPLE_NOTARY_PROFILE: 'test' }, encoding: 'utf8'
      })
      assert.equal(result.status, expected, result.stderr)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('installer and portable CLI must match before running smoke', () => {
  const smoke = readFileSync('scripts/windows-smoke.ps1','utf8')
  assert.match(smoke, /7z\.exe x[\s\S]*Get-FileHash[\s\S]*NSIS payload mismatch/)
  assert.match(smoke, /child\.pid[\s\S]*cancel-run[\s\S]*Surviving Job Object member/)
  assert.match(smoke, /daemon\.token[\s\S]*Accepted incorrect token/)
  for (const op of ['terminal','worktree','agent','automations','search','computer','autostart']) {
    assert.ok(smoke.includes("'" + op + "'"))
  }
})

test('the Windows smoke test covers every program that is shipped, after the signing check', () => {
  const json = (path) => JSON.parse(readFileSync(path, 'utf8'))
  const smoke = readFileSync('scripts/windows-smoke.ps1', 'utf8')
  const release = readFileSync('scripts/build-release-windows.ps1', 'utf8')
  const list = /foreach \(\$name in ([^)]*)\) \{\s*\$item =/.exec(smoke)[1]
  const checked = [...list.matchAll(/'([^']+)'/g)].map(([, name]) => name)
  const { resources } = json('src-tauri/tauri.windows.conf.json').bundle
  const shipped = [json('src-tauri/tauri.conf.json').mainBinaryName + '.exe', ...Object.values(resources).filter((to) => !to.endsWith('/'))]
  assert.deepEqual(checked.sort(), shipped.sort())
  for (const name of shipped) assert.ok(release.includes(`'${name}'`), name)
  const workflow = readFileSync('.github/workflows/build-windows.yml', 'utf8')
  const order = ['cargo test --locked', 'windows-signing-test.ps1', 'WINDOWS_CERT_PFX_BASE64: ', 'windows-smoke.ps1', 'upload-artifact@'].map((step) => workflow.indexOf(step))
  assert.ok(order.every((at, i) => at > (order[i - 1] ?? 0)), String(order))
})
