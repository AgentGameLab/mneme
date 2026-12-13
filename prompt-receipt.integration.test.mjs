import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { ensureSimpleExtension } from './index.mjs'
import { DAEMON_ENV_MARKERS } from './lib/personal-federation.mjs'

const serverPath = fileURLToPath(new URL('./mcp-server.mjs', import.meta.url))
const hookPath = fileURLToPath(new URL('./hooks/prompt-recall.mjs', import.meta.url))
const query = 'service port settings'

function fixture(root) {
  const env = {
    ...process.env, HOME: root, USERPROFILE: root, MNEME_STATE_DIR: root,
    TOKENMEM_DB_PATH: join(root, 'test.db'), MNEME_DB_PATH: join(root, 'test.db'),
    TOKENMEM_CONV_DB_PATH: join(root, 'conversations.db'),
    MNEME_EMBED_CACHE_PATH: join(root, 'cache.db'), MNEME_KOS_LOCAL_DB_PATH: join(root, 'team.db'),
    MNEME_AUTH: 'enforce', MNEME_HOST_TOKENS: 'owner=fixture-a,worker=fixture-b',
    MNEME_HOST_TOKEN: 'fixture-a', MNEME_LOAD_ENV_FILE: '0', MNEME_DAEMON_HOSTS: '',
    MNEME_TIMEOUT_MS: '6000', MNEME_HTTP_TIMEOUT_MS: '3000',
    MNEME_HTTP_URL: '', MNEME_INDEX_PATH: '', MNEME_MIN_IMPORTANCE: '6',
    MNEME_LEVEL: 'semi_abstract', MNEME_LIMIT: '5', MNEME_WARN_LOG_PATH: join(root, 'warn.jsonl'),
    EMBEDDING_API_BASE_URL: '', EMBEDDING_API_KEY: '', ENTITY_LLM_API_KEY: '',
  }
  for (const key of [...DAEMON_ENV_MARKERS, 'MNEME_NAMESPACE', 'XQQ_MEMORY_NAMESPACE',
    'MNEME_CHANNEL_CONTEXT', 'XQQ_CHANNEL_CONTEXT', 'MNEME_CALLER_ROLE', 'XQQ_CALLER_ROLE']) delete env[key]
  return env
}

async function hook(env, session = 'test', prompt = query) {
  const child = spawn(process.execPath, [hookPath, '--skip-prefix=[auto]'], { env, timeout: 10000, windowsHide: true })
  let data = '', errors = ''
  child.stdout.setEncoding('utf8').on('data', chunk => data += chunk)
  child.stderr.on('data', chunk => errors += chunk)
  child.stdin.end(JSON.stringify({ session_id: session, prompt }))
  const [code] = await once(child, 'close')
  assert.equal(code, 0, errors)
  return [...data.matchAll(/\[id:(\d+) /g)].map(m => Number(m[1]))
}

test('prompt receipts are opt-in, scoped and single-use across real HTTP and CLI hooks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mneme-display-'))
  const env = fixture(root)
  const child = spawn(process.execPath, [serverPath, '--transport=http', '--port=0'], {
    env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
  })
  const closed = once(child, 'close')
  let db
  try {
    const base = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('HTTP server startup timed out')), 10000)
      child.on('close', code => { clearTimeout(timer); reject(Error('Server exited ' + code)) })
      let logs = ''
      child.stderr.on('data', chunk => {
        logs += chunk
        const url = logs.match(/listening on (http:\/\/127\.0\.0\.1:\d+)\/mcp/)
        if (url) { clearTimeout(timer); resolve(url[1]) }
      })
    })
    db = new Database(env.TOKENMEM_DB_PATH)
    ensureSimpleExtension(db)
    const insert = db.prepare("INSERT INTO memories(content,importance,memory_type) VALUES(?,8,'long_term')")
    for (const key of ['alpha', 'beta', 'gamma', 'delta']) insert.run(query + ' ' + key)
    const counts = () => db.prepare('SELECT access_count FROM memories ORDER BY rowid').pluck().all()
    const sum = () => counts().reduce((a,b) => a + b, 0)
    const request = (path, data, headers) => fetch(base + path, {
      method: 'POST', headers: { authorization: 'Bearer fixture-a', 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(data), signal: AbortSignal.timeout(5000),
    })
    const read = async (data, path = '/recall') => {
      const response = await request(path, { query, limit: 2, ...data })
      assert.equal(response.status, 200)
      return response.json()
    }

    // Federation is always read-only and may contain non-database identifiers.
    const federated = await read({ request_receipt: true, sources: ['mneme'] }, '/federated-recall')
    assert.ok(federated.hits.length)
    assert.equal(federated.receipt_token, undefined)
    assert.equal(sum(), 0)
    for (const [session, url] of [['http', base + '/recall'], ['cli', '']]) {
      const settings = { ...env, MNEME_HTTP_URL: url }
      const before = sum()
      assert.deepEqual(await hook(settings, session, '[auto] ' + query), [])
      assert.equal(sum(), before)
      const delivered = new Set()
      for (const expected of [3, 1, 0]) {
        const ids = await hook(settings, session)
        assert.equal(ids.length, expected)
        for (const id of ids) delivered.add(id)
        assert.equal(sum(), before + delivered.size)
      }
      assert.equal(delivered.size, 4)
    }
    assert.deepEqual(counts(), [2, 2, 2, 2])
    const normal = await read({})
    assert.equal(normal.receipt_token, undefined)
    assert.equal(sum(), 10)
    const opt = await read({ request_receipt: true })
    const id = opt.hits[0].id
    assert.ok(opt.receipt_token)
    assert.equal(sum(), 10)
    const settle = (ids, headers = {}) => request('/recall/settle',
      { receipt_token: opt.receipt_token, injected_ids: ids }, headers)
    assert.equal((await settle([id], { authorization: 'Bearer bogus' })).status, 401)
    assert.equal((await settle([id], { authorization: 'Bearer fixture-b' })).status, 400)
    assert.equal((await settle([id], { 'X-Channel-Context': 'group_chat' })).status, 403)
    assert.equal((await settle([id], { 'X-Channel-Context': 'dm_owner' })).status, 400)
    for (const invalid of [[id, id], [999999], [null], 'bad']) assert.equal((await settle(invalid)).status, 400)
    assert.equal(sum(), 10)
    assert.equal((await settle([id])).status, 200)
    assert.equal((await settle([id])).status, 400)
    assert.equal(sum(), 11)
    const unused = await read({ request_receipt: true })
    const empty = { receipt_token: unused.receipt_token, injected_ids: [] }
    assert.equal((await request('/recall/settle', empty)).status, 200)
    assert.equal((await request('/recall/settle', empty)).status, 400)
    assert.equal(sum(), 11)

    const legacy = join(root, 'legacy.mjs')
    writeFileSync(legacy, 'console.log(JSON.stringify({ hits: [{id: 1, content: "service port settings", importance: 8}] }))')
    assert.deepEqual(await hook({ ...env, MNEME_INDEX_PATH: legacy }, 'legacy'), [1])
    assert.equal(sum(), 11)
  } finally {
    db?.close()
    child.kill()
    await closed
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})
