import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

test('health reports the package version', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mneme-version-'))
  const server = fileURLToPath(new URL('./mcp-server.mjs', import.meta.url))
  const child = spawn(process.execPath, [server, '--transport=http', '--port=0'], {
    env: { ...process.env, TOKENMEM_DB_PATH: join(root, 'test.db') },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill()
      await once(child, 'exit')
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const base = await new Promise((resolve, reject) => {
    let logs = ''
    const timer = setTimeout(() => reject(new Error(`Server startup timed out: ${logs}`)), 20_000)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Server exited ${code}: ${logs}`)) })
    child.stderr.on('data', chunk => {
      logs += chunk
      const match = /listening on (http:\/\/127\.0\.0\.1:\d+)\/mcp/.exec(logs)
      if (match) { clearTimeout(timer); resolve(match[1]) }
    })
  })
  const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(3000) })
  assert.equal(response.status, 200)
  const health = await response.json()

  const packageJson = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
  assert.equal(health.version, packageJson.version)
  assert.ok(health.gitSha && health.bundleSha)
})
