import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import Database from 'better-sqlite3'
import {
  closeMemory, ensureSimpleExtension, getCachedLocations, getRecallTrace, initMemory,
  migrateVectorsToBlob, recallMemoriesHybrid, setLocation, storeMemoryAsync,
} from './index.mjs'
import { detectBlindspot, detectBrokenLocations } from './memory-health.mjs'

const root = mkdtempSync(join(tmpdir(), 'mneme-w08-lazy-'))
const dbPath = join(root, 'main.db')
const indexPath = fileURLToPath(new URL('./index.mjs', import.meta.url))
const serverPath = fileURLToPath(new URL('./mcp-server.mjs', import.meta.url))
const hasVec = existsSync(new URL('./lib/sqlite-vec-windows-x64/vec0.dll', import.meta.url)) && process.platform === 'win32'
const embed = http.createServer((req, res) => {
  req.resume()
  res.end(JSON.stringify({ data: [{ embedding: [1, 0, 0] }] }))
})
embed.listen(0, '127.0.0.1')
await once(embed, 'listening')
Object.assign(process.env, {
  TOKENMEM_DB_PATH: dbPath,
  TOKENMEM_CONV_DB_PATH: '',
  EMBEDDING_API_BASE_URL: `http://127.0.0.1:${embed.address().port}/v1`,
  EMBEDDING_API_KEY: 'fixture',
  EMBEDDING_MODEL: 'fixture-embedding',
  EMBEDDING_DIMENSION: '3',
  MNEME_AUTH: 'enforce',
  MNEME_HOST_TOKENS: 'cc=fixture',
})

function cli(args, options = {}) {
  const start = performance.now()
  const call = spawnSync(process.execPath, args, { env: process.env, encoding: 'utf8', timeout: 5000, ...options })
  return { ...call, ms: performance.now() - start }
}
const digest = () => createHash('sha256').update(readFileSync(dbPath)).digest('hex')
const inspect = fn => {
  const db = new Database(dbPath)
  try { return fn(db) } finally { db.close() }
}
let server
try {
  initMemory()
  setLocation({ name: '素材', aliases: ['asset/root'], path: root })
  setLocation({ name: 'broken', path: join(root, 'missing') })
  setLocation({ name: 'web', kind: 'url', path: 'https://example.test' })
  const id = await storeMemoryAsync({ content: 'observatory calibration manual', importance: 9 })
  const rows = await recallMemoriesHybrid({ query: 'observatory calibration', limit: 3 })
  assert.equal(String(rows[0].rowid), id)
  if (hasVec) {
    assert.equal(rows.recallTrace.mode, 'hybrid')
    assert.equal(getRecallTrace(rows.recallTrace.traceId).mode, 'hybrid')
  }
  closeMemory()
  const checkVersion = db => {
    assert.equal(db.pragma('user_version', { simple: true }), 14)
    assert.equal(db.prepare("SELECT COUNT(*) FROM sqlite_schema WHERE name='idx_mem_expires'").pluck().get(), 1)
  }
  inspect(checkVersion)
  inspect(db => db.exec('PRAGMA user_version=13; DROP INDEX idx_mem_expires;'))
  const before = digest()
  const probe = join(root, 'no-extension.mjs')
  writeFileSync(probe, `
    import { createRequire } from 'node:module'
    const DB = createRequire(${JSON.stringify(import.meta.url)})('better-sqlite3')
    DB.prototype.loadExtension = () => { process.exit(96) }
  `, 'utf8')
  const checks = [
    [['--get-path', 'asset/root'], root],
    [['--list-paths'], 'asset/root'],
    [['--get-by-id', id], 'observatory calibration manual'],
    [['--get-by-ids', id], 'observatory calibration manual'],
    [['--health'], 'recall_traces'],
    [['--surface-cold'], 'READ-ONLY'],
  ]
  for (const [args, expected] of checks) {
    const run = cli(['--import', pathToFileURL(probe).href, indexPath, ...args])
    assert.equal(run.status, 0, run.stderr)
    assert.ok(run.stdout.includes(expected), run.stdout)
  }
  assert.equal(digest(), before)
  assert.equal(inspect(db => db.pragma('user_version', { simple: true })), 13)
  const times = []
  for (let i = 0; i < 3; i++) {
    const run = cli([indexPath, '--get-path', 'asset/root'], { cwd: root })
    assert.equal(run.status, 0, run.stderr)
    assert.equal(run.stdout.trim(), root)
    times.push(run.ms)
  }
  console.log('node index.mjs --get-path asset/root (cold process, ms):', times.map(ms => ms.toFixed(2)).join(', '))
  initMemory()
  closeMemory()
  inspect(checkVersion)
  inspect(db => {
    ensureSimpleExtension(db)
    db.pragma('user_version = 12')
    db.prepare('UPDATE memories SET content_vector = ? WHERE rowid = ?').run('[1,0,0]', id)
  })
  initMemory()
  assert.equal(inspect(db => db.pragma('user_version', { simple: true })), 12)
  assert.equal(migrateVectorsToBlob({ skipIfComplete: true }).converted, 1)
  initMemory()
  inspect(checkVersion)
  getCachedLocations()
  const cacheSamples = []
  for (let i = 0; i < 1000; i++) {
    const start = performance.now()
    assert.equal(getCachedLocations().byKey.get('asset/root').name, '素材')
    cacheSamples.push(performance.now() - start)
  }
  cacheSamples.sort((a, b) => a - b)
  console.log(`warm location cache (1000 lookups): p95=${cacheSamples[949].toFixed(4)} ms`)
  assert.ok(cacheSamples[949] < 1)
  closeMemory()
  inspect(db => {
    const now = Date.now()
    const insert = db.prepare(`INSERT INTO recall_traces
      (trace_id,source,mode,query_hash,query_chars,requested_limit,effective_limit,candidate_limit,kept_ids,started_at,ended_at,duration_ms)
      VALUES (?, ?, ?, 'fixture', 0, 1, 1, 1, ?, ?, ?, ?)`)
    db.exec('DELETE FROM recall_traces')
    insert.run('fixture-a', 'test', 'fts', '[]', now, now + 10, 10)
    insert.run('fixture-b', 'test', 'hybrid', '[1]', now, now + 80, 80)
    insert.run('fixture-old', 'old-source', 'fts', '[]', now - 20 * 86400_000, now, 1)
    const report = detectBlindspot(db, { sourceStallMinHistory: 1 })
    assert.equal(report.telemetry_source, 'recall_traces')
    assert.equal(report.total_calls, 2)
    assert.deepEqual(report.by_mode, { fts: 1, hybrid: 1, hybrid_pct: 50 })
    assert.deepEqual(report.duration_ms, { p50: 10, p95: 80, max: 80 })
    assert.equal(report.zero_kept, 1)
    assert.equal(report.stalled_sources[0].source, 'old-source')
    db.exec("DELETE FROM recall_traces WHERE source='test'")
    assert.equal(detectBlindspot(db).instrumentation_stalled, true)
    assert.deepEqual(detectBrokenLocations(db).broken.map(row => row.name), ['broken'])
  })
  const socket = http.createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const port = socket.address().port
  await new Promise(resolve => socket.close(resolve))
  server = spawn(process.execPath, [serverPath, '--transport=http', `--port=${port}`], {
    env: process.env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true,
  })
  let stderr = ''
  server.stderr.on('data', chunk => stderr += chunk)
  const url = `http://127.0.0.1:${port}`
  const auth = { Authorization: 'Bearer fixture' }
  const call = async (path, headers = auth) => {
    const response = await fetch(url + path, { headers, signal: AbortSignal.timeout(1500) })
    const body = await response.text()
    return { status: response.status, body: body.startsWith('{') ? JSON.parse(body) : body }
  }
  let healthy = false
  const readyBy = performance.now() + 15_000
  while (performance.now() < readyBy && !healthy && server.exitCode === null) {
    try { healthy = (await call('/health')).body.pid === server.pid } catch { await delay(25) }
  }
  assert.ok(healthy, stderr)
  assert.equal((await call('/path/%E7%B4%A0%E6%9D%90')).body.location.path, root)
  assert.equal((await call('/path?q=asset%2Froot')).body.location.name, '素材')
  assert.equal((await call('/path/asset%2Froot')).body.location.name, '素材')
  assert.deepEqual(await call('/path/missing'), { status: 404, body: { ok: false, error: 'not_found' } })
  assert.equal((await call('/path/%FF')).status, 400)
  assert.equal((await call('/locations?kind=url')).body.locations.length, 1)
  assert.equal((await call('/locations', {})).status, 401)
  assert.equal((await call('/path/asset%2Froot', { ...auth, Origin: 'https://example.test' })).status, 403)
  const samples = []
  for (let i = 0; i < 20; i++) {
    const start = performance.now()
    assert.equal((await call('/path?q=asset%2Froot')).status, 200)
    samples.push(performance.now() - start)
  }
  samples.sort((a, b) => a - b)
  console.log(`GET /path?q=asset%2Froot (20 warm round trips): p50=${samples[9].toFixed(2)} ms p95=${samples[18].toFixed(2)} ms max=${samples[19].toFixed(2)} ms`)
  const changed = cli(['--import', pathToFileURL(probe).href, indexPath, '--set-path', '素材', join(root, 'changed'), '--force'])
  assert.equal(changed.status, 0, changed.stderr)
  assert.equal((await call('/path?q=asset%2Froot')).body.location.path, join(root, 'changed'))
  const deleted = cli(['--import', pathToFileURL(probe).href, indexPath, '--delete-path', '素材'])
  assert.equal(deleted.status, 0, deleted.stderr)
  assert.equal((await call('/path?q=asset%2Froot')).status, 404)
  const response = await fetch(url + '/recall', {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: 'observatory calibration', require_vec: hasVec }),
  })
  assert.equal(response.status, 200)
  const hits = await response.json()
  assert.equal(String(hits.hits[0].id), id)
  if (hasVec) {
    assert.equal(getRecallTrace(hits.trace_id).mode, 'hybrid')
    assert.equal(typeof hits.hits[0].vec_distance, 'number')
    console.log('mock embedding: direct hybrid and POST /recall both persisted mode=hybrid')
  }
  assert.doesNotMatch(stderr, /no such table: recall_log/)
  assert.ok(samples[18] < 5, 'warm HTTP /path p95 exceeded 5 ms')
  assert.ok(times.every(ms => ms < 100), 'cold --get-path exceeded 100 ms')
} finally {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, 'exit')
    if (server.connected) server.send({ type: 'shutdown' })
    else server.kill()
    await exited
  }
  closeMemory()
  embed.closeAllConnections()
  await new Promise(resolve => embed.close(resolve))
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}
