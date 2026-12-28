import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'

let requests = 0
const server = createServer((_, response) => {
  requests++
  response.end(JSON.stringify({
    tag_name: 'v8.1.2', body: 'fixture', assets: [{
      name: 'windows-x64.zip',
      browser_download_url: 'https://github.com/example/example/releases/download/v8/windows-x64.zip'
    }]
  }))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const url = 'http://127.0.0.1:' + server.address().port
  const { stdout } = await promisify(execFile)(process.argv[2], ['update', 'check', '--endpoint', url], { timeout: 30000 })
  const { result } = JSON.parse(stdout)
  assert.equal(requests, 1)
  assert.equal(result.latestVersion, '8.1.2')
  assert.equal(result.updateAvailable, true)
  assert.equal(result.notes, 'fixture')
  if (process.platform === 'win32') assert.match(result.downloadUrl, /windows-x64.zip$/)
} finally {
  server.close()
}
