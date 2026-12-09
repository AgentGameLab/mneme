import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { closeMemory, getLocation, initMemory, setLocation, storeMemory } from './index.mjs'

const root = mkdtempSync(join(tmpdir(), 'mneme-w08-start-'))
const missing = join(root, 'delayed')
const starter = fileURLToPath(new URL('./scripts/start-mneme-http.mjs', import.meta.url))
const promptHook = fileURLToPath(new URL('./hooks/prompt-recall.mjs', import.meta.url))
const repair = fileURLToPath(new URL('./scripts/repair-locations.mjs', import.meta.url))
const indexPath = fileURLToPath(new URL('./index.mjs', import.meta.url))
const db = join(root, 'main.db')
const warn = join(root, 'logs', 'hook-warn.jsonl')
const stateDir = join(root, 'state')
Object.assign(process.env, {
  TOKENMEM_DB_PATH: db, TOKENMEM_CONV_DB_PATH: '', EMBEDDING_API_KEY: '',
  MNEME_STATE_DIR: stateDir, MNEME_WARN_LOG_PATH: warn,
  MNEME_HTTP_URL: '', MNEME_HOST_TOKEN: 'fixture-redaction',
})

async function availablePort() {
  const handle = http.createServer()
  handle.listen(0, '127.0.0.1')
  await once(handle, 'listening')
  const port = handle.address().port
  await new Promise(resolve => handle.close(resolve))
  return port
}
function call(args, options = {}) {
  const start = performance.now()
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', env: process.env, timeout: 8000, ...options })
  return { ...result, ms: performance.now() - start }
}

let supervisor
try {
  const port = await availablePort()
  const started = performance.now()
  supervisor = spawn(process.execPath, [starter, '--port', String(port), '--db-path', join(missing, 'main.db'),
    '--wait-timeout-ms', '5000', '--health-timeout-ms', '15000'], {
    env: process.env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true,
  })
  let stderr = ''
  supervisor.stderr.on('data', chunk => stderr += chunk)
  await delay(250)
  assert.equal(supervisor.exitCode, null)
  assert.doesNotMatch(stderr, /healthy on port/)
  mkdirSync(missing)
  const deadline = performance.now() + 16_000
  while (performance.now() < deadline && !/healthy on port/.test(stderr) && supervisor.exitCode === null) await delay(25)
  assert.match(stderr, /healthy on port/)
  const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).ok, true)
  const readinessMs = performance.now() - started
  const exit = once(supervisor, 'exit')
  if (process.platform === 'win32') supervisor.send({ type: 'shutdown' })
  else supervisor.kill('SIGTERM')
  assert.deepEqual(await exit, [0, null])
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) }))
  console.log(`supervisor: directory appeared after 250 ms, /health 200 in ${readinessMs.toFixed(2)} ms, graceful exit=0`)

  const envDirectory = join(root, 'env-configured')
  const envDb = join(envDirectory, 'main.db')
  const envFile = join(root, '.env.local')
  writeFileSync(envFile, `TOKENMEM_DB_PATH=${envDb}\n`, 'utf8')
  const stagedDirectory = join(root, 'env-fixture')
  mkdirSync(stagedDirectory)
  process.env.TOKENMEM_DB_PATH = join(stagedDirectory, 'main.db')
  try {
    initMemory()
    assert.ok(storeMemory({ content: 'heliotrope database fixture marker', importance: 9 }))
  } finally {
    closeMemory()
    process.env.TOKENMEM_DB_PATH = db
  }
  const env = { ...process.env, MNEME_ENV_FILE: envFile, MNEME_AUTH: 'off' }
  delete env.TOKENMEM_DB_PATH
  stderr = ''
  supervisor = spawn(process.execPath, [starter, '--port', String(port), '--wait-timeout-ms', '5000'], {
    env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true,
  })
  supervisor.stderr.on('data', chunk => stderr += chunk)
  await delay(250)
  assert.equal(supervisor.exitCode, null, stderr)
  assert.doesNotMatch(stderr, /healthy on port/)
  renameSync(stagedDirectory, envDirectory)
  const envDeadline = performance.now() + 16_000
  while (performance.now() < envDeadline && !/healthy on port/.test(stderr) && supervisor.exitCode === null) await delay(25)
  assert.match(stderr, /healthy on port/)
  const recalled = await fetch(`http://127.0.0.1:${port}/recall`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: 'heliotrope database fixture marker' }), signal: AbortSignal.timeout(2000),
  })
  assert.equal(recalled.status, 200, stderr)
  assert.match(JSON.stringify((await recalled.json()).hits), /heliotrope database fixture marker/)
  const envExit = once(supervisor, 'exit')
  supervisor.send({ type: 'shutdown' })
  assert.deepEqual(await envExit, [0, null])
  console.log('B1: supervisor waited for the env-file DB directory and /recall served its seeded row')

  const absent = call([starter, '--port', String(port), '--db-path', join(root, 'never', 'main.db'),
    '--wait-timeout-ms', '130'])
  assert.equal(absent.status, 1, absent.stderr)
  assert.match(absent.stderr, /DB directory did not become ready/)
  console.log(`negative A, missing directory (--wait-timeout-ms 130): exit=${absent.status} elapsed=${absent.ms.toFixed(2)} ms`)

  initMemory()
  storeMemory({ content: 'omega calibration runbook lives at OMEGA_URL with OMEGA_TOKEN',
    importance: 9, memoryLevel: 'meta_knowledge', memoryType: 'long_term' })
  setLocation({ name: 'fixture', path: join(root, 'does-not-exist'), aliases: ['example'], notes: 'keep' })
  closeMemory()
  process.env.MNEME_HTTP_URL = `http://127.0.0.1:${port}/recall?secret=fixture-query-redaction`
  const lockName = '.mneme-prompt-recall-http_fallback.lock'
  const staleLock = join(stateDir, lockName)
  mkdirSync(stateDir)
  writeFileSync(staleLock, '', { flag: 'wx' })
  const staleTime = new Date(Date.now() - 60_000)
  utimesSync(staleLock, staleTime, staleTime)

  const recall = (sessionId, dir = stateDir) => call([promptHook], {
    input: JSON.stringify({ session_id: sessionId, prompt: 'omega calibration 的 token 和端口 配置在哪' }),
    env: { ...process.env, MNEME_STATE_DIR: dir },
  })
  const results = []
  for (const sessionId of ['fallback-first', 'fallback-second']) {
    const fallback = recall(sessionId)
    assert.equal(fallback.status, 0, fallback.stderr)
    console.log(`hook process ${sessionId}: ${fallback.ms.toFixed(2)} ms, exit=${fallback.status}, stdout=${fallback.stdout.length} chars`)
    assert.match(fallback.stdout, /OMEGA_URL/, fallback.stderr)
    assert.equal(existsSync(staleLock), false, 'stale warning lock should be reclaimed and cleaned up')
    results.push(fallback.ms)
  }
  const warnings = readFileSync(warn, 'utf8')
  const records = warnings.trim().split('\n').map(line => JSON.parse(line))
  console.log(`negative B, node hooks/prompt-recall.mjs at refused port: ${results.map(ms => ms.toFixed(2)).join(', ')} ms, ${records.length} warn line for 2 recalls`)
  assert.equal(records.length, 1)
  assert.equal(records[0].hook, 'mneme-prompt-recall')
  assert.equal(records[0].reason, 'http_fallback')
  assert.equal(records[0].err, 'ECONNREFUSED')
  assert.equal(records[0].sessionId, 'fallback-first')
  assert.doesNotMatch(warnings, /fixture-redaction|fixture-query-redaction|Authorization/)

  const liveStateDir = join(root, 'live-state')
  const liveLock = join(liveStateDir, lockName)
  mkdirSync(liveStateDir)
  writeFileSync(liveLock, 'live owner', { flag: 'wx' })
  const live = recall('fallback-live-lock', liveStateDir)
  assert.equal(live.status, 0, live.stderr)
  assert.match(live.stdout, /OMEGA_URL/, live.stderr)
  assert.equal(readFileSync(liveLock, 'utf8'), 'live owner')
  assert.equal(readFileSync(warn, 'utf8'), warnings)
  console.log('fallback warning locks: stale lock reclaimed and cleaned up, fresh lock preserved')

  const map = join(root, 'repair.json')
  writeFileSync(map, JSON.stringify({ fixture: root }), 'utf8')
  const invoke = (...args) => {
    const result = call([repair, '--db', db, ...args])
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  assert.equal(invoke('--audit').broken_count, 1)
  assert.equal(invoke('--dry-run', '--map', map).changes.length, 1)
  assert.equal(invoke('--audit').broken_count, 1)
  const invalid = call([repair, '--db', db, '--apply', '--set', `fixture=${join(root, 'invalid')}`])
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /target does not exist/)
  assert.equal(invoke('--apply', '--map', map).changes.length, 1)
  assert.equal(invoke('--apply', '--map', map).unchanged, 1)
  assert.equal(invoke('--audit').broken_count, 0)
  const location = getLocation('example')
  assert.equal(location.path, root)
  assert.equal(location.notes, 'keep')
  console.log('repair-locations --audit/--dry-run/--apply: broken 1 -> 0, rejected missing destination, repeat unchanged')
  const compact = call([indexPath, '--store-compact-summary', '--platform', 'codex'], {
    env: { ...process.env, TOKENMEM_COMPACT_SESSION: 'w08-codex',
      TOKENMEM_COMPACT_SUMMARY: 'A compact summary written by the Codex transport with enough content for ingestion.' },
  })
  assert.equal(compact.status, 0, compact.stderr)
  const raw = new Database(db, { readonly: true })
  try {
    assert.equal(raw.prepare('SELECT source_platform FROM memories WHERE source_id = ?').pluck().get('w08-codex'), 'codex')
  } finally { raw.close() }
  assert.ok(results.every(ms => ms < 1000), 'refused-port hook fallback exceeded 1000 ms')
} finally {
  if (supervisor && supervisor.exitCode === null && supervisor.signalCode === null) {
    const exited = once(supervisor, 'exit')
    if (supervisor.connected) supervisor.send({ type: 'shutdown' })
    else supervisor.kill()
    await exited
  }
  closeMemory()
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}
