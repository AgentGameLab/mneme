import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import Database from 'better-sqlite3'
import { closeMemory, embedMissingVectors, initMemory, storeMemory } from './index.mjs'
import * as mnemeEnv from './mneme-env.mjs'
import { encodeVector } from './vector-codec.mjs'

function withWorkspace(run) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'mneme-startup-hotfix-'))
    try { await run(root) } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    }
  }
}

function fixtureEnv(root, baseUrl) {
  return {
    MNEME_LOAD_ENV_FILE: '0',
    TOKENMEM_DB_PATH: join(root, 'main.db'),
    TOKENMEM_CONV_DB_PATH: join(root, 'conv.db'),
    MNEME_EMBED_CACHE_PATH: join(root, 'embed-cache.db'),
    MNEME_KOS_LOCAL_DB_PATH: join(root, 'kos-local.db'),
    EMBEDDING_BASE_URL: baseUrl,
    EMBEDDING_API_KEY: '',
    EMBEDDING_MODEL: 'fixture-embedding',
    EMBEDDING_DIMENSION: '3',
  }
}

async function withMemory(env, run) {
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  try {
    initMemory()
    return await run()
  } finally {
    closeMemory()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('env loading falls back to the guarded logical repo path through a junction', withWorkspace(root => {
  const canonical = join(root, 'canonical', 'repo')
  const logical = join(root, 'logical', 'repo')
  const unrelated = join(root, 'logical', 'unrelated')
  mkdirSync(join(canonical, 'scripts'), { recursive: true })
  mkdirSync(unrelated, { recursive: true })
  writeFileSync(join(canonical, 'mcp-server.mjs'), '')
  symlinkSync(canonical, logical, process.platform === 'win32' ? 'junction' : 'dir')
  const logicalEnv = join(root, 'logical', '.env.local')
  const canonicalEnv = join(root, 'canonical', '.env.local')
  writeFileSync(logicalEnv, 'MNEME_TEST_MARKER=logical\n', 'utf8')
  const opts = { moduleUrl: pathToFileURL(join(canonical, 'mneme-env.mjs')), argv1: '', cwd: unrelated }

  for (const route of [
    { argv1: join(logical, 'mcp-server.mjs') },
    { argv1: join(logical, 'scripts', 'start-mneme-http.mjs') },
    { cwd: logical },
    { cwd: join(logical, 'scripts') },
  ]) {
    const env = {}
    assert.equal(mnemeEnv.resolveMnemeEnvPath(env, { ...opts, ...route }), logicalEnv)
    mnemeEnv.loadMnemeEnv(env, { ...opts, ...route })
    assert.equal(env.MNEME_TEST_MARKER, 'logical')
  }

  assert.equal(mnemeEnv.resolveMnemeEnvPath({}, opts), canonicalEnv)
  const unrelatedEnv = {}
  mnemeEnv.loadMnemeEnv(unrelatedEnv, opts)
  assert.deepEqual(unrelatedEnv, {})

  const explicitPath = join(root, 'explicit.env')
  const explicit = { MNEME_ENV_FILE: explicitPath }
  assert.equal(mnemeEnv.resolveMnemeEnvPath(explicit, { ...opts, cwd: logical }), explicitPath)
  mnemeEnv.loadMnemeEnv(explicit, { ...opts, cwd: logical })
  assert.equal(explicit.MNEME_TEST_MARKER, undefined)
  writeFileSync(explicitPath, 'MNEME_TEST_MARKER=explicit\n', 'utf8')
  mnemeEnv.loadMnemeEnv(explicit, { ...opts, cwd: logical })
  assert.equal(explicit.MNEME_TEST_MARKER, 'explicit')

  writeFileSync(canonicalEnv, 'MNEME_TEST_MARKER=canonical\n', 'utf8')
  assert.equal(mnemeEnv.resolveMnemeEnvPath({}, { ...opts, cwd: logical }), canonicalEnv)
}))

test('the missing-vector index is created only by backfill and chosen by the query planner', withWorkspace(async root => {
  const env = fixtureEnv(root, 'http://127.0.0.1:1')
  await withMemory(env, async () => {
    const db = new Database(env.TOKENMEM_DB_PATH, { readonly: true })
    try {
      const hasIndex = () => db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_mem_missing_vec'").get()
      assert.equal(hasIndex(), undefined)
      assert.deepEqual(await embedMissingVectors(), { scanned: 0, embedded: 0, failed: 0 })
      assert.ok(hasIndex())
      const plan = db.prepare(`
        EXPLAIN QUERY PLAN SELECT rowid, content FROM memories
        WHERE deleted_at IS NULL AND (content_vector IS NULL OR content_vector = '')
        ORDER BY importance DESC, created_at DESC LIMIT ?
      `).all(500).map(row => row.detail).join('\n')
      assert.match(plan, /idx_mem_missing_vec/)
      assert.doesNotMatch(plan, /idx_mem_importance/)
    } finally { db.close() }
  })
}))

async function waitForHttpUrl(child, closed) {
  let logs = ''
  let timer
  let onData
  try {
    return await Promise.race([
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out waiting for MCP HTTP listener')), 20_000)
        onData = chunk => {
          logs += chunk
          const match = logs.match(/listening on (http:\/\/127\.0\.0\.1:\d+)\/mcp/)
          if (match) resolve(match[1])
        }
        child.stderr.on('data', onData)
      }),
      closed.then(([code]) => { throw new Error(`MCP exited before listening: ${code}`) }),
    ])
  } finally {
    clearTimeout(timer)
    child.stderr.off('data', onData)
    child.stderr.resume()
  }
}

test('HTTP supervisor loads the logical junction env from an unrelated cwd', { timeout: 30_000 }, async (t) => {
  const canonicalRepo = fileURLToPath(new URL('.', import.meta.url))
  if (existsSync(join(canonicalRepo, '..', '.env.local'))) {
    t.skip('canonical parent already contains .env.local')
    return
  }
  const root = mkdtempSync(join(tmpdir(), 'mneme-startup-hotfix-'))
  const logical = join(root, 'logical')
  const logicalRepo = join(logical, 'repo')
  const unrelated = join(root, 'unrelated')
  const dbDir = join(root, 'db')
  let linked = false
  try {
    for (const dir of [logical, unrelated, dbDir]) mkdirSync(dir)
    writeFileSync(join(logical, '.env.local'), [
      'EMBEDDING_BASE_URL=http://127.0.0.1:1',
      'EMBEDDING_MODEL=fixture-embedding',
      'EMBEDDING_DIMENSION=3',
      `MNEME_EMBED_CACHE_PATH=${join(dbDir, 'embed-cache.db')}`,
      `MNEME_KOS_LOCAL_DB_PATH=${join(dbDir, 'kos-local.db')}`,
      'MNEME_AUTH=off',
      'MNEME_STARTUP_EMBED_BACKFILL=0',
    ].join('\n'), 'utf8')

    const socket = http.createServer()
    socket.listen(0, '127.0.0.1')
    await once(socket, 'listening')
    const port = socket.address().port
    await new Promise(resolve => socket.close(resolve))

    symlinkSync(canonicalRepo, logicalRepo, process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
    const child = spawn(process.execPath, [join(logicalRepo, 'scripts', 'start-mneme-http.mjs'),
      '--port', String(port), '--db-path', join(dbDir, 'main.db')], {
      cwd: unrelated,
      env: { SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    const closed = once(child, 'close')
    try {
      const url = await waitForHttpUrl(child, closed)
      const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(3000) })
      assert.equal(response.status, 200)
      const health = await response.json()
      assert.equal(health.ok, true)
      assert.equal(health.embeddingConfig.configured, true)
    } finally {
      if (child.connected) child.send({ type: 'shutdown' })
      assert.deepEqual(await closed, [0, null])
    }
  } finally {
    // Only remove the fixture tree after the link is gone.
    if (linked) {
      if (process.platform === 'win32') rmdirSync(logicalRepo)
      else unlinkSync(logicalRepo)
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('HTTP health responds before deferred startup backfill persists a vector', { timeout: 30_000 }, withWorkspace(async root => {
  const vector = [1, 0, 0]
  let embedCalls = 0
  const embedder = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/embeddings') {
      res.writeHead(404).end()
      return
    }
    embedCalls++
    req.resume()
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ data: [{ embedding: vector }] }))
  })
  embedder.listen(0, '127.0.0.1')
  let child
  let closed
  try {
    await once(embedder, 'listening')
    const env = fixtureEnv(root, `http://127.0.0.1:${embedder.address().port}`)
    const content = 'An unembedded startup backfill fixture.'
    await withMemory(env, () => storeMemory({ content, importance: 6 }))
    const db = new Database(env.TOKENMEM_DB_PATH, { readonly: true })
    try {
      const readVector = () => db.prepare('SELECT content_vector FROM memories WHERE content = ?').get(content)?.content_vector
      assert.equal(readVector(), null)
      const serverPath = fileURLToPath(new URL('./mcp-server.mjs', import.meta.url))
      child = spawn(process.execPath, [serverPath, '--transport=http', '--port=0'], {
        env: { ...process.env, ...env, MNEME_STARTUP_EMBED_BACKFILL: '1', MNEME_STARTUP_EMBED_BACKFILL_DELAY_MS: '1500' },
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      })
      closed = once(child, 'close')
      const url = await waitForHttpUrl(child, closed)
      const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(3000) })
      assert.equal(response.status, 200)
      assert.equal((await response.json()).embeddingConfig.configured, true)
      assert.equal(embedCalls, 0)

      const deadline = Date.now() + 8000
      while (!readVector() && Date.now() < deadline) await sleep(25)
      assert.ok(embedCalls >= 1, 'deferred backfill did not reach /embeddings')
      assert.deepEqual(readVector(), encodeVector(vector))
    } finally { db.close() }
  } finally {
    if (child?.connected) child.send({ type: 'shutdown' })
    else child?.kill()
    await closed?.catch(() => {})
    embedder.closeAllConnections()
    await new Promise(resolve => embedder.close(resolve))
  }
}))
